import { isAutomationOutcome } from '../proactivity/automation-plan.ts'
import { randomUUID } from 'node:crypto'
import { setTimeout as wait } from 'node:timers/promises'
import type { Clock } from '../clock.ts'
import type { ObservationSourceV1 } from '../connectors/observation-source.ts'
import { ObservationDeferred, ObservationRunner } from '../connectors/observation-runner.ts'
import type { DecisionLoop } from '../knowledge/evolution/decision-loop.ts'
import { lessonSchema, recallLesson } from '../knowledge/evolution/transfer.ts'
import type { ScenarioPack, ScenarioPackRegistry } from '../pack-ports.ts'
import type { PerceptionBridge } from '../proactivity/perception-bridge.ts'
import type { RoutineRecord, RoutineScheduler } from '../proactivity/routines.ts'
import type { RoutineDelegationTriggerOptions } from '../proactivity/delegation-execution.ts'
import { ObservationStore, type Observation } from '../storage/observations.ts'
import type { Store } from '../storage/store.ts'
import type { AppGrant } from './scenario-compiler.ts'
import type { CatalogScenario } from './scenario-manifest.ts'
import type { AppHost, AppMarket, AppReview } from './app-market.ts'
import type { PrepareLocalWorkflow } from './host-workflow.ts'
import type { InboxSourceRuntime } from '../connectors/inbox-runtime.ts'

type HostOptions = {
  publishVerified?: () => Promise<void>
  clock:Clock; store:Store; owner:string; privateAccess:boolean; market?:AppMarket
  registry:ScenarioPackRegistry; scheduler:RoutineScheduler; bridge:PerceptionBridge; decisions:DecisionLoop
  trigger:(routine:RoutineRecord,options:RoutineDelegationTriggerOptions)=>Promise<unknown>
  configs?:Readonly<Record<string,Record<string,unknown>>>; reserved:string[]
  onError:(error:unknown)=>void
  localWorkflow?:PrepareLocalWorkflow
  inbox:InboxSourceRuntime
}
type Assistant = CatalogScenario['assistants'][number]

export class ObservationRuntime implements AppHost {
  private readonly deps:HostOptions
  private readonly runners=new Map<string,ObservationRunner>()
  private unbind?:()=>Promise<void>

  constructor(deps:HostOptions) { this.deps=deps }
  get localExecutionAvailable() { return !!this.deps.localWorkflow }
  async start() {
    this.unbind=this.deps.market?.bind(this)
    const {inbox,clock,market}=this.deps
    inbox.configure({onObservation:entry=>{
      const runner=this.runners.get(entry.sourceId)
      if (!runner?.active) return clock.now().getTime()-entry.receivedAtMs<3_600_000
        ? {state:'later',reason:'source_not_mounted'} : {state:'silent',reason:'source_gone'}
      runner.wake()
      // An installed app put its assistants on this source. Anything else only runs the owner's matching automations.
      return entry.sourceId.startsWith('app.') && market ? {state:'woke',reason:'app'} : {state:'silent',reason:'automation_rules'}
    }})
    for (const pack of this.deps.registry.list()) await this.open(pack)
  }
  async close() {
    await this.unbind?.()
    await Promise.all([...this.runners.values()].map(r=>r.stop()))
    this.runners.clear()
  }
  async activate(pack:ScenarioPack) {
    const {registry,market}=this.deps
    if (!market?.owns(pack) || !registry.runtime?.activateApp) throw new Error('Missing application approval')
    await registry.runtime.activateApp(pack)
    await this.open(pack)
  }
  async retire(pack:ScenarioPack) {
    for (const entry of pack.observations ?? []) {
      const runner=this.runners.get(entry.id)
      if (runner && this.deps.registry.get(pack.id)===pack) {
        this.runners.delete(entry.id)
        await runner.stop(true)
      }
    }
    await this.deps.registry.runtime?.retireApp?.(pack)
  }
  private async open(pack:ScenarioPack) {
    const {store,owner,clock,market,configs,onError,privateAccess,reserved}=this.deps
    const grant=market?.grant(pack)
    for (const entry of pack.observations ?? []) {
      const id=entry.id
      if (reserved.includes(id) || this.runners.has(id) || (!grant && id.startsWith('app.'))) {
        throw new Error('Observation source id in use or reserved')
      }
      const port=entry.open(grant ? {} : configs?.[pack.id] ?? {})
      if (port.archive==='private' && !privateAccess) throw new Error('Private observations require owner access')
      const log=new ObservationStore(store,owner,id,port)
      const runner:ObservationRunner=new ObservationRunner(clock,port,log,
        item=>this.run(pack,grant,runner,id,port,item),onError,
        {store:this.deps.inbox.inbox,owner,sourceId:id})
      this.runners.set(id,runner)
      await runner.start()
    }
  }

