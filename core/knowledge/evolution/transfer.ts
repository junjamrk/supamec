import { z } from 'zod'

const tag=z.string().regex(/^[A-Za-z0-9_-]{1,64}$/).refine(s=>s!=='__proto__')
const features=z.record(tag,tag).refine(f=>Object.keys(f).length>=1 && Object.keys(f).length<=8)
export const lessonSchema=z.object({
  features, strategy:tag, note:z.string().trim().min(1).max(320), verifiedAt:z.number().int().nonnegative(),
}).strict()
export type VerifiedLesson=z.infer<typeof lessonSchema>
export type Example={eventId:string;lesson:VerifiedLesson;version:string}
export type Recall={sources:string[];keys:string[]}

// Learn the smallest context that distinguishes the procedure, never a new
// action or a tool grant. Inputs contain at most one verified event per subject,
// newest first. Recompute from the ledger so corrections and retractions apply
// to the next task without a second store of stale rules.
export function recallLesson(history:Iterable<Example>,context:Record<string,string>) {
  if (!features.safeParse(context).success) return
  const names=Object.keys(context).sort()
  const keys=names.map(name=>[name])
  for (const [i,name] of names.entries()) {
    for (const other of names.slice(i+1)) keys.push([name,other])
  }
  // Stream even the oldest corrections. A recent-N cutoff could both erase a
  // rare skill and make a repeated error look unanimous. Keep at most 36 x 3
  // references regardless of the number of receipts.
  const candidates=keys.map(keys=>({keys,rows:[] as Example[],contrast:false,conflict:false}))
  let identical=true
  for (const row of history) {
    const {features:past,strategy}=row.lesson
    const agrees=(k:string)=>past[k]===context[k]
    identical &&= Object.keys(past).length===names.length && names.every(agrees)
    for (const c of candidates) {
      if (c.conflict) continue
      if (!c.keys.every(agrees)) { c.contrast=true; continue }
      if (c.rows.length && c.rows[0]!.lesson.strategy!==strategy) c.conflict=true
      else if (c.rows.length<3 && !c.rows.some(r=>r.version===row.version)) c.rows.push(row)
    }
  }
  const matches=candidates.filter(c=>!c.conflict && c.rows.length===3 && (c.contrast || identical))
  if (!matches.length || new Set(matches.map(m=>m.rows[0]!.lesson.strategy)).size!==1) return
  const best=matches[0]!
  return project(identical ? names : best.keys,best.rows)
}

function project(keys:string[],rows:Example[]) {
  const recall:Recall={keys,sources:rows.map(r=>r.eventId)}
  // Only the compact host-supplied note reaches the worker. No other task
  // inputs, identity, paths, model output or feedback are returned.
  const {note,strategy}=rows[0]!.lesson
  return {recall,note,strategy}
}
