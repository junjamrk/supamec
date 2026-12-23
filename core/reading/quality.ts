import { createHash, randomUUID } from 'node:crypto'
import { z } from 'zod'
import { LearningLedger } from '../learning/store.ts'
import { ConnectionError } from '../model/connection-types.ts'
import type { UsageLedger } from '../model/usage.ts'
import { withStoreSavepoint } from '../storage/savepoint.ts'
import { examples } from './benchmark.ts'
import type { Answers, DecisionRequest } from './decision.ts'
import type { DecisionResult, ReadingContext, ReadingModels } from './models.ts'
import { conversationDecision, judgment, judgmentKind, readJudgment, rubricVersion, type JudgmentKind } from './rubric.ts'
import { qualified, score, scoreSchema, type Comparison, type Score } from './score.ts'

const use = z.enum(['reading','shadow'])
const phase = z.enum(['shadow','held','promoted','withdrawn'])
const benchmark = z.object({
  run:z.string(), completed:z.number(), samples:z.string(), scores:z.string().nullable(),
})
export const measureBody = z.object({
  use, run:z.string().uuid().optional(), offset:z.number().int().nonnegative().default(0),
}).strict()
export const measureResult = z.object({
  run:z.string(), use, model:z.string(), completed:z.number(), total:z.number(), scores:z.array(scoreSchema),
  unavailable:z.string().optional(),
})
export const promotionState = z.object({
  kind:judgmentKind, status:phase, updatedAt:z.number(), scores:z.array(scoreSchema),
})
export const qualityReport = z.object({
  rubric:z.string(), reading:z.string().nullable(), shadow:z.string().nullable(),
  promotions:z.array(promotionState), benchmark:z.array(scoreSchema), pairs:z.number(),
})
const hash = (x:unknown) => createHash('sha256').update(JSON.stringify(x)).digest('hex')
const sampleId = (source:string|undefined, session:string|undefined, id:string) => hash([source,session,id])
const names = judgmentKind.options
// 姓名和其他卡片可能使用另一种语言。评分只看本条消息。
function languageOf(evidence:string) {
  let text=evidence
  if(evidence.startsWith('{')){
    try {
      const message:unknown=JSON.parse(evidence)
      if(message && typeof message==='object' && 'text' in message && typeof message.text==='string')text=message.text
    } catch { /* 普通文本也可以以左花括号开头。 */ }
  }
  return /\p{Script=Han}/u.test(text)?'zh':'en'
}
function measuredAnswers(row:Answers[string]|undefined) {
  return readJudgment(row && Object.fromEntries(names.map(k=>[k,row[k]!])))
}
type Target = NonNullable<ReturnType<ReadingModels['describe']>>
type Pair = { incumbent:Target; challenger:Target }
type Run = (req:DecisionRequest, ctx:ReadingContext)=>Promise<DecisionResult>
function subset(request:DecisionRequest, keys:readonly string[]):DecisionRequest {
  return {...request, questions:Object.fromEntries(keys.map(key=>[key,request.questions[key]!]))}
}

export class JudgeQuality {
  private readonly ledger:UsageLedger
  private readonly learning:LearningLedger
  private readonly models:ReadingModels
  private readonly running = new Set<string>()
  private readonly issue:Run
  constructor(ledger:UsageLedger, models:ReadingModels, issue:Run) {
    this.ledger=ledger
    this.learning=new LearningLedger(ledger.db,ledger.now)
    this.models=models
    this.issue=issue
  }

