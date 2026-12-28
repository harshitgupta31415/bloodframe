import {cleanOrders,csv} from './orders.mjs'
import {createBloodframe} from '../bloodframe.mjs'
async function load(url){
  const response=await fetch(url)
  if(!response.ok)throw Error('Cannot load the library')
  return response.arrayBuffer()
}

export async function execute(input,read=load){
  const bytes=await read(new URL('../bloodframe.wasm',import.meta.url))
  const api=await createBloodframe(bytes)
  if(input.mode==='orders'){
    const report=cleanOrders(api,input.orders,input.policy)
    const rows=report.groups.map(g=>({...g,sources:g.sources.join(', ')}))
    const {profile,accepted,rejected}=report
    return {report,rows,stats:{Accepted:accepted.length,Rejected:rejected.length,
      'Blank amounts':profile.missing,'Valid zeros':profile.zeros},
      message:'Source IDs start at zero. Inspect all retained and rejected rows below. CSV exports preserve input text. Only open trusted data in spreadsheets.',
      audit:[csv(accepted),csv(rejected,true)]}
  }
  function parse(csv,key){
    const reader=api.csvReader({types:{[key]:'int32'}})
    reader.push(new TextEncoder().encode(csv))
    return reader.finish()
  }
  const left=parse(input.left,input.key),right=parse(input.right,input.rightKey)
  const ids=left.join(right,input.key,{rightKey:input.rightKey,how:input.how,maxRows:50000})
  const keys=left.column(input.key)
  const matches=new Set()
  const rows=Array.from({length:ids.length/2},(_,i)=>{
    const l=ids[2*i],r=ids[2*i+1]
    if(r>=0)matches.add(l)
    return {left:l,right:r<0?null:r,key:keys.valid[l]?keys.values[l]:null,result:r<0?'unmatched':'matched'}
  })
  function columns(table){
    return Object.fromEntries(table.schema.map(({name})=>{
      const {values,valid}=table.column(name)
      return [name,Array.from(values,(x,i)=>!valid.length||valid[i]?x:null)]
    }))
  }
  return {stats:{Orders:left.length,'Result rows':rows.length,'Matched IDs':matches.size},rows,
    report:{pairs:rows,left:columns(left),right:columns(right)},
    message:'Zero-based source IDs. Repeated keys produce a pair for every match. The download stores each source column once.'}
}
