import {numericStart} from './bloodframe.mjs'

const node=typeof process!=='undefined' && process.versions?.node
const limit=128*1024*1024

async function resolveModule(source){
  if(source instanceof WebAssembly.Module)return source
  if(node&&source instanceof URL&&source.protocol==='file:'){
    const {readFile}=await import('node:fs/promises')
    source=await readFile(source)
  }else if(source instanceof URL||typeof source==='string'){
    const response=await fetch(source)
    if(!response.ok)throw Error('Cannot load Bloodframe WebAssembly')
    source=await response.arrayBuffer()
  }
  return WebAssembly.compile(source)
}

// Exactly one outstanding message per worker. Termination also rejects a
// pending request, so callers can close a pool while work is in flight.
function channel(WorkerClass){
  const worker=new WorkerClass(new URL('./csv-worker.mjs',import.meta.url),
    node?{execArgv:[]}:{type:'module'})
  let pending=null,stopped=false
  function stop(error=Error('CSV pool closed')){
    if(stopped)return
    stopped=true
    pending?.reject(error)
    pending=null
    return worker.terminate()
  }
  function message(data){
    const request=pending
    if(!request)return
    pending=null
    if(data.error)request.reject(new RangeError(data.error))
    else request.resolve(data)
  }
  if(node){
    worker.on('message',message)
    worker.on('error',stop)
    worker.on('exit',()=>stop(Error('CSV worker exited')))
  }else{
    worker.onmessage=event=>message(event.data)
    worker.onerror=event=>stop(Error(event.message||'CSV worker failed'))
    worker.onmessageerror=()=>stop(Error('CSV message failed'))
  }
  function request(payload,transfer=[]){
    if(stopped||pending)throw Error('CSV worker unavailable')
    return new Promise((resolve,reject)=>{
      pending={resolve,reject}
      try{worker.postMessage(payload,transfer)}
      catch(error){pending=null;reject(error)}
    })
  }
  return {request,stop}
}

export async function createCsvPool({workers=4,shared=typeof SharedArrayBuffer!=='undefined',source=new URL('./bloodframe.wasm',import.meta.url)}={}){
  if(!Number.isInteger(workers)||workers<1||workers>16)throw RangeError('Use 1 to 16 workers')
  const WorkerClass=node?(await import('node:worker_threads')).Worker:globalThis.Worker
  if(typeof shared!=='boolean'||(shared&&typeof SharedArrayBuffer==='undefined'))
    throw TypeError('Shared buffers unavailable')
  const module=await resolveModule(source)
  const pool=[]
  let closed=false,busy=false,staging=null
  async function close(){
    closed=true
    staging=null
    await Promise.all(pool.map(w=>w.stop()))
  }
  try{
    for(let i=0;i<workers;i++)pool.push(channel(WorkerClass))
    await Promise.all(pool.map(w=>w.request({module})))
  }catch(error){await close();throw error}

  async function numericCsv(bytes,names,{maxRows=1000000,delimiter=','}={}){
    if(closed||busy)throw Error(closed?'CSV pool closed':'CSV pool is busy')
    const header=numericStart(bytes,names,delimiter,maxRows)
    const columns=names.slice(),width=columns.length
    const n=bytes.length-header
    if(n>limit||Math.min(Math.ceil(n/2),maxRows*width)*4>limit)
      throw RangeError('CSV input or output exceeds 128 MiB')
    if(n===0)return {names:columns,length:0,values:new Int32Array()}
    busy=true
    try{
      // Copy the input synchronously, including Buffer subviews. Workers
      // can read the same private staging buffer until every shard settles.
      if(shared){
        if(!staging||staging.length<n)staging=new Uint8Array(new SharedArrayBuffer(n))
        // Copy each partition immediately before dispatch to overlap the next copy.
      }
      const source=bytes.subarray(header)
      const jobs=[]
      let start=0
      for(let i=1;i<=workers&&start<n;i++){
        let end=Math.floor(i*n/workers)
        if(end<=start)continue
        if(end<n&&source[end-1]!==10){
          const at=source.indexOf(10,end)
          end=at===-1?n:at+1
        }
        const chunk=source.subarray(start,end)
        const part=shared?staging.subarray(start,end):new Uint8Array(chunk)
        if(shared)part.set(chunk)
        jobs.push(pool[jobs.length].request(
          {bytes:part,width,sep:delimiter.charCodeAt(0),maxRows,shared},shared?[]:[part.buffer]))
        start=end
      }
      const results=await Promise.allSettled(jobs)
      let cells=0
      for(const item of results){
        if(item.status==='rejected')throw item.reason
        cells+=shared?item.value.cells:item.value.values.length
      }
      if(cells>maxRows*width)throw RangeError('Exceeded row budget')
      if(shared){
        // Exclusive output slices eliminate the per-worker result copy and
        // preserve source order even when jobs complete out of order.
        const output=new SharedArrayBuffer(cells*4)
        let offset=0
        const copies=results.map((item,i)=>{
          const at=offset
          offset+=item.value.cells
          return pool[i].request({output,at})
        })
        for(const result of await Promise.allSettled(copies))
          if(result.status==='rejected')throw result.reason
        return {names:columns,length:cells/width,values:new Int32Array(output)}
      }
      if(results.length===1)return {names:columns,length:cells/width,values:results[0].value.values}
      const values=new Int32Array(cells)
      let at=0
      for(const item of results){
        values.set(item.value.values,at)
        at+=item.value.values.length
      }
      return {names:columns,length:cells/width,values}
    }finally{busy=false}
  }
  return Object.freeze({numericCsv,close})
}
