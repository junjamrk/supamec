// Capability adapters normalize their declared measures before they reach a Watch.
export type Measure = string | number | boolean
export interface Watch {
  id: string
  owner: string
  project: string
  entity: string
  subject: string
  goalRef: string
  /** Immutable digest of the host binding that enrolled this Watch from a verified card. */
  cardBinding?: string
  discoveryBinding?: string
  chatBinding?: { scope:string, version:string, item:string }
  predicate: { kind: 'elapsed', anchor: string } | { kind: 'assignee' }
  requires: Record<string, Measure>
}
export interface WatchClaim {
  revisionRef: string
  owner: string
  project: string
  subject: string
  recordedAt: number
  validFrom: number
  validTo: number | null
  value: string | number
}
export interface SourceSnapshot {
  entityLabel?:string
  sourceMessages?:string[]
  ref: string
  owner: string
  project: string
  entity: string
  recordedAt: number
  observedAt: number
  freshUntil: number
  // Receipt time of an actual read from this source, null for a cached or pushed event.
  checkedAt: number | null
  closed: boolean
  measures: Record<string, Measure>
}
export interface WatchInput {
  asOf: number
  // K1 returns only authorized and accepted revisions available for this reader at this instant.
  snooze?: {ref:string,waitUntil:number|null,replyProof?:string} | undefined
  // An owner rule already ignored the item this Watch follows. Recorded effects never lapse when the rule is disabled.
  ignored?: {ref:string,description:string} | undefined
  claims: readonly WatchClaim[]
  observation: SourceSnapshot | null
  openLoop?: { state?: string; direction?: string; dueAt?: number | null; slaDueAt?: number | null; assignee?: string | null } | null
  defaultSlaMs?: number
  policy: { version: string, privateEnabled: boolean, quietUntil?: number, digestOnly?: boolean, requireAgreement?: boolean }
  retryAfterMs: number
}
export type WakeKind = 'change' | 'correction' | 'due' | 'verify'
export interface Trigger { kind: WakeKind, ref: string, at: number }
export type Choice = 'silent' | 'wait' | 'verify' | 'digest' | 'remind_owner'
export interface WatchDecision {
  watchId: string
  owner: string
  project: string
  asOf: number
  reminderCycle?:string
  triggerRef: string
  policyVersion: string
  choice: Choice
  reason: string
  evidenceRefs: string[]
  knowledgeRefs: string[]
  nextCheckAt: number | null
}

function durationText(ms: number) {
  if (!ms) return '0 毫秒'
  for (const [unit,scale] of [['小时',3_600_000],['分钟',60_000],['秒',1000]] as const) {
    if (ms % scale === 0) return (ms / scale) + ' ' + unit
  }
  return ms + ' 毫秒'
}

