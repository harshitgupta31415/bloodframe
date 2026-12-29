import {createBloodframe} from './bloodframe.mjs'
const get=id=>document.getElementById(id)
try{
 const api=await createBloodframe()
 const names=['North','East','South','West']
 const keys=Uint32Array.from({length:120},(_,i)=>i%4)
 const values=Int32Array.from(keys,(_,i)=>((i*41+i*i*13)%107)-20)
 const valid=Uint8Array.from(keys,(_,i)=>i%13!==0)
 function render(){
  const low=+get('minimum').value, w=+get('window').value
  const ids=api.select(values,low,100,valid)
  const rows=api.group(keys,values,ids,4)
  const series=api.rolling(values,w,valid)
  get('cut').value=low
  get('width').value=w
  get('summary').textContent=ids.length+' rows selected · 120 input rows · 10 missing'
  get('groups').replaceChildren()
  names.forEach((name,i)=>{
   const record=rows.slice(i*4,i*4+4)
   const tr=get('groups').insertRow()
   tr.insertCell().textContent=name
   record.forEach((v,j)=>tr.insertCell().textContent=record[0]===0n&&j>=2?'—':String(v))
  })
  const mode=get('order').value
  const ordered=mode==='source'?ids:api.order(api.gather(values,ids).values,undefined,
    {descending:mode==='desc'}).map(i=>ids[i])
  const preview=ordered.subarray(0,10)
  const selected=api.gather(values,preview,valid)
  get('picked').textContent=ids.length===0?'No readings match. Lower the minimum.':
   'Showing '+preview.length+' of '+ids.length+' matches · original row IDs start at zero.'
  const sample=get('sample')
  sample.replaceChildren()
  preview.forEach((id,i)=>{
   const tr=sample.insertRow()
   tr.insertCell().textContent=String(id)
   tr.insertCell().textContent=names[keys[id]]
   tr.insertCell().textContent=selected.valid[i]?String(selected.values[i]):'—'
  })
  const canvas=get('series'), ctx=canvas.getContext('2d')
  ctx.clearRect(0,0,960,200)
  for(let i=0;i<120;i++){
   if(!series[2*i+1])continue
   const h=Number(series[2*i])/Number(series[2*i+1])*1.75
   ctx.fillStyle=h<0?'#ffb57b':'#ff422d'
   ctx.fillRect(i*8,156,6,-h)
  }
 }
 get('order').onchange=render
 for(const id of ['minimum','window']){get(id).disabled=false;get(id).oninput=render}
 get('reset-demo').onclick=()=>{
  for(const id of ['minimum','window'])get(id).value=get(id).defaultValue
  render()
 }
 render()
}catch{get('summary').textContent='Unable to load Bloodframe. Serve the web folder over HTTP.'}