  private pair():Pair|undefined {
    const incumbent=this.models.describe()
    const challenger=this.models.describe('shadow')
    if(incumbent && challenger && incumbent.judge!==challenger.judge)return {incumbent,challenger}
  }
  private ids(pair:Pair) {
    return [this.ledger.owner,rubricVersion,pair.incumbent.judge,pair.challenger.judge] as const
  }
  private test(judge:string) {
    const {db,owner}=this.ledger
    const row=db.prepare('SELECT * FROM reading_benchmarks WHERE owner=? AND rubric=? AND judge=?').get(owner,rubricVersion,judge)
    return row && benchmark.parse(row)
  }
  private scores(judge:string) {
    const raw=this.test(judge)?.scores
    return raw ? z.array(scoreSchema).parse(JSON.parse(raw)) : []
  }
  private promotions(pair:Pair) {
    return this.ledger.db.prepare(`SELECT kind,status,updated_at AS updatedAt,scores FROM reading_promotions
      WHERE owner=? AND rubric=? AND incumbent=? AND challenger=? ORDER BY kind`).all(...this.ids(pair))
      .map(row=>promotionState.parse({...row,scores:JSON.parse(String(row.scores))}))
  }
  report():z.infer<typeof qualityReport> {
    const pair=this.pair()
    const reader=this.models.describe()?.choice
    const count=pair && this.ledger.db.prepare(`SELECT COUNT(*) AS n FROM reading_pairs
      WHERE owner=? AND rubric=? AND incumbent=? AND challenger=?`).get(...this.ids(pair))
    return {
      rubric:rubricVersion,reading:reader?.model||reader?.id||null,
      shadow:pair?.challenger.choice.model||pair?.challenger.choice.id||null,
      promotions:pair?this.promotions(pair):[],benchmark:pair?this.scores(pair.challenger.judge):[],pairs:Number(count?.n??0),
    }
  }

  private log(target:Target, kind:JudgmentKind, status:string, scores:readonly Score[]) {
    this.learning.recordTask({
      owner:this.ledger.owner,taskId:randomUUID(),taskKind:'reading/'+kind+'/'+status,
      audience:target.choice.model || target.choice.id,
      input:{rubric:rubricVersion,kind,status,judge:target.judge,scores:scores.filter(s=>s.kind===kind)},
    })
  }

  // The owner can measure a source in bounded calls. Labels never enter the model input.
  async measure(input:z.infer<typeof measureBody>):Promise<z.infer<typeof measureResult>> {
    const target=this.models.describe(input.use)
    if(!target)throw new ConnectionError('no_reading_source',409)
    const {db,owner,now}=this.ledger
    const {judge}=target
    if(this.running.has(judge))throw new ConnectionError('measurement_busy',409)
    const prior=this.test(judge)
    if(input.run ? prior?.run!==input.run || prior.completed!==input.offset : input.offset!==0) {
      throw new ConnectionError('measurement_changed',409)
    }
    const run=input.run??randomUUID()
    const total=examples.length
    const offset=input.offset
    const model=target.choice.model || target.choice.id
    const base={run,use:input.use,model,total}
    if(offset===total)return {...base,completed:total,scores:this.scores(judge)}
    const group=examples.slice(offset,offset+25)
    this.running.add(judge)
    try{
      if(!input.run){
        db.prepare(`INSERT INTO reading_benchmarks(owner,judge,rubric,run,completed,received,samples)
          VALUES(?,?,?,?,0,?,'[]') ON CONFLICT(owner,judge,rubric) DO UPDATE SET
          run=excluded.run,completed=0,received=excluded.received,samples='[]'`).run(owner,judge,rubricVersion,run,now())
      }
      const request=conversationDecision(group.map(({id,evidence})=>({id,evidence})))
      const result=await this.issue(request,{sensitivity:'normal',use:input.use,origin:'owner',source:'benchmark'})
      if(result.status==='unavailable')return {...base,completed:offset,scores:[],unavailable:result.reason}
      if(result.judge!==judge)throw new ConnectionError('measurement_changed',409)
      const observed=input.run && prior ? judgment.array().parse(JSON.parse(prior.samples)) : []
      for(const {id} of group)observed.push(readJudgment(result.answers[id]))
      const completed=observed.length
      const scores=completed===total?score(examples.map(({language,expected},i)=>({language,expected,observed:observed[i]!})),'benchmark'):[]
      withStoreSavepoint(db,()=>{
        const written=db.prepare(`UPDATE reading_benchmarks SET completed=?,last_call=?,received=?,samples=?,
          scores=COALESCE(?,scores) WHERE owner=? AND judge=? AND rubric=? AND run=? AND completed=?`)
          .run(completed,result.call,now(),JSON.stringify(observed),scores.length?JSON.stringify(scores):null,owner,judge,rubricVersion,run,offset)
        if(written.changes!==1)throw new ConnectionError('measurement_changed',409)
        if(scores.length){
          const pair=this.pair()
          for(const kind of names){
            this.log(target,kind,qualified(scores,kind)?'measured':'below',scores)
          }
          if(pair?.challenger.judge===judge)this.review(pair,true)
        }
      })
      return {...base,completed,scores}
    }finally{this.running.delete(judge)}
  }

