import { z } from 'zod'

interface OfficialRow {
  message_id:string; msg_type:string; create_time:string; body:{content:string}; deleted?:boolean; updated?:boolean
}
interface DisplayRow { message_id:string; message_position?:string|null; deleted:boolean; updated?:boolean }
interface Item { id:string; at:number|null; text:string|null; position:number|null }

function positive(value:unknown) {
  if (typeof value!=='number' && (typeof value!=='string' || !/^[1-9]\d*$/u.test(value))) return null
  const n=Number(value)
  return Number.isSafeInteger(n) && n>0 ? n : null
}

function counts<T>(values:readonly T[]) {
  const result=new Map<T,number>()
  for (const value of values) result.set(value,(result.get(value) ?? 0)+1)
  return result
}

function eligible(rows:readonly Item[]) {
  const ids=counts(rows.map(r=>r.id)), positions=counts(rows.flatMap(r=>r.position===null ? [] : [r.position]))
  const result=new Map<string,Item[]>()
  const excluded=new Set<string>()
  let collisions=0
  for (const item of rows) {
    const key=item.text?.trim() && item.at!==null ? JSON.stringify([item.at,item.text]) : null
    if ((ids.get(item.id) ?? 0)>1 || (item.position!==null && (positions.get(item.position) ?? 0)>1)) {
      if (key!==null) excluded.add(key)
      collisions++
      continue
    }
    if (key===null) continue
    const group=result.get(key)
    if (group) group.push(item)
    else result.set(key,[item])
  }
  return {result,collisions,excluded}
}

const sdkRow=z.object({
  msg_id:z.string().regex(/^[1-9]\d*$/u),msg_type_name:z.string(),create_time:z.unknown(),position:z.unknown(),content:z.string(),
  is_recalled:z.union([z.boolean(),z.number()]).optional(),is_edited:z.union([z.boolean(),z.number()]).optional(),
})

/** Rank evidence within these samples only. Room identity and permission are checked independently by the caller. */
export function compareHistorySamples(nativeRows:readonly unknown[],officialRows:readonly OfficialRow[],displayRows:readonly DisplayRow[]) {
  if ([nativeRows.length,officialRows.length,displayRows.length].some(size=>size>50)) throw Error('Comparison exceeds one page')
  const native:Item[]=nativeRows.map(value=>{
    const r=sdkRow.parse(value), second=positive(r.create_time)
    return {id:r.msg_id,position:positive(r.position),at:second!==null && second<10_000_000_000 ? second:null,
      text:r.msg_type_name==='TEXT' && !r.is_recalled && !r.is_edited ? r.content:null}
  })
  const displayed=counts(displayRows.map(r=>r.message_id))
  const positions=new Map(displayRows.filter(r=>displayed.get(r.message_id)===1 && !r.deleted && !r.updated)
    .map(r=>[r.message_id,positive(r.message_position)]))
  const officiallyHidden=new Set(displayRows.filter(r=>r.deleted || r.updated || displayed.get(r.message_id)!==1).map(r=>r.message_id))
  const official:Item[]=officialRows.map(r=>{
    if (!/^om_[a-zA-Z0-9_-]+$/u.test(r.message_id)) throw Error('Invalid official message identity')
    let text:string|null=null
    if (r.msg_type==='text' && !r.deleted && !r.updated && !officiallyHidden.has(r.message_id)) {
      try {
        const data:unknown=JSON.parse(r.body.content)
        if (typeof data==='object' && data!==null && 'text' in data && typeof data.text==='string') text=data.text
      } catch { /* A message with unsupported content contributes no text evidence. */ }
    }
    return {id:r.message_id,position:positions.get(r.message_id) ?? null,
      at:/^\d{13}$/u.test(r.create_time) ? Math.floor(Number(r.create_time)/1000) : null,text}
  })
  const left=eligible(native), right=eligible(official)
  let ambiguousGroups=0, sameSecondAndText=0, agreeingPosition=0, opposingPosition=0
  for (const [key,a] of left.result) {
    const b=right.result.get(key)
    if (!b) continue
    if (left.excluded.has(key) || right.excluded.has(key) || a.length!==1 || b.length!==1) {ambiguousGroups++; continue}
    const x=a[0]!.position,y=b[0]!.position
    if (x!==null && y!==null && x!==y) {opposingPosition++;continue}
    sameSecondAndText++
    if (x!==null && x===y) agreeingPosition++
  }
  return {nativeRows:native.length,officialRows:official.length,officialDisplayRows:displayRows.length,
    nativePlain:native.filter(r=>r.text!==null && r.at!==null).length,
    officialPlain:official.filter(r=>r.text!==null && r.at!==null).length,
    sameSecondAndText,agreeingPosition,opposingPosition,ambiguousGroups,
    nativeConflictingRows:left.collisions,officialConflictingRows:right.collisions}
}
