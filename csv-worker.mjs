// Each worker owns one Wasm instance and reuses its parsing arena.
const node=typeof process!=='undefined' && process.versions?.node
const port=node?(await import('node:worker_threads')).parentPort:globalThis
let e,ptr=0,allocated=0,parsed=null

async function receive({module,bytes,width,sep,maxRows,shared,output,at}){
  try{
    if(module){
      e=(await WebAssembly.instantiate(module)).exports
      e.__wasm_call_ctors?.()
      if(typeof e.bf_csv_block!=='function')throw Error('CSV block export missing')
      port.postMessage({ready:true})
      return
    }
    if(output){
      new Int32Array(output,at*4,parsed.length).set(parsed)
      parsed=null
      port.postMessage({copied:true})
      return
    }
    parsed=null
    const offset=Math.ceil(bytes.length/16)*16
    const cells=Math.min(maxRows*width,Math.ceil(bytes.length/2))
    const size=offset+cells*4
    if(size>128*1024*1024)throw RangeError('CSV partition too large')
    if(size>allocated){
      if(ptr)e.blood_free(ptr,allocated)
      allocated=0
      ptr=e.blood_alloc(size,16)
      if(!ptr)throw RangeError('Insufficient worker memory')
      allocated=size
    }
    new Uint8Array(e.memory.buffer,ptr,bytes.length).set(bytes)
    const length=e.bf_csv_block(ptr,bytes.length,width,sep,ptr+offset,cells)
    if(length<0)throw RangeError(length===-2?'Exceeded row budget':'Invalid integer CSV')
    const view=new Int32Array(e.memory.buffer,ptr+offset,length*width)
    if(shared){
      parsed=view
      port.postMessage({cells:view.length})
      return
    }
    const values=view.slice()
    port.postMessage({values},[values.buffer])
  }catch(error){
    port.postMessage({error:error.message})
  }
}
if(node)port.on('message',receive)
else port.onmessage=event=>receive(event.data)
