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
        if(!/^(0|-?[1-9][0-9]*)$/.test(x)||Number(x)<-2147483648||Number(x)>2147483647){
          if(Object.hasOwn(types,name)&&types[name]==='int32')
            throw RangeError('Invalid int32 at row '+(i+2)+', column '+(j+1)+' ('+name+')')
          integer=false
        }
      }
      const type=Object.hasOwn(types,name)?types[name]:integer&&seen?'int32':'utf8'
      return {name,type,valid,values:type==='int32'?Int32Array.from(strings,Number):strings}
    }))
  }

  function csvReader(options={}){
    const decoder=new TextDecoder('utf-8',{fatal:true}),encoder=new TextEncoder()
    const delimiter=options.delimiter??','
    if(![',',';','|','\t'].includes(delimiter))throw TypeError('Invalid delimiter')
    const fields=[],rows=[]
    let state=0,active=true,total=0,count=0,field='',dirty=false
    function commitField(){
      if(++count>500000)throw RangeError('CSV exceeds 500000 fields')
      fields.push(field)
      field=''
    }
    function commitRow(){
      commitField()
      if(rows.length&&rows[0].length!==fields.length)throw RangeError('Wrong width at row '+(rows.length+1))
      rows.push(fields.splice(0))
      dirty=false
    }
    function consume(bytes,stream){
      if(!(bytes instanceof Uint8Array))throw TypeError('Expected UTF-8 byte chunks')
      total+=bytes.length
      if(total>16*1024*1024)throw RangeError('CSV exceeds 16 MiB')
      // Streaming decode handles a BOM or code point split over chunk boundaries.
      const src=encoder.encode(decoder.decode(bytes,{stream}))
      if(!src.length)return
      const actions=call([src],Uint8Array,src.length,(a,p,n)=>{
        state=e.bf_delimited(...a,delimiter.charCodeAt(0),state,p,n)
        if(state<0)throw SyntaxError('Unexpected quote or text after closing quote')
        return n
      })
      const decode=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true})
      let start=0
      for(let i=0;i<src.length;i++){
        if(actions[i]===1){dirty=true;continue}
        if(start<i)field+=decode.decode(src.subarray(start,i))
        start=i+1
        if(actions[i]===3)commitRow()
        else if(actions[i]===2){commitField();dirty=true}
        else if(src[i]===34)dirty=true
      }
      if(start<src.length)field+=decode.decode(src.subarray(start))
    }
    return {
      push(chunk){
        if(!active)throw Error('Reader closed')
        try{consume(chunk,true)}catch(error){active=false;throw error}
      },
      finish(){
        if(!active)throw Error('Reader closed')
        active=false
        consume(new Uint8Array(),false)
        if(state===2)throw SyntaxError('Truncated quoted field')
        if(dirty)commitRow()
        return fromRows(rows,options)
      }
    }
  }

  const api = {
    csvReader,fromRows,table,join,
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