  private review(pair:Pair, force=false) {
    const {db,now}=this.ledger
    const latest=db.prepare(`SELECT seq,language,expected,observed,behavior,response FROM reading_pairs WHERE owner=? AND rubric=?
      AND incumbent=? AND challenger=? ORDER BY seq DESC LIMIT 800`).all(...this.ids(pair))
    const seq=Number(latest[0]?.seq??0)
    const statuses=this.promotions(pair)
    if(!force && statuses.length && statuses.every(row=>row.status==='shadow') && latest.length<200)return
    const benchmark=this.scores(pair.challenger.judge)
    const comparisons:Comparison[]=latest.map(row=>{
      const expected=judgment.parse(JSON.parse(String(row.expected)))
      if(row.behavior!=null)expected.needs_owner=row.behavior===1
      if(row.response!=null)expected.should_speak=row.response===1
      return {language:row.language==='zh'?'zh':'en',expected,observed:judgment.parse(JSON.parse(String(row.observed)))}
    })
    const scores=score(comparisons,'traffic')
    const save=db.prepare(`INSERT INTO reading_promotions(owner,rubric,incumbent,challenger,kind,status,checked_seq,updated_at,scores)
      VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(owner,rubric,incumbent,challenger,kind) DO UPDATE SET
      status=excluded.status,checked_seq=excluded.checked_seq,updated_at=excluded.updated_at,scores=excluded.scores`)
    for(const kind of names){
      const before=statuses.find(row=>row.kind===kind)?.status
      const perKind=scores.filter(row=>row.kind===kind)
      const enough=perKind.length>0 && perKind.every(row=>row.ready)
      const below=(benchmark.length>0 && !qualified(benchmark,kind)) || perKind.some(row=>row.ready && !row.pass)
      const good=qualified(benchmark,kind) && enough && qualified(scores,kind)
      const status=below ? (before==='promoted'||before==='withdrawn'?'withdrawn':'held')
        : good ? 'promoted' : before??'shadow'
      save.run(...this.ids(pair),kind,status,seq,now(),JSON.stringify(perKind))
      if(status!==before)this.log(pair.challenger,kind,status,below && !enough?benchmark:scores)
    }
  }

  // A declined draft is evidence about speaking, never proof that the task no longer matters.
  response(session:string,event:string,accepted:boolean) {
    const row=this.ledger.db.prepare('SELECT source FROM reading_items WHERE owner=? AND session=? AND event=? AND rules IS NULL')
      .get(this.ledger.owner,session,event)
    if(row)this.feedback(String(row.source),session,event,accepted,'response')
  }

  feedback(source:string,session:string,event:string,handled:boolean|null,kind:'behavior'|'response'='behavior') {
    const pair=this.pair()
    if(!pair)return
    const {db}=this.ledger
    withStoreSavepoint(db,()=>{
      const changed=db.prepare(`UPDATE reading_pairs SET ${kind}=? WHERE owner=? AND rubric=? AND incumbent=?
        AND challenger=? AND sample=?`).run(handled===null?null:Number(handled),...this.ids(pair),sampleId(source,session,event))
      if(changed.changes)this.review(pair,true)
    })
  }

  private record(pair:Pair,request:DecisionRequest,ctx:ReadingContext,primary:Extract<DecisionResult,{status:'answered'}>,secondary:Extract<DecisionResult,{status:'answered'}>) {
    const {db,now}=this.ledger
    const comparisons=request.items.map(({id,evidence})=>({
      id:sampleId(ctx.source,ctx.session,id),language:languageOf(evidence),
      expected:measuredAnswers(primary.answers[id]),observed:measuredAnswers(secondary.answers[id]),
    }))
    withStoreSavepoint(db,()=>{
      const put=db.prepare(`INSERT OR IGNORE INTO reading_pairs(owner,rubric,incumbent,challenger,sample,language,observed_at,
        expected,observed,primary_call,shadow_call) VALUES(?,?,?,?,?,?,?,?,?,?,?)`)
      for(const row of comparisons)put.run(...this.ids(pair),row.id,row.language,now(),JSON.stringify(row.expected),
        JSON.stringify(row.observed),primary.call,secondary.call)
      this.review(pair)
    })
  }