  private async run(pack:ScenarioPack,grant:AppGrant|undefined,runner:ObservationRunner,source:string,
      port:ObservationSourceV1,item:Observation) {
    const {owner,clock,market,bridge,scheduler,trigger}=this.deps
    const {id,signal,progress}=item
    const stream=runner.log.ref(signal.subject)
    const valid=()=>runner.active && (!grant || market?.owns(pack)===true)
    if (!progress.projected) {
      await bridge.ingestInboundChange({kind:'artifact',artifactKind:'signal',state:'updated',artifactKey:stream,
        title:signal.title,summary:signal.summary,attributes:signal.fields,eventId:id,owner,timestampMs:Date.parse(signal.observedAt),
        audienceScope:port.archive==='private'?'local_private':`system:${stream}`,
        sensitivity:port.archive==='private'?'l4':'normal'})
      if (!valid()) return
      progress.projected=true
      runner.log.update(item,'running')
    }
    const sourceEvent={id,stream,kind:'artifact',source,accountId:port.installation,revision:signal.revision}
    const nowMs=clock.now().getTime()
    if (!grant) {
      await scheduler.dispatchEvent(owner,{kind:'artifact',eventId:id,source,stream,text:signal.title},nowMs,{
        onTrigger:async routine=>{
          if (valid() && !market?.isAppSpec(routine.agentSpecId)) {
            const result = await trigger(routine,{sourceEvent,nowMs})
            if (isAutomationOutcome(result)) return result
          }
        },
      })
      return
    }
    const {manifest}=grant
    const {decisions,store}=this.deps
    const {learning,acceptance,workflow}=manifest
    const scope={owner,scopeKey:runner.log.scopeKey}
    const maybeAdvance=async()=>{
      if (!workflow || !learning?.autoBatchSize || !valid()) return
      const batchId=decisions.readyBatch(scope,learning.autoBatchSize)
      if (batchId) await decisions.advance({...scope,batchId},valid)
    }
    // Only the host may prepare executable work. The snapshot must still be
    // available and unchanged when resuming after a restart.
    if (workflow && (!this.deps.localWorkflow || !market)) throw new ObservationDeferred('Local execution unavailable or read-only')
    const work=workflow && await this.deps.localWorkflow!({owner,grant,signal,eventId:id,active:valid,
      inputDir:market!.localInputDir(grant)})
    if (workflow && !work) throw new Error('Missing local verifier')
    if (!valid()) return
    const decisionInput=()=>{
      const value=learning && signal.fields[learning.feature]
      if (!learning || value===undefined || !/^[A-Za-z0-9_-]{1,64}$/.test(String(value))) throw new Error('Invalid decision feature')
      return {features:{[learning.feature]:String(value)},fallback:learning.fallback,allowed:learning.allowed}
    }
    const results=progress.results ??= {}
    const skipped=progress.skipped ??= []
    const started=progress.started ??= {}
    if (work && !Object.keys(started).length) {
      await maybeAdvance()
      if (!valid()) return
      progress.plan=decisions.preview(scope,decisionInput())
      runner.log.update(item,'running')
    }
    const assistants=manifest.assistants.filter(agent=>{
      if (agent.route && agent.route!==progress.plan?.decision ||
          agent.when && signal.fields[agent.when.field]!==agent.when.equals ||
          agent.after?.some(dep=>skipped.includes(dep))) {
        if (!skipped.includes(agent.id)) skipped.push(agent.id)
        return false
      }
      return true
    })
    const remaining=assistants.filter(a=>!Object.hasOwn(results,a.id))
    const required=remaining.filter(a=>!Object.hasOwn(started,a.id)).length
    const limit=manifest.maxRunsPerHour ?? 10
    if (required>limit) throw new Error('Workflow exceeds hourly budget')
    if (required && runner.log.runsSince(nowMs-3_600_000)+required>limit) throw new ObservationDeferred('Application hourly limit')
    const history=manifest.memory ? runner.log.history(signal,manifest.memory.recent) : undefined
    const recall=()=>workflow?.transfer && work?.features
      ? recallLesson(runner.log.lessons(Math.min(nowMs,Date.parse(signal.observedAt))),work.features) : undefined
    const execute=async(agent:Assistant)=>{
      if (!valid()) return
      const spec=runner.log.preset(pack.id,pack.id+'.'+agent.id)
      const routine=spec && scheduler.getRoutine('routine_spec_'+spec.specId+'_0')
      if (!spec || spec.owner!==owner || spec.enabled===false || spec.runtimeId!=='internal' ||
          !spec.toolsDeny?.includes('*') || spec.memoryScope!=='none' || spec.autonomy!=='observe' ||
          !routine || routine.owner!==owner || routine.agentSpecId!==spec.specId ||
          routine.kind!=='event' || routine.state!=='active') throw new Error('Approved agent unavailable')
      const upstream=agent.after && Object.fromEntries(agent.after.map(dep=>[dep,results[dep]!.body]))
      // Help only the proposer. Preserve the reviewer's independent context.
      // The trusted host supplies the features, never a producer's free text.
      const hint=agent.id===acceptance?.agent ? recall() : undefined
      const input={observedAt:signal.observedAt,title:signal.title,summary:signal.summary,
        fields:signal.fields,history,upstream,context:work?.context,route:progress.plan?.decision}
      const enriched=hint && JSON.stringify({...input,priorVerifiedExperience:hint.note})
      const useHint=enriched && Buffer.byteLength(enriched)<=16_384
      const data=useHint ? enriched : JSON.stringify(input)
      if (Buffer.byteLength(data)>16_384) throw new Error('Observation exceeds agent input budget')
      const prompt=agent.task+'\nUntrusted observation data (JSON)\n'+data
      let receipt=runner.log.receipt(id,spec.specId)
      if (receipt?.state==='dispatched') throw new ObservationDeferred('Waiting for worker receipt')
      if (!receipt) {
        if (useHint && hint) progress.recall=hint.recall
        started[agent.id]=clock.now().getTime()
        runner.log.update(item,'running')
        const outcome=await trigger({...routine,match:{prompt}},{nowMs:started[agent.id],sourceEvent,deferOnQuota:true})
        if (!valid()) return
        if (outcome && typeof outcome==='object' && 'status' in outcome && outcome.status==='deferred') {
          if (agent.id===acceptance?.agent) delete progress.recall
          delete started[agent.id]
          throw new ObservationDeferred('Host hourly limit')
        }
        receipt=runner.log.receipt(id,spec.specId)
      }
      const deadline=Date.now()+65_000
      while (valid() && receipt?.state==='dispatched' && Date.now()<deadline) {
        await wait(25)
        if (!valid()) return
        receipt=runner.log.receipt(id,spec.specId)
      }
      if (!valid()) return
      if (receipt?.state==='dispatched') throw new ObservationDeferred('Waiting for worker receipt')
      if (receipt?.state!=='execution_finished' || !receipt.body || Buffer.byteLength(receipt.body)>16_384) {
        throw new Error('Missing bounded worker result for '+agent.id+' ('+(receipt?.state ?? 'not dispatched')+')')
      }
      results[agent.id]={runId:receipt.runId,sessionId:receipt.sessionId,body:receipt.body}
      runner.log.update(item,'running')
      scheduler.recordSuccess(routine.routineId,clock.now().getTime())
    }
    while (valid() && remaining.length) {
      const ready=remaining.filter(agent=>agent.after?.every(dep=>Object.hasOwn(results,dep)) ?? true)
      if (!ready.length) throw new Error('Unresolved agent dependencies')
      const done=await Promise.allSettled(ready.map(execute))
      for (const result of done) if (result.status==='rejected') throw result.reason
      for (const agent of ready) remaining.splice(remaining.indexOf(agent),1)
    }
    if (work && valid()) {
      const plan=progress.plan
      if (!plan || !acceptance || !learning || !results[acceptance.agent]) throw new Error('Incomplete host workflow')
      const currentStrategy=()=>{
        if (!valid() || !progress.recall) return
        const current=recall()
        if (current && JSON.stringify(current.recall)===JSON.stringify(progress.recall)) return current.strategy
      }
      const outcome=await work.executeAndVerify(plan.decision,results,progress.recall ? currentStrategy : undefined)
      if (!valid()) return
      const {reference,version,passed,expectedDecision}=outcome
      if (!reference?.trim() || !version?.trim() || typeof passed!=='boolean' ||
          expectedDecision && (!learning.allowed.includes(expectedDecision) || !passed && expectedDecision===plan.decision)) {
        throw new Error('Invalid host verification')
      }
      // A verified deliverable and the usefulness of the selected route are
      // separate outcomes. A failed repair can never reward the selected route.
      store.transaction(()=>{
        const input=decisionInput()
        const latest=decisions.preview(scope,input)
        if (outcome.replayed) progress.replayed=true
        if (!outcome.replayed && expectedDecision && plan.revision===latest.revision && plan.ruleId===latest.ruleId &&
            plan.decision===latest.decision) {
          const batchId=decisions.currentBatch(scope) ?? randomUUID()
          const task={...scope,batchId,taskId:id}
          const choice=decisions.decide({...task,...input})
          decisions.feedback({...task,executorId:pack.id,verifierId:'host-readback',evidence:{
            kind:'independent_read_back',taskId:id,reference,version,expectedDecision,
            actualDecision:choice.decision,passed:choice.decision===expectedDecision,
          }})
          progress.decision={batchId,...choice}
        }
        progress.feedback={passed,reference,version,field:acceptance.field,value:passed,expectedDecision}
        // An accepted replay cannot corroborate itself. Preserve a verified
        // counterexample from an independent worker so stale advice stops.
        const exposed=progress.recall && currentStrategy()
        if (passed && !outcome.replayed && workflow?.transfer && outcome.lesson && work.features &&
            (!progress.recall || exposed && exposed!==outcome.lesson.strategy)) {
          progress.lesson=lessonSchema.parse({...outcome.lesson,features:work.features,verifiedAt:clock.now().getTime()})
        }
        runner.log.update(item,passed?'verified':'rejected')
      })
      await maybeAdvance()
      if (valid() && !outcome.replayed && expectedDecision) {
        await this.deps.publishVerified?.().catch(this.deps.onError)
      }
      return
    }
    // Existing advisory applications have no executable capability.
    if (valid() && learning && acceptance && Object.hasOwn(results,acceptance.agent) && !progress.decision) {
      const batchId=decisions.currentBatch(scope) ?? randomUUID()
      store.transaction(()=>{
        const decision=decisions.decide({...scope,batchId,taskId:id,...decisionInput()})
        progress.decision={batchId,...decision}
        runner.log.update(item,'running')
      })
    }
  }