export function decideWatch(watch: Watch, input: WatchInput, trigger: Trigger): WatchDecision {
  const { asOf, policy, observation } = input
  if (!Number.isSafeInteger(asOf) || !Number.isSafeInteger(trigger.at) || trigger.at > asOf ||
      !Number.isSafeInteger(input.retryAfterMs) || input.retryAfterMs <= 0 || !Number.isSafeInteger(asOf + input.retryAfterMs) ||
      (policy.quietUntil !== undefined && !Number.isSafeInteger(policy.quietUntil))) {
    throw Error('Invalid watch clock or retry interval')
  }
  const evidenceRefs = [watch.goalRef]
  let knowledgeRefs: string[] = []
  function decision(choice: Choice, reason: string, nextCheckAt: number | null = null): WatchDecision {
    return { watchId: watch.id, owner: watch.owner, project: watch.project, asOf, triggerRef: trigger.ref,
      policyVersion: policy.version, choice, reason, nextCheckAt, evidenceRefs, knowledgeRefs }
  }
  function verify(reason: string) { return decision('verify', reason, asOf + input.retryAfterMs) }
  const visible = observation && observation.owner === watch.owner && observation.project === watch.project &&
    observation.entity === watch.entity && Number.isSafeInteger(observation.observedAt) && observation.observedAt <= asOf &&
    Number.isSafeInteger(observation.recordedAt) && observation.recordedAt <= asOf && Number.isSafeInteger(observation.freshUntil)
  if (visible) for (const ref of [observation.ref,...(watch.chatBinding ? observation.sourceMessages ?? [] : [])]) {
    if (!evidenceRefs.includes(ref)) evidenceRefs.push(ref)
  }
  if (visible && observation.closed && observation.freshUntil > asOf) return decision('silent', watch.chatBinding && observation.measures.merged===true?'已核验到同一请求，沿用原事项的提醒。':'来源记录显示关注事项已关闭。')
  if (input.ignored) {
    evidenceRefs.push(input.ignored.ref)
    return decision('silent', '本人规则「' + input.ignored.description + '」已忽略此事项，不再提醒。')
  }
  if (visible && input.snooze) {
    evidenceRefs.push(input.snooze.ref)
    if(input.snooze.replyProof)evidenceRefs.push(input.snooze.replyProof)
    if (input.snooze.waitUntil!==null && input.snooze.waitUntil>asOf)
      return decision('wait','本人已推迟此项提醒，到期或来源变化时重新查证。',input.snooze.waitUntil)
  }
  const claims = input.claims.filter(c => c.owner === watch.owner && c.project === watch.project &&
    c.subject === watch.subject && c.recordedAt <= asOf && c.validFrom <= asOf && (c.validTo === null || asOf < c.validTo))
  const first = claims[0]
  if (input.claims.length > 0) {
    if (!first || claims.some(c => c.value !== first.value)) return decision('silent', '截至判断时点没有足以支持该关注的适用约定。')
    knowledgeRefs = [...new Set(claims.map(c => c.revisionRef))].sort()
  } else if (policy.requireAgreement || (!input.openLoop && input.defaultSlaMs === undefined)) {
    return decision('silent', '截至判断时点没有足以支持该关注的适用约定。')
  }
  if (!visible || observation.freshUntil <= asOf) return verify('需要取得当前事项的新鲜来源记录。')
  if ((trigger.kind === 'due' || trigger.kind === 'verify') &&
      (observation.checkedAt === null || !Number.isSafeInteger(observation.checkedAt) || observation.checkedAt < trigger.at || observation.checkedAt > asOf)) {
    return verify('到期后需要从来源重新查证。')
  }
  let reason: string
  if (watch.predicate.kind === 'elapsed') {
    const start = observation.measures[watch.predicate.anchor]
    if (typeof start !== 'number' || !Number.isSafeInteger(start)) return verify('需要从来源确认起始时刻。')
    const defaultDuration = input.defaultSlaMs ?? (
      input.openLoop?.direction === 'i_owe' || input.openLoop?.state === 'pending_me' ? 86_400_000 : 172_800_000
    )
    const explicitLoopDue = input.openLoop?.slaDueAt ?? input.openLoop?.dueAt ?? null
    const baseDue = first
      ? (() => {
          if (typeof first.value !== 'number' || !Number.isSafeInteger(first.value) || first.value < 0 || !Number.isSafeInteger(start + first.value)) return null
          return start + first.value
        })()
      : (typeof explicitLoopDue === 'number' && Number.isSafeInteger(explicitLoopDue) ? explicitLoopDue : start + defaultDuration)
    if (baseDue === null) return decision('silent', '适用约定没有可计算的时长。')
    const promise = watch.chatBinding && observation.measures.promiseDue
    const due = typeof promise==='number' && Number.isSafeInteger(promise) ? Math.max(baseDue,promise) : baseDue
    if (due>baseDue && asOf<due) return decision('wait',observation.measures.estimated===true ?
      '根据会话估算的交付时间尚未到，到时再查。':'会话中已有更晚的约定时间，到时再查。',due)
    const period = durationText(Math.max(0, due - start))
    if (asOf < due) return decision('wait', watch.project + ' 约定等待 ' + period + '，到期时再查。', due)
    reason = observation.entityLabel ? watch.project+' · '+observation.entityLabel+' 已达到约定的 '+period+'，查证时仍未办结。' :
      watch.project + ' 的等待期已满 ' + period + '。业务来源显示事项仍开放，符合提醒条件。'
  } else {
    if (first && (typeof first.value !== 'string' || !first.value.trim())) return decision('silent', '适用约定没有明确接手人。')
    reason = first
      ? '当前责任约定指定本人接手，来源已确认所需条件。'
      : '当前关注条件已由来源核验，符合提醒条件。'
  }
  for (const [field, required] of Object.entries(watch.requires)) {
    if (!Object.hasOwn(observation.measures, field)) return verify('来源还缺少关注要求的已核验条件。')
    if (observation.measures[field] !== required) return decision('silent', '已核验的来源条件尚未满足。')
  }
  if (watch.predicate.kind === 'assignee') {
    const effectiveAssignee = first ? first.value : (input.openLoop?.assignee ?? observation.measures.assignee)
    if (typeof effectiveAssignee === 'string' && effectiveAssignee.trim() && effectiveAssignee !== watch.owner) {
      return decision('silent', '当前责任分配将这项已核验的交接分配给其他人。')
    }
  }
  if (!policy.privateEnabled) return decision('silent', '本人已关闭私人提醒。')
  if (policy.quietUntil !== undefined && policy.quietUntil > asOf) return decision('wait', '本人处于免打扰时段。', policy.quietUntil)
  return {...decision(policy.digestOnly ? 'digest' : 'remind_owner', reason), ...(input.snooze && {reminderCycle:input.snooze.ref})}
}