  async decide(request:DecisionRequest,ctx:ReadingContext):Promise<DecisionResult> {
    const extra=request.questions.progress && request.questions.relation ? ['progress','relation'] : []
    if(ctx.use || request.purpose!=='conversation' || request.rubricVersion!==rubricVersion ||
      !names.every(k=>request.questions[k]) || Object.keys(request.questions).length!==names.length+extra.length)return this.issue(request,ctx)
    const pair=this.pair()
    if(!pair || (!pair.challenger.local && ctx.sensitivity!=='normal') ||
      (!pair.incumbent.local && ctx.sensitivity==='l4'))return this.issue(request,ctx)
    const languages=new Set(request.items.map(item=>languageOf(item.evidence)))
    const active=new Set(this.promotions(pair).filter(row=>row.status==='promoted' &&
      [...languages].every(language=>row.scores.some(s=>s.language===language && s.pass))).map(row=>row.kind))
    const compare=ctx.compare ?? parseInt(hash([pair.challenger.judge,ctx.session,request.items[0]?.id]).slice(0,8),16)%10===0
    // 新题没有独立的合格记录。所指的卡片和处理结果必须来自同一轮，不能把 A 的进展用在 B 上。
    if(extra.length)active.delete('same_matter')
    const primaryKeys=[...names.filter(k=>compare||!active.has(k)),...extra]
    const secondaryKeys=names.filter(k=>compare||active.has(k))
    const partial=active.size>0 && active.size<names.length ? ctx.parts : undefined
    const first=subset(request,primaryKeys)
    const route={
      reader:pair.incumbent.judge,partner:pair.challenger.judge,kinds:[...active],
      native:false, // Q87 后只能由代理作文本选择，没有原生分数。
    }
    const { retained } = ctx
    const currentItems = () => retained ? request.items.filter(item => retained(item.id)) : request.items
    const prior=partial?.load(first,route,this.ledger)
    const primary=prior ?? (primaryKeys.length?await this.issue(first,{
      ...ctx,use:'reading',role:active.size===names.length?'reference':'active',
    }):undefined)
    if(!prior && primary?.status==='answered')partial?.save(first,route,primary)
    if(primary?.status==='unavailable' && active.size!==names.length)return primary
    if(this.models.describe()?.judge!==pair.incumbent.judge || this.models.describe('shadow')?.judge!==pair.challenger.judge){
      return {status:'unavailable',reason:'permission'}
    }
    if(secondaryKeys.length && primary && ctx.confirmEvidence &&
      !await ctx.confirmEvidence(primary.status==='answered'?'paid':undefined)){
      return {status:'unavailable',reason:'permission'}
    }
    const remaining = currentItems()
    if (!remaining.length) return {status:'unavailable', reason:'permission'}
    const secondary=secondaryKeys.length?await this.issue(subset({...request,items:remaining},secondaryKeys),{
      ...ctx,use:'shadow',role:active.size?'active':'shadow',onStart:active.size?ctx.onStart:undefined,
    }):undefined
    if(secondary?.status==='unavailable' && (active.size || secondary.reason==='permission'))return secondary
    const items = currentItems()
    if (!items.length) return {status:'unavailable', reason:'permission'}
    if(compare && primary?.status==='answered' && secondary?.status==='answered'){
      this.record(pair,{...request,items},ctx,primary,secondary)
    }
    if(!active.size && primary)return primary
    if(secondary?.status!=='answered')return {status:'unavailable',reason:'provider_error'}
    if(active.size===names.length)return secondary
    if(primary?.status!=='answered')return {status:'unavailable',reason:'provider_error'}
    const answers:Answers=Object.fromEntries(items.map(({id})=>[id,{
      ...primary.answers[id], ...Object.fromEntries([...active].map(k=>[k,secondary.answers[id]![k]!])),
    }]))
    return {...primary,answers,adoption:{judge:secondary.judge,call:secondary.call,kinds:route.kinds}}
  }
}