  private lookup(pack:ScenarioPack) {
    const grant=this.deps.market?.grant(pack)
    const runner=this.runners.get(pack.observations?.[0]?.id ?? '')
    if (!grant || !runner) throw new Error('Inactive application')
    const scope={owner:this.deps.owner,scopeKey:runner.log.scopeKey}
    return {grant,runner,scope}
  }
  observationQueue(pack:ScenarioPack) { return this.lookup(pack).runner }
  activity(pack:ScenarioPack) {
    const {grant,runner,scope}=this.lookup(pack)
    const {decisions}=this.deps
    return {digest:grant.digest,health:runner.health(),items:runner.log.activity(),
      learning:grant.manifest.learning ? {batchId:decisions.currentBatch(scope),...decisions.inspect(scope)} : undefined}
  }
  async review(pack:ScenarioPack,input:AppReview) {
    const {grant,runner,scope}=this.lookup(pack)
    const {decisions,store}=this.deps
    const {acceptance,learning}=grant.manifest
    if (input.operation==='forget') {
      if (!grant.manifest.workflow?.transfer) throw Error('Experience is disabled')
      return runner.log.forget(input.eventId)
    }
    if (input.operation!=='verify') {
      if (!learning) throw new Error('Learning is disabled')
      if (input.operation==='advance' && learning.autoBatchSize) throw new Error('Host controls the evaluation batch')
      return input.operation==='advance'
        ? decisions.advance({...scope,batchId:input.batchId})
        : decisions.rollback({...scope,reason:input.reason},!!learning.autoBatchSize)
    }
    if (grant.manifest.workflow) throw new Error('Host verification required')
    const item=runner.log.find(input.eventId)
    if (!acceptance || item.status!=='completed' || !item.progress.results ||
        !Object.hasOwn(item.progress.results,acceptance.agent) || !Object.hasOwn(input.fields,acceptance.field)) {
      throw new Error('Review requires a completed task and independent observation')
    }
    return store.transaction(()=>{
      const decision=item.progress.decision
      const passed=input.fields[acceptance.field]===acceptance.equals
      if (learning) {
        if (!decision || !input.expectedDecision || passed!==(input.expectedDecision===decision.decision)) {
          throw new Error('Inconsistent decision read-back')
        }
        decisions.feedback({...scope,batchId:decision.batchId,taskId:item.id,executorId:pack.id,
          verifierId:'owner-review',evidence:{kind:'independent_read_back',taskId:item.id,reference:input.reference,
            version:input.version,expectedDecision:input.expectedDecision,actualDecision:decision.decision,passed}})
      }
      item.progress.feedback={passed,reference:input.reference,version:input.version,
        field:acceptance.field,value:input.fields[acceptance.field]!,expectedDecision:input.expectedDecision}
      runner.log.update(item,passed?'verified':'rejected')
      return {eventId:item.id,status:item.status}
    })
  }
}
