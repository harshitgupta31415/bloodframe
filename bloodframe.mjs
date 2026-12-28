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
  return {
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
    group(keys,values,ids,groups) {
      if(!(keys instanceof Uint32Array && values instanceof Int32Array && ids instanceof Uint32Array)) throw TypeError('Invalid typed columns')
      return call([keys,values,ids],BigInt64Array,4*positive(groups),(a,d,n)=>4*e.bf_group(...a,groups,d,n))
    },
    rolling(values,width,valid=new Uint8Array()) {
      columns(values,valid)
      positive(width)
      return call([values,valid],BigInt64Array,2*values.length,(a,d,n)=>2*e.bf_window(...a,width,d,n))
    }
  }
}
