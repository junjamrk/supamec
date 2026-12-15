import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'

const name=z.string().min(1).max(128).refine(s=>s.trim()===s)
const identity=z.object({id:name,revision:z.number().int().positive().safe()})
const record=identity.extend({
  from:name,to:name,title:z.string().min(1).max(512),dueAt:z.string().datetime({offset:true}),
}).strict()
const ledger=z.object({rows:z.array(record).min(1).max(48)}).strict()
const proposal=z.object({items:z.array(identity.strict()).max(48)}).strict()
type Row=z.infer<typeof record>

export function commitments(owner:string,data:unknown) {
  const {rows}=ledger.parse(data)
  const versions=new Map<string,Row>()
  const latest=new Map<string,Row>()
  const key=(row:{id:string;revision:number})=>JSON.stringify([row.id,row.revision])
  for (const row of rows) {
    const prior=versions.get(key(row))
    if (prior && !isDeepStrictEqual(row,prior)) throw new Error('Conflicting commitment revision')
    if ((row.from===owner)===(row.to===owner)) throw new Error('Expected one owner per commitment')
    versions.set(key(row),row)
    if ((latest.get(row.id)?.revision ?? 0)<row.revision) latest.set(row.id,row)
  }
  const byId=(a:Row,b:Row)=>a.id<b.id ? -1 : a.id>b.id ? 1 : 0
  const expected=[...latest.values()].sort(byId).map(row=>({
    ...row,kind:row.from===owner ? 'commitment' : 'waiting_for',
  }))
  const revised=versions.size>latest.size
  return {
    context:{rows},extension:'json',
    features:{versions:revised?'multiple':'single',duplicates:versions.size<rows.length?'yes':'no'},
    replay(strategy:string,answer:unknown) {
      if (!revised || strategy!=='highest_revision') return
      const parsed=proposal.safeParse(answer)
      if (!parsed.success) return
      // Only correct the revision of an existing selection. Never invent
      // a missing ID, drop a duplicate or carry a row across tasks.
      const {items}=parsed.data
      if (items.length!==latest.size || new Set(items.map(i=>i.id)).size!==items.length ||
          items.some(i=>!versions.has(key(i)))) return
      return {items:items.map(({id})=>({id,revision:Math.max(...rows.filter(r=>r.id===id).map(r=>r.revision))}))}
    },
    async check(dir:string,answer:unknown) {
      const parsed=proposal.safeParse(answer)
      if (!parsed.success) return null
      const items=[]
      for (const selection of parsed.data.items) {
        const row=versions.get(key(selection))
        if (!row) return null
        // Only the owner-bound source establishes the parties and direction.
        items.push({...row,kind:row.to===owner ? 'waiting_for' : 'commitment'})
      }
      const file=join(dir,'ledger.json')
      writeFileSync(file,JSON.stringify(items.sort(byId),null,2)+'\n',{mode:0o600})
      const copy=readFileSync(file,'utf8')
      if (!isDeepStrictEqual(JSON.parse(copy),expected)) return null
      return {copy,lesson:revised
        ? {strategy:'highest_revision',note:'For repeated IDs the highest numeric revision won, regardless of row order. Check every ID.'}
        : {strategy:'distinct_ids',note:'Each distinct ID appeared once in the accepted ledger. Retain both directions.'}}
    },
  }
}
