// Typed-array adapter for the same Blood exports used by native callers.
export async function createBloodframe(source = new URL('./bloodframe.wasm', import.meta.url)) {
  if (source instanceof URL || typeof source === 'string') {
    const response = await fetch(source)
    if (!response.ok) throw Error('Failed to load Bloodframe: ' + response.status)
    source = await response.arrayBuffer()
  }
  const wasm = await WebAssembly.instantiate(source)
  const e = (wasm.instance ?? wasm).exports
  e.__wasm_call_ctors?.()

  function positive(n) {
    if (!Number.isSafeInteger(n) || n < 1 || n > 0xffffffff) throw RangeError('Expected a positive uint32')
    return n
  }

  // All slices start on aligned boundaries. Copy results before releasing the block.
  function call(inputs, Type, capacity, run) {
    const aligned = n => Math.ceil(n / 16) * 16
    const size = inputs.reduce((n, a) => n + aligned(a.byteLength), aligned(capacity * Type.BYTES_PER_ELEMENT))
    if (size > 128 * 1024 * 1024) throw RangeError('Browser adapter limit is 128 MiB per call')
    const bytes = Math.max(16, size)
    const base = e.blood_alloc(bytes, 16)
    if (!base) throw RangeError('Insufficient WebAssembly memory')
    try {
      let ptr = base
      const args = []
      for (const input of inputs) {
        new Uint8Array(e.memory.buffer, ptr, input.byteLength).set(
          new Uint8Array(input.buffer, input.byteOffset, input.byteLength))
        args.push(ptr, input.length)
        ptr += aligned(input.byteLength)
      }
      const length = run(args, ptr, capacity)
      if (length < 0 || length > capacity) throw RangeError('Invalid bloodframe input')
      return new Type(e.memory.buffer, ptr, length).slice()
    } finally {
      e.blood_free(base, bytes)
    }
  }

  function columns(values,valid) {
    if (!(values instanceof Int32Array && valid instanceof Uint8Array)) throw TypeError('Expected Int32Array and Uint8Array')
  }
  function join(left,right,{how='inner',leftValid=new Uint8Array(),rightValid=new Uint8Array(),maxRows=1000000}={}){
    columns(left,leftValid)
    columns(right,rightValid)
    const mode=['inner','left','anti'].indexOf(how)
    if(mode<0||!Number.isSafeInteger(maxRows)||maxRows<0||maxRows>2147483647)
      throw RangeError('Invalid join mode or row budget')
    const inputs=[left,leftValid,right,rightValid],scratch=5*right.length+2
    let rows
    call(inputs,Int32Array,scratch,(a,p)=>{
      rows=e.bf_join(...a,mode,p,scratch,p,0)
      if(rows<0||rows>maxRows)throw RangeError('Invalid shape or join result exceeds budget')
      return 0
    })
    if(!rows)return new Int32Array()
    return call(inputs,Int32Array,2*rows+scratch,(a,p)=>{
      const used=e.bf_join(...a,mode,p+8*rows,scratch,p,2*rows)
      return used===rows?2*rows:-1
    })
  }

  // Copy on entry and exit. No mutable typed arrays escape the table closure.
  function table(entries){
    if(!Array.isArray(entries)||!entries.length)throw TypeError('Expected named columns')
    const fields=new Map()
    let length
    for(const {name,type,values,valid=new Uint8Array()} of entries){
      if(typeof name!=='string'||!name.trim()||fields.has(name))throw TypeError('Expected unique names')
      if(type==='int32')columns(values,valid)
      else if(type!=='utf8'||!Array.isArray(values)||!(valid instanceof Uint8Array))
        throw TypeError('Expected int32 or utf8 column')
      length??=values.length
      if(length!==values.length||(valid.length&&valid.length!==length))throw RangeError('Column length mismatch')
      if(type==='utf8')for(const v of values){
        if(typeof v!=='string'||!v.isWellFormed())throw TypeError('Expected valid Unicode')
      }
      fields.set(name,{name,type,values:type==='int32'?new Int32Array(values):values.slice(),valid:new Uint8Array(valid)})
    }
    function column(name){
      const field=fields.get(name)
      if(!field)throw RangeError('Unknown column '+name)
      return {...field,values:field.values.slice(),valid:field.valid.slice()}
    }

    // Read directly from the immutable column snapshot. No second table copy.
    function* csvChunks({delimiter=',',nullMarker='',batchRows=512}={}){
      if(![',',';','|','\t'].includes(delimiter)||!Number.isInteger(batchRows)||batchRows<1||
        batchRows>10000||typeof nullMarker!=='string')throw TypeError('Invalid CSV options')
      const columns=[...fields.values()],enc=new TextEncoder()
      for(let i=-1;i<length;){
        const cells=[],end=Math.min(length,i+batchRows)
        for(;i<end;i++)for(const col of columns){
          const missing=i>=0&&col.valid.length&&!col.valid[i]
          const text=i<0?col.name:missing?nullMarker:String(col.values[i])
          if(i>=0&&!missing&&text===nullMarker)throw Error('Ambiguous null marker at row '+(i+1))
          if(text.includes('\0')||!text.isWellFormed())throw TypeError('Invalid CSV text')
          cells.push(text)
        }
        const input=enc.encode(cells.join('\0')+'\0')
        if(input.length>4194304)throw RangeError('Reduce batchRows')
        const result=call([input],Uint8Array,Math.min(4194304,3*input.length),(args,p,n)=>{
          const written=e.bf_write(...args,columns.length,delimiter.charCodeAt(0),p,n)
          if(written<0)throw RangeError('Invalid input or batch too large. Reduce batchRows')
          return written
        })
        yield result
        if(i<length)yield Uint8Array.of(13,10)
      }
    }

    function query({where=[],orderBy=[],project=[...fields.keys()],offset=0,limit=length}={}){
      if(![where,orderBy,project].every(Array.isArray)||!project.length||
         new Set(project).size!==project.length||!project.every(k=>fields.has(k))||
         ![offset,limit].every(n=>Number.isSafeInteger(n)&&n>=0))
        throw RangeError('Invalid projection or page')
      function numeric(name){
        const col=fields.get(name)
        if(col?.type!=='int32')throw TypeError('Expected int32 field '+name)
        return col
      }
      let ids=Uint32Array.from({length},(_,i)=>i)
      for(const {name,min=-2147483648,max=2147483647} of where){
        if(min>max)throw RangeError('Invalid range for '+name)
        const {values,valid}=numeric(name)
        const subset=api.gather(values,ids,valid)
        const selected=api.select(subset.values,min,max,subset.valid)
        ids=selected.map(i=>ids[i])
      }
      // Stable ordering from least to most significant key preserves source ties.
      for(const {name,...settings} of orderBy.slice().reverse()){
        const {values,valid}=numeric(name)
        const subset=api.gather(values,ids,valid)
        ids=api.order(subset.values,subset.valid,settings).map(i=>ids[i])
      }
      const total=ids.length
      ids=ids.slice(offset,offset+limit)
      const result=table(project.map(name=>{
        const {type,values,valid}=fields.get(name)
        if(type==='int32')return {name,type,...api.gather(values,ids,valid)}
        return {name,type,values:Array.from(ids,i=>values[i]),
          valid:valid.length?Uint8Array.from(ids,i=>valid[i]):new Uint8Array()}
      }))
      return {table:result,ids,total}
    }

    function merge(other,key,{rightKey=key,how='inner',prefix='right_',maxRows=1000000,
      maxCells=5000000,include}={}){
      if(typeof prefix!=='string'||!Number.isSafeInteger(maxCells)||maxCells<1||
         !other||!Array.isArray(other.schema))throw TypeError('Invalid merge options')
      const names=include??(how==='anti'?[]:other.schema.map(c=>c.name).filter(k=>k!==rightKey))
      if(!Array.isArray(names)||new Set(names).size!==names.length||
         how==='anti'&&names.length)throw RangeError('Invalid right projection')
      const available=new Set(other.schema.map(c=>c.name))
      for(const name of names)if(!available.has(name)||fields.has(prefix+name))
        throw Error('Missing or conflicting column '+name)
      const left=fields.get(key),right=other.column(rightKey)
      if(left?.type!=='int32'||right.type!=='int32')throw TypeError('Join requires int32 keys')
      if(!Number.isSafeInteger(maxRows)||maxRows<0)throw RangeError('Invalid row budget')
      const budget=Math.min(maxRows,Math.floor(maxCells/(fields.size+names.length)))
      const pairs=join(left.values,right.values,{how,maxRows:budget,
        leftValid:left.valid,rightValid:right.valid})
      const count=pairs.length/2
      function projectColumn(col,name,side){
        const valid=new Uint8Array(count)
        const values=col.type==='int32'?new Int32Array(count):Array(count).fill('')
        for(let i=0;i<count;i++){
          const row=pairs[2*i+side]
          if(row>=0&&(!col.valid.length||col.valid[row])){
            values[i]=col.values[row]
            valid[i]=1
          }
        }
        return {name,type:col.type,values,valid}
      }
      const result=Array.from(fields.values(),c=>projectColumn(c,c.name,0))
      for(const name of names)result.push(projectColumn(other.column(name),prefix+name,1))
      return {table:table(result),pairs}
    }
    return Object.freeze({length,column,csvChunks,query,merge,
      schema:Object.freeze([...fields.values()].map(({name,type})=>Object.freeze({name,type}))),
      join(other,key,{rightKey=key,how='inner',maxRows=1000000}={}){
        const left=column(key),right=other.column(rightKey)
        if(left.type!=='int32'||right.type!=='int32')throw TypeError('Join requires int32 keys')
        return join(left.values,right.values,{how,maxRows,leftValid:left.valid,rightValid:right.valid})
      }})
  }

  function isInt32Text(x){
    return /^(0|-?[1-9][0-9]*)$/.test(x)&&Number(x)>=-2147483648&&Number(x)<=2147483647
  }

  function fromRows(rows,{types={},nullMarker=''}={}){
    if(typeof nullMarker!=='string')throw TypeError('Expected string null marker')
    if(!Array.isArray(rows)||!rows.length||!Array.isArray(rows[0])||!rows[0].length)
      throw TypeError('Expected header and rows')
    const [names,...body]=rows
    if(!types||typeof types!=='object'||Array.isArray(types))throw TypeError('Expected a column type map')
    for(const name of Object.keys(types)){
      if(!names.includes(name)||!['int32','utf8'].includes(types[name]))throw TypeError('Invalid override '+name)
    }
    for(const [i,row] of body.entries()){
      if(!Array.isArray(row)||row.length!==names.length)throw RangeError('Wrong width at row '+(i+2))
    }
    return table(names.map((name,j)=>{
      const strings=[],valid=new Uint8Array(body.length)
      let integer=true,seen=false
      for(const [i,row] of body.entries()){
        const x=row[j]
        if(typeof x!=='string'||!x.isWellFormed())throw TypeError('Expected text at row '+(i+2)+', column '+(j+1))
        strings.push(x)
        if(x===nullMarker)continue
        valid[i]=1
        seen=true
        if(!isInt32Text(x)){
          if(Object.hasOwn(types,name)&&types[name]==='int32')
            throw RangeError('Invalid int32 at row '+(i+2)+', column '+(j+1)+' ('+name+')')
          integer=false
        }
      }
      const type=Object.hasOwn(types,name)?types[name]:integer&&seen?'int32':'utf8'
      return {name,type,valid,values:type==='int32'?Int32Array.from(strings,Number):strings}
    }))
  }

  // The buffered reader enforces whole-file limits. A plan scan releases
  // each row after writing its typed values and bounds each record instead.
  function csvTokenizer(options,maxRecordBytes=0){
    const decoder=new TextDecoder('utf-8',{fatal:true}),encoder=new TextEncoder()
    const delimiter=options.delimiter??','
    if(![',',';','|','\t'].includes(delimiter))throw TypeError('Invalid delimiter')
    const fields=[]
    let recordBytes=0,width=0,rowNumber=0
    let state=0,total=0,count=0,field='',dirty=false
    function commitField(){
      if(!maxRecordBytes){
        count++
        if(count>500000)throw RangeError('CSV exceeds 500000 fields')
      }
      if(maxRecordBytes&&fields.length>=1024)throw RangeError('CSV exceeds 1024 columns')
      fields.push(field)
      field=''
    }
    function commitRow(){
      commitField()
      rowNumber++
      if(!width)width=fields.length
      if(width!==fields.length)throw RangeError('Wrong width at row '+rowNumber)
      dirty=false
      recordBytes=0
      return fields.splice(0)
    }
    return function* consume(bytes,stream){
      if(!(bytes instanceof Uint8Array))throw TypeError('Expected UTF-8 byte chunks')
      if(!maxRecordBytes){
        total+=bytes.length
        if(total>16*1024*1024)throw RangeError('CSV exceeds 16 MiB')
      }
      // Streaming decode handles a BOM or code point split over chunk boundaries.
      const src=encoder.encode(decoder.decode(bytes,{stream}))
      if(!src.length){
        if(!stream){
          if(state===2)throw SyntaxError('Truncated quoted field')
          if(dirty)yield commitRow()
        }
        return
      }
      const actions=call([src],Uint8Array,src.length,(a,p,n)=>{
        state=e.bf_delimited(...a,delimiter.charCodeAt(0),state,p,n)
        if(state<0)throw SyntaxError('Unexpected quote or text after closing quote')
        return n
      })
      const decode=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true})
      let start=0
      for(let i=0;i<src.length;i++){
        // CR already ended the record, so skip the optional LF in CRLF.
        if(maxRecordBytes&&!(actions[i]===0&&src[i]===10)){
          recordBytes++
          if(recordBytes>maxRecordBytes)
            throw RangeError('Exceeded maxRecordBytes at row '+(rowNumber+1))
        }
        if(actions[i]===1){dirty=true;continue}
        if(start<i)field+=decode.decode(src.subarray(start,i))
        start=i+1
        if(actions[i]===3)yield commitRow()
        else if(actions[i]===2){commitField();dirty=true}
        else if(src[i]===34)dirty=true
      }
      if(start<src.length)field+=decode.decode(src.subarray(start))
    }
  }

  function csvReader(options={}){
    const consume=csvTokenizer(options),rows=[]
    let active=true
    return {
      push(chunk){
        if(!active)throw Error('Reader closed')
        try{for(const row of consume(chunk,true))rows.push(row)}
        catch(error){active=false;throw error}
      },
      finish(){
        if(!active)throw Error('Reader closed')
        active=false
        for(const row of consume(new Uint8Array(),false))rows.push(row)
        return fromRows(rows,options)
      }
    }
  }

  // Resolve dependencies once, before a scanner ever opens a column.
  function plan(schema, options={}){
    const record = x=>x && typeof x==='object' && !Array.isArray(x)
    function check(obj, allowed){
      if(!record(obj)||Object.keys(obj).some(k=>!allowed.includes(k)))
        throw TypeError('Unexpected plan option')
    }
    check(options,['where','project','aggregate'])
    if(!Array.isArray(schema)||!schema.length||schema.length>1024)
      throw TypeError('Expected 1 to 1024 schema fields')
    const fields=new Map()
    for(const {name,type} of schema){
      if(typeof name!=='string'||!name.trim()||fields.has(name)||!['int32','utf8'].includes(type))
        throw TypeError('Invalid or duplicate field')
      fields.set(name,type)
    }
    const requireInt=name=>{
      if(fields.get(name)!=='int32')throw TypeError('Expected an int32 field: '+String(name))
      return name
    }
    const {where=[],aggregate}=options
    if(!Array.isArray(where)||where.length>128)throw RangeError('Invalid predicate list')
    const predicates=Array.from(where,term=>{
      check(term,['name','min','max'])
      const {name,min=-2147483648,max=2147483647}=term
      if(![min,max].every(x=>Number.isInteger(x)&&x>=-2147483648&&x<=2147483647)||min>max)
        throw RangeError('Expected inclusive int32 bounds')
      return {name:requireInt(name),min,max}
    })
    let grouped
    if(aggregate!==undefined){
      check(aggregate,['by','value'])
      grouped={by:requireInt(aggregate.by),value:requireInt(aggregate.value)}
    }
    const defaults=grouped?[...new Set([grouped.by,grouped.value])]:[...fields.keys()]
    const names=options.project===undefined?defaults:options.project
    if(!Array.isArray(names)||!names.length||new Set(names).size!==names.length)
      throw RangeError('Expected a nonempty unique projection')
    const project=Array.from(names,requireInt)
    if(grouped&&(!project.includes(grouped.by)||!project.includes(grouped.value)))
      throw TypeError('Aggregate inputs must be projected')
    const outputs=grouped?defaults:project
    const needed=new Set([...outputs,...predicates.map(p=>p.name)])
    const required=[...fields.keys()].filter(name=>needed.has(name))

    function explain(){
      const nodes=[{op:'scan',columns:required.map(name=>({name,type:fields.get(name)}))}]
      if(predicates.length)nodes.push({op:'filter',where:predicates.map(p=>({...p}))})
      nodes.push({op:'project',columns:outputs.slice()})
      if(grouped)nodes.push({op:'aggregate',...grouped,metrics:['count','sum','min','max']})
      return nodes
    }

    // A source may be an existing table or a lazy {length, column(name)} reader.
    function runBatch(batch){
      const n=batch?.length
      if(!Number.isInteger(n)||n<0||n>2147483647||typeof batch.column!=='function')
        throw TypeError('Invalid batch source')
      return execute(batch,n,Infinity)
    }
    function execute(batch,n,maxBatchBytes){
      const cache=new Map()
      let bytesRead=0
      function read(name){
        if(!cache.has(name)){
          if(n*4>maxBatchBytes-bytesRead)throw RangeError('Exceeded maxBatchBytes')
          const {values,valid=new Uint8Array(),type='int32'}=batch.column(name)
          columns(values,valid)
          if(type!=='int32'||values.length!==n||(valid.length&&valid.length!==n))
            throw RangeError('Column does not match schema: '+name)
          bytesRead+=values.byteLength+valid.byteLength
          if(bytesRead>maxBatchBytes)throw RangeError('Exceeded maxBatchBytes')
          cache.set(name,{values,valid})
        }
        return cache.get(name)
      }
      let ids
      for(const {name,min,max} of predicates){
        if(ids?.length===0)break
        const {values,valid}=read(name)
        ids=ids===undefined ? api.select(values,min,max,valid) :
          call([values,valid,ids],Uint32Array,ids.length,(a,p,size)=>e.bf_refine(...a,min,max,p,size))
      }
      if(ids===undefined){
        if(n>33554432)throw RangeError('Batch exceeds row ID budget')
        ids=Uint32Array.from({length:n},(_,i)=>i)
      }
      function gather(name){
        if(!ids.length)return {values:new Int32Array(),valid:new Uint8Array()}
        const {values,valid}=read(name)
        return api.gather(values,ids,valid)
      }
      if(grouped){
        const key=gather(grouped.by)
        const measure=grouped.value===grouped.by?key:gather(grouped.value)
        const state=api.partialGroups(key.values,measure.values,{keyValid:key.valid,valid:measure.valid})
        return {state,inputRows:n,selectedRows:ids.length,bytesRead}
      }
      const result=project.map(name=>({name,type:'int32',...gather(name)}))
      return {ids,columns:result,inputRows:n,selectedRows:ids.length,bytesRead}
    }
    // Do not open the next batch until the consumer requests it. Closing this
    // generator also closes the upstream iterator, including on budget errors.
    async function* batches(source, limits={}){
      check(limits,['maxBatchRows','maxBatchBytes','maxRows','signal'])
      const {maxBatchRows=65536,maxBatchBytes=64*1024*1024,
             maxRows=Number.MAX_SAFE_INTEGER,signal}=limits
      requireLimit(maxBatchRows,1000000,'maxBatchRows')
      requireLimit(maxBatchBytes,128*1024*1024,'maxBatchBytes')
      requireLimit(maxRows,Number.MAX_SAFE_INTEGER,'maxRows')
      const checkSignal=()=>signal?.throwIfAborted()
      let offset=0
      checkSignal()
      for await(const batch of source){
        checkSignal()
        const n=batch?.length
        if(!Number.isSafeInteger(n)||n<0||typeof batch.column!=='function')
          throw TypeError('Invalid batch source')
        if(n>maxBatchRows)throw RangeError('Exceeded maxBatchRows')
        if(n>maxRows-offset)throw RangeError('Exceeded maxRows')
        const output=execute(batch,n,maxBatchBytes)
        checkSignal()
        yield {offset,...output}
        offset+=n
        checkSignal()
      }
      checkSignal()
    }
    function requireLimit(value,max,name,min=0){
      if(!Number.isSafeInteger(value)||value<min||value>max)
        throw RangeError('Invalid '+name)
    }

    async function reduce(source,options={}){
      if(!grouped)throw TypeError('Expected an aggregate plan')
      check(options,['maxGroups','maxBatchRows','maxBatchBytes','maxRows','signal'])
      const {maxGroups=100000,...limits}=options
      requireLimit(maxGroups,500000,'maxGroups')
      let state={labels:new Int32Array(),stats:new BigInt64Array()}
      let inputRows=0,selectedRows=0,bytesRead=0,batchCount=0,peakBatchRows=0,peakBatchBytes=0
      for await(const result of batches(source,limits)){
        if(result.state.labels.length>maxGroups)throw RangeError('Exceeded maxGroups')
        if(result.state.labels.length){
          state=state.labels.length?api.mergeGroups(state,result.state):result.state
          if(state.labels.length>maxGroups)throw RangeError('Exceeded maxGroups')
        }
        inputRows+=result.inputRows
        selectedRows+=result.selectedRows
        bytesRead+=result.bytesRead
        batchCount++
        if(!Number.isSafeInteger(bytesRead)||!Number.isSafeInteger(batchCount))
          throw RangeError('Scan counters exceed safe integer range')
        peakBatchRows=Math.max(peakBatchRows,result.inputRows)
        peakBatchBytes=Math.max(peakBatchBytes,result.bytesRead)
      }
      return {state,inputRows,selectedRows,bytesRead,batchCount,peakBatchRows,peakBatchBytes}
    }
    // Decode only plan dependencies into typed columns. Extra CSV fields still
    // participate in UTF-8, quoting and record-width validation.
    async function* csv(chunks,options={}){
      check(options,['batchRows','delimiter','nullMarker','maxRecordBytes','signal'])
      const {batchRows=4096,delimiter=',',nullMarker='',maxRecordBytes=1048576,signal}=options
      requireLimit(batchRows,65536,'batchRows',1)
      requireLimit(maxRecordBytes,16*1024*1024,'maxRecordBytes',1)
      if(typeof nullMarker!=='string')throw TypeError('Expected string nullMarker')
      const consume=csvTokenizer({delimiter},maxRecordBytes)
      const capacity=Math.min(batchRows,Math.floor(1000000/required.length))
      let indices,blocks,length=0,line=0

      function page(blocks,length){
        const data=new Map(blocks.map(({name,values,valid})=>[name,{
          values:values.subarray(0,length),valid:valid.subarray(0,length)
        }]))
        return {length,column(name){
          if(!data.has(name))throw RangeError('Column outside scan: '+name)
          return data.get(name)
        }}
      }
      function* collect(bytes,stream){
        for(const row of consume(bytes,stream)){
          line++
          if(line===1){
            const names=new Map(row.map((name,i)=>[name,i]))
            if(names.size!==row.length||row.some(name=>!name.trim()))
              throw TypeError('Expected unique CSV column names')
            indices=required.map(name=>{
              if(!names.has(name))throw RangeError('Missing CSV column: '+name)
              return names.get(name)
            })
            continue
          }
          if(!length)blocks=required.map((name,i)=>({name,index:indices[i],
            values:new Int32Array(capacity),valid:new Uint8Array(capacity)}))
          for(const {name,index,values,valid} of blocks){
            const cell=row[index]
            if(cell===nullMarker)continue
            if(!isInt32Text(cell))
              throw RangeError('Invalid int32 at row '+line+', column '+(index+1)+' ('+name+')')
            values[length]=Number(cell)
            valid[length]=1
          }
          if(++length===capacity){
            yield page(blocks,length)
            signal?.throwIfAborted()
            blocks=undefined
            length=0
          }
        }
      }
      signal?.throwIfAborted()
      for await(const chunk of chunks){
        signal?.throwIfAborted()
        if(!(chunk instanceof Uint8Array))throw TypeError('Expected UTF-8 byte chunks')
        for(let i=0;i<chunk.length;i+=65536)
          yield* collect(chunk.subarray(i,i+65536),true)
      }
      signal?.throwIfAborted()
      yield* collect(new Uint8Array(),false)
      if(!indices)throw TypeError('Expected a CSV header')
      if(length)yield page(blocks,length)
    }

    return Object.freeze({explain,runBatch,batches,reduce,csv})
  }

  // Bulk integer tables have no missing cells or embedded newlines.
  // A required header guards the column order before parsing any records.
  function numericCsv(bytes,names,{delimiter=',',maxRows=1000000}={}){
    const at=numericStart(bytes,names,delimiter,maxRows)
    const input=bytes.subarray(at),width=names.length
    const capacity=Math.min(Math.ceil(input.length/2),maxRows*width)
    const values=call([input],Int32Array,capacity,(a,p,n)=>{
      const rows=e.bf_csv_i32(...a,width,delimiter.charCodeAt(0),p,n)
      if(rows===-2)throw RangeError('Exceeded row budget')
      if(rows<0)throw RangeError('Invalid integer CSV')
      return rows*width
    })
    return {names:names.slice(),length:values.length/width,values}
  }

  // No worker pool or full input table is required. Consume the header
  // once, then retain just the unfinished record at the end of a page.
  async function* numericCsvBatches(chunks,names,{delimiter=',',maxRows=1000000,
                                                   blockBytes=262144,signal}={}){
    if(!Number.isSafeInteger(blockBytes)||blockBytes<1||blockBytes>4194304)
      throw RangeError('Use a block size between 1 byte and 4 MiB')
    if(!Array.isArray(names)||names.length===0||names.length>1024)
      throw TypeError('Expected column names')
    const columns=Object.freeze(names.slice()),width=columns.length
    const header=new TextEncoder().encode(columns.join(delimiter))
    numericStart(header,columns,delimiter,maxRows)
    if(header.length>1048576)throw RangeError('Header exceeds 1 MiB')
    // Even the longest possible numeric record must fit the scratch buffer.
    const buffer=new Uint8Array(Math.max(blockBytes,14*width+1))
    let filled=0,offset=0,compared=0,cr=false,readingHeader=true
    function flush(final){
      const capacity=Math.min(Math.ceil(filled/2),(maxRows-offset)*width)
      const data=call([buffer.subarray(0,filled)],Int32Array,1+capacity,(args,p,size)=>{
        const rows=e.bf_csv_page(...args,width,delimiter.charCodeAt(0),Number(final),p+4,size-1,p,1)
        if(rows===-2)throw RangeError('Exceeded row budget')
        if(rows<0)throw RangeError('Invalid integer CSV in block starting at row '+(offset+1))
        return 1+rows*width
      })
      const used=data[0],values=data.subarray(1)
      if(used<=0||used>filled||!values.length)throw RangeError('Unterminated numeric record')
      buffer.copyWithin(0,used,filled)
      filled-=used
      const length=values.length/width
      const page={names:columns,offset,length,values}
      offset+=length
      return page
    }
    signal?.throwIfAborted()
    for await(const bytes of chunks){
      signal?.throwIfAborted()
      if(!(bytes instanceof Uint8Array))throw TypeError('Expected UTF-8 byte chunks')
      let i=0
      while(readingHeader&&i<bytes.length){
        const byte=bytes[i++]
        if(compared<header.length){
          if(byte!==header[compared++])throw RangeError('Unexpected header')
        }else if(byte===13&&!cr)cr=true
        else if(byte===10)readingHeader=false
        else throw RangeError('Unexpected header')
      }
      while(i<bytes.length){
        const count=Math.min(buffer.length-filled,bytes.length-i)
        buffer.set(bytes.subarray(i,i+count),filled)
        i+=count
        filled+=count
        if(filled===buffer.length){
          yield flush(false)
          signal?.throwIfAborted()
        }
      }
    }
    signal?.throwIfAborted()
    if(readingHeader&&(compared!==header.length||cr))throw RangeError('Unexpected header')
    if(filled)yield flush(true)
  }

  const api = {
    numericCsvBatches,numericCsv,csvReader,fromRows,table,join,plan,
    pivot(rowKeys,colKeys,values,height,width,{valid=new Uint8Array(),maxCells=250000}={}){
      columns(values,valid)
      positive(height);positive(width)
      const n=values.length,size=height*width
      if(!Number.isSafeInteger(maxCells)||maxCells<1||size>Math.min(maxCells,1000000))
        throw RangeError('Pivot exceeds cell budget')
      if(![rowKeys,colKeys].every(a=>a instanceof Uint32Array&&a.length===n)||
         (valid.length&&valid.length!==n))throw TypeError('Mismatched pivot columns')
      const keys=new Uint32Array(n),rows=new Uint32Array(size)
      for(let i=0;i<n;i++){
        if(rowKeys[i]>=height||colKeys[i]>=width)throw RangeError('Invalid key at row '+i)
        keys[i]=rowKeys[i]*width+colKeys[i]
        rows[keys[i]]++
      }
      const ids=this.select(values,-2147483648,2147483647,valid)
      const raw=this.group(keys,values,ids,size)
      const sums=new BigInt64Array(size),counts=new Uint32Array(size)
      for(let i=0;i<size;i++){sums[i]=raw[4*i+1];counts[i]=Number(raw[4*i])}
      return {height,width,rows,counts,sums}
    },
    topByGroup(keys,values,groups,k,valid=new Uint8Array()){
      positive(groups);positive(k);columns(values,valid)
      if(!(keys instanceof Uint32Array)||keys.length!==values.length||groups>1000000||
         (valid.length&&valid.length!==keys.length))throw RangeError('Invalid grouped columns')
      for(const key of keys)if(key>=groups)throw RangeError('Unknown group')
      const order=this.order(values,valid,{descending:true,nulls:'last'})
      const result=Array.from({length:groups},()=>[])
      for(const id of order){
        if(valid.length&&!valid[id])break
        const group=result[keys[id]]
        if(group.length<k)group.push(id)
      }
      return result
    },
    unique(keys,valid=new Uint8Array(),policy='last'){
      columns(keys,valid)
      if(!['first','last'].includes(policy))throw TypeError('Choose first or last')
      return call([keys,valid],Uint32Array,2*keys.length,
        (a,d,n)=>e.bf_unique(...a,Number(policy==='last'),d,n))
    },
    required(rows,validities=[]){
      if(!Number.isInteger(rows)||rows<0||rows>2147483647||!Array.isArray(validities))
        throw RangeError('Invalid row count or validity list')
      const flags=validities.filter(v=>v!==undefined&&v!==null)
      for(const column of flags){
        if(!(column instanceof Uint8Array)||(column.length&&column.length!==rows))
          throw RangeError('Validity length mismatch')
      }
      const columns=flags.filter(v=>v.length)
      if(rows*(4+columns.length)>128*1024*1024)throw RangeError('Selection exceeds adapter limit')
      const joined=new Uint8Array(rows*columns.length)
      columns.forEach((col,i)=>joined.set(col,i*rows))
      return call([joined],Uint32Array,rows,(a,d,n)=>e.bf_required(...a,rows,d,n))
    },
    order(values,valid=new Uint8Array(),{descending=false,nulls='last'}={}) {
      columns(values,valid)
      if(typeof descending!=='boolean'||!['first','last'].includes(nulls))
        throw TypeError('Expected boolean descending and first or last null placement')
      return call([values,valid],Uint32Array,2*values.length,(a,d,n)=>
        e.bf_order(...a,Number(descending),Number(nulls==='first'),d,n))
    },
    profile(values,valid=new Uint8Array()) {
      columns(values,valid)
      const [rows,missing,zeros,lo,hi]=Array.from(call([values,valid],BigInt64Array,5,
        (a,d,n)=>e.bf_profile(...a,d,n)===1?5:-1),Number)
      return {rows,missing,zeros,min:rows===missing?null:lo,max:rows===missing?null:hi}
    },
    select(values,low,high,valid=new Uint8Array()) {
      columns(values,valid)
      for(const x of [low,high]) if(!Number.isInteger(x)||x < -2147483648||x > 2147483647) throw RangeError('Expected int32 bounds')
      return call([values,valid],Uint32Array,values.length,(a,d,n)=>e.bf_select(...a,low,high,d,n))
    },
    gather(values,ids,valid=new Uint8Array()) {
      columns(values,valid)
      if (!(ids instanceof Uint32Array)) throw TypeError('Expected Uint32Array row IDs')
      const n=ids.length
      // The values start on an aligned boundary. Validity immediately follows.
      const bytes=call([values,valid,ids],Uint8Array,5*n,(a,d)=>{
        const used=e.bf_gather(...a,d,n,d+4*n,n)
        return used===n ? 5*n : -1
      })
      return {values:new Int32Array(bytes.buffer,0,n),valid:bytes.subarray(4*n)}
    },
    quality(keys,values,groups,valid=new Uint8Array()){
      columns(values,valid)
      if(!(keys instanceof Uint32Array))throw TypeError('Expected uint32 keys')
      return call([keys,values,valid],Uint32Array,3*positive(groups),(a,d,n)=>
        3*e.bf_quality(...a,groups,d,n))
    },
    groupIndex(keys,valid=new Uint8Array()){
      columns(keys,valid)
      const n=keys.length
      const result=call([keys,valid],Uint32Array,3*n+1,(args,p,capacity)=>{
        const groups=e.bf_group_index(...args,p,capacity)
        return groups<0 ? -1 : 2*n+groups+1
      })
      const offsets=result.subarray(2*n)
      const ids=result.subarray(0,offsets.at(-1))
      const codes=result.subarray(n,2*n)
      const labels=Int32Array.from(offsets.subarray(0,-1),start=>keys[ids[start]])
      return {labels,ids,codes,offsets}
    },
    partialGroups(keys,values,{keyValid=new Uint8Array(),valid=new Uint8Array()}={}){
      columns(keys,keyValid)
      columns(values,valid)
      if(keys.length!==values.length || (valid.length&&valid.length!==keys.length))
        throw RangeError('Mismatched group columns')
      if(keyValid.length&&keyValid.length!==keys.length)throw RangeError('Mismatched key validity')
      // Dense ranges avoid sorting and a separate array of selected IDs.
      // A sparse result is signalled before any output writes.
      if(keys.length){
        let sparse=false
        // At most 128 MiB including inputs and result workspace.
        const roll=keys.length>=65536&&keys.length<=2500000
        const capacity=5*(roll?keys.length:Math.min(65536,Math.max(256,keys.length*2)))
        const packed=call([keys,values,keyValid,valid],BigInt64Array,capacity,(args,p,n)=>{
          const groups=roll?e.bf_rollup(...args,p,n):e.bf_compact_groups(...args,p,n)
          if(groups===-2){sparse=true;return 0}
          return groups*5
        })
        if(!sparse){
          const labels=new Int32Array(packed.length/5),stats=new BigInt64Array(labels.length*4)
          for(let j=0;j<labels.length;j++){
            labels[j]=Number(packed[5*j])
            for(let k=0;k<4;k++)stats[4*j+k]=packed[5*j+k+1]
          }
          return {labels,stats}
        }
      }
      const {labels,codes,ids}=api.groupIndex(keys,keyValid)
      const selected=valid.length?api.required(keys.length,[keyValid,valid]):ids
      const stats=labels.length?api.group(codes,values,selected,labels.length):new BigInt64Array()
      return {labels,stats}
    },
    mergeGroups(left,right){
      for(const item of [left,right]){
        if(!(item?.labels instanceof Int32Array)||!(item.stats instanceof BigInt64Array)||
           item.stats.length!==4*item.labels.length)throw TypeError('Invalid group state')
      }
      const capacity=left.labels.length+right.labels.length
      let count
      // Int64 records precede the output labels, preserving 8-byte alignment.
      const bytes=call([left.labels,left.stats,right.labels,right.stats],Uint8Array,36*capacity,
        (args,p)=>{
          count=e.bf_merge_groups(...args,p+32*capacity,capacity,p,4*capacity)
          if(count===-2)throw RangeError('Merged group count exceeds uint32')
          if(count<0)throw RangeError('Invalid or unsorted group state')
          return 32*capacity+4*count
        })
      return {labels:new Int32Array(bytes.buffer,32*capacity,count).slice(),
        stats:new BigInt64Array(bytes.buffer,0,4*count).slice()}
    },
    group(keys,values,ids,groups) {
      if(!(keys instanceof Uint32Array && values instanceof Int32Array && ids instanceof Uint32Array)) throw TypeError('Invalid typed columns')
      return call([keys,values,ids],BigInt64Array,4*positive(groups),(a,d,n)=>4*e.bf_group(...a,groups,d,n))
    },

    groupedTopK(keys,values,groups,k,{keyValid=new Uint8Array(),valid=new Uint8Array()}={}){
      columns(values,valid)
      positive(groups)
      if(!(keys instanceof Uint32Array) || !(keyValid instanceof Uint8Array))
        throw TypeError('Expected uint32 group keys and byte validity')
      if(!Number.isInteger(k)||k<0||k>0xffffffff) throw RangeError('Expected a nonnegative uint32 k')
      const capacity=2*groups+1+Math.min(values.length,groups*k)
      const result=call([keys,values,keyValid,valid],Uint32Array,capacity,(a,p,size)=>{
        const used=e.bf_group_topk(...a,groups,k,p,size)
        return used<0 ? -1 : groups+1+used
      })
      return {offsets:result.subarray(0,groups+1),ids:result.subarray(groups+1)}
    },

    groupedRolling(keys,values,groups,width,valid=new Uint8Array()){
      columns(values,valid);positive(groups);positive(width)
      if(!(keys instanceof Uint32Array)||keys.length!==values.length)
        throw TypeError('Expected equally long uint32 keys and int32 values')
      const n=keys.length,work=n+groups
      return call([keys,values,valid],BigInt64Array,2*n+Math.ceil(work/2),(a,p)=>{
        const rows=e.bf_group_window(...a,groups,width,p+16*n,work,p,2*n)
        return rows===n?2*n:-1
      })
    },
    rolling(values,width,valid=new Uint8Array()) {
      columns(values,valid)
      positive(width)
      return call([values,valid],BigInt64Array,2*values.length,(a,d,n)=>2*e.bf_window(...a,width,d,n))
    }
  }
  return api
}

export function numericStart(bytes,names,delimiter,maxRows){
  if(!(bytes instanceof Uint8Array)||!Array.isArray(names)||!names.length||names.length>1024||
     new Set(names).size!==names.length||!Number.isInteger(maxRows)||maxRows<0||maxRows>2147483647||
     ![',',';','|','\t'].includes(delimiter))
    throw TypeError('Invalid numeric CSV options')
  for(const name of names){
    if(typeof name!=='string'||!name.trim()||!name.isWellFormed()||/[\r\n"\0]/.test(name)||name.includes(delimiter))
      throw TypeError('Expected unique plain column names')
  }
  const header=new TextEncoder().encode(names.join(delimiter))
  let at=header.length
  if(!header.every((v,i)=>v===bytes[i]))throw RangeError('Unexpected header')
  if(at!==bytes.length){
    if(bytes[at]===13)at++
    if(bytes[at++]!==10)throw RangeError('Unexpected header')
  }
  return at
}
