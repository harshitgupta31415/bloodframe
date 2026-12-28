// Keep row IDs from the original CSV through every step.
export function cleanOrders(api,text,policy='last'){
  const reader=api.csvReader({types:{event:'int32',region:'utf8',amount:'int32'}})
  reader.push(new TextEncoder().encode(text))
  const table=reader.finish()
  if(table.schema.length!==3)throw Error('Use exactly event, region and amount columns.')
  const keys=table.column('event'), regions=table.column('region'), amounts=table.column('amount')
  const selected=new Set(api.unique(keys.values,keys.valid,policy))
  const complete=new Set(api.required(table.length,[keys.valid,regions.valid,amounts.valid]))
  const accepted=[],rejected=[],names=new Map(),sources=[]
  const codes=new Uint32Array(table.length)
  for(let i=0;i<table.length;i++){
    const row={source:i,event:keys.valid[i]?keys.values[i]:null,
      region:regions.valid[i]?regions.values[i]:null,amount:amounts.valid[i]?amounts.values[i]:null}
    if(!selected.has(i)||!complete.has(i)){
      const reason=!selected.has(i)?'duplicate':!keys.valid[i]?'missing event':
        !regions.valid[i]?'missing region':'missing amount'
      rejected.push({...row,reason})
      continue
    }
    if(!names.has(row.region)){
      names.set(row.region,names.size)
      sources.push([])
    }
    const group=names.get(row.region)
    codes[i]=group
    sources[group].push(i)
    accepted.push(row)
  }
  const ids=Uint32Array.from(accepted,r=>r.source)
  const aggregates=names.size?api.group(codes,amounts.values,ids,names.size):[]
  const groups=Array.from(names,([region,k])=>({region,count:Number(aggregates[k*4]),
    sum:String(aggregates[k*4+1]),sources:sources[k]}))
  const profile=api.profile(amounts.values,amounts.valid)
  return {policy,profile,groups,accepted,rejected}
}

export function csv(rows,rejected=false){
  const keys=['source','event','region','amount']
  if(rejected)keys.push('reason')
  const quote=v=>'"'+String(v??'').replaceAll('"','""')+'"'
  return [keys.join(','),...rows.map(r=>keys.map(k=>quote(r[k])).join(','))].join('\r\n')
}
