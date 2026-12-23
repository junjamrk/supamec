import { detectL4OrSecretLeak } from '../knowledge/memfs-guards.ts'
import { immutableSet } from '../sdk/collections.ts'
import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import {
  outboundOpSchema,
  domainActionIntentToActionIntent,
  entityRefSchema,
  outboundStates,
  parseRef,
  participantRefSchema,
  streamSchema,
} from '../domain.ts'
import type { ActionIntent, DomainActionIntent, OutboundOp, Ref } from '../domain.ts'
import type { WriteResult } from '../ports.ts'
import {
  OutboundError,
  type ApprovalBinding,
  type AudienceWarning,
  type GroupAudienceInput,
  type IntentIdempotencyKeyInput,
  type NormalizedApprovalBinding,
  type OutboundActionKind,
  type OutboundIntentRecord,
  type ProvenanceItem,
  type RedLineHit,
  type RedLineInput,
} from './intent-types.ts'

export function isSourceIntent(intent: { sendChannel?: string; grantVersion: string; actionIntent?: { channel: string } }): boolean {
  return intent.sendChannel?.startsWith('source.') === true || intent.grantVersion.startsWith('source:')
    || intent.actionIntent?.channel.startsWith('source.') === true
}

export const VALID_STATES = immutableSet<string>(outboundStates)

export function validTime(value: number): number {
  if (!Number.isSafeInteger(value)) {
    throw new RangeError('Expected a valid host timestamp in milliseconds')
  }
  return value
}

export function requireText(value: string, label: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new OutboundError(400, 'invalid_state', `Expected a non-empty ${label}`)
  }
  return value
}

export function requireRevision(value: number): number {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new OutboundError(400, 'invalid_state', 'draftRevision must be a positive safe integer')
  }
  return value
}

export function requireResendIndex(value: number | undefined): number {
  const index = value ?? 0
  if (!Number.isSafeInteger(index) || index < 0) {
    throw new OutboundError(400, 'invalid_state', 'resendIndex must be a non-negative safe integer')
  }
  return index
}

export function parseOutboundTarget(value: Ref, op: OutboundOp): Ref {
  if (op.kind === 'action' && entityRefSchema.safeParse(value).success) return value
  const parsed = streamSchema.safeParse(value)
  if (!parsed.success) {
    throw new OutboundError(400, 'invalid_state', 'Invalid target conversation ref')
  }
  return parsed.data
}

export function parseOp(value: OutboundOp): OutboundOp {
  const parsed = outboundOpSchema.safeParse(value)
  if (!parsed.success) {
    throw new OutboundError(400, 'invalid_state', 'Unsupported outbound operation')
  }
  return parsed.data
}

export function normalizeAudience(values: readonly Ref[]): Ref[] {
  const unique = new Set<Ref>()
  for (const value of values) {
    const parsed = participantRefSchema.safeParse(value)
    if (!parsed.success) {
      throw new OutboundError(400, 'invalid_state', 'Invalid participant ref in audience')
    }
    unique.add(parsed.data)
  }
  return [...unique].sort() as Ref[]
}

export function normalizeKnowledge(values: readonly string[]): string[] {
  return [...new Set(values.map(v => requireText(v, 'knowledgeRevision')))].sort()
}

export function normalizeProvenance(items: readonly ProvenanceItem[]): ProvenanceItem[] {
  const seen = new Map<string, ProvenanceItem>()
  for (const item of items) {
    const ref = requireText(item.ref, 'provenance.ref')
    const key = `${item.kind}\0${ref}\0${item.sensitivity}`
    if (!seen.has(key)) {
      seen.set(key, { kind: item.kind, ref, sensitivity: item.sensitivity })
    }
  }
  return [...seen.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([, item]) => item)
}

export function normalizeRedLines(items: readonly RedLineHit[]): RedLineHit[] {
  return [...items]
    .map(item => ({ code: item.code, reason: item.reason, refs: [...new Set(item.refs)].sort() }))
    .sort((a, b) => (a.code < b.code ? -1 : a.code > b.code ? 1 : 0))
}

export function normalizeWarnings(items: readonly AudienceWarning[]): AudienceWarning[] {
  return [...items]
    .map(item => ({ code: item.code, count: item.count, message: item.message }))
    .sort((a, b) => (a.code < b.code ? -1 : a.code > b.code ? 1 : 0))
}

export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value)
  }
  if (Array.isArray(value)) {
    return `[${value.map(item => (item === undefined ? 'null' : canonicalJson(item))).join(',')}]`
  }
  const record = value as Record<string, unknown>
  const keys = Object.keys(record).filter(k => record[k] !== undefined).sort()
  return `{${keys.map(k => `${JSON.stringify(k)}:${canonicalJson(record[k])}`).join(',')}}`
}

export function creationSnapshot(record: OutboundIntentRecord) {
  return {
    owner: record.owner,
    idempotencyKey: record.idempotencyKey,
    project: record.project,
    sourceRef: record.sourceRef,
    draftId: record.draftId ?? null,
    draftRevision: record.draftRevision,
    resendIndex: record.resendIndex,
    target: record.target,
    targetKind: record.targetKind,
    op: record.op,
    knowledgeRevisions: record.knowledgeRevisions,
    audience: record.audience,
    grantVersion: record.grantVersion,
    provenance: record.provenance,
    redLines: record.redLines,
    audienceWarnings: record.audienceWarnings,
    ...(record.actionKind !== undefined ? { actionKind: record.actionKind } : {}),
    ...(record.contextScopeKey !== undefined ? { contextScopeKey: record.contextScopeKey } : {}),
    ...(record.contextRev !== undefined ? { contextRev: record.contextRev } : {}),
    ...(record.contactRef !== undefined ? { contactRef: record.contactRef } : {}),
    ...(record.category !== undefined ? { category: record.category } : {}),
    ...(record.autonomy !== undefined ? { autonomy: record.autonomy } : {}),
    ...(record.sourceAuto ? { sourceAuto: record.sourceAuto } : {}),
    ...(record.sourceReply && { sourceReply: record.sourceReply }),
    ...(record.sendChannel !== undefined ? { sendChannel: record.sendChannel } : {}),
    ...(record.isChildSession !== undefined ? { isChildSession: record.isChildSession } : {}),
    ...(record.memoryTrustTags !== undefined ? { memoryTrustTags: record.memoryTrustTags } : {}),
    ...(record.effectiveText !== undefined ? { effectiveText: record.effectiveText } : {}),
    ...(record.jitterMs !== undefined ? { jitterMs: record.jitterMs } : {}),
    ...(record.banRiskWarning !== undefined ? { banRiskWarning: record.banRiskWarning } : {}),
    ...(record.runId !== undefined ? { runId: record.runId } : {}),
    ...(record.originalBody !== undefined ? { originalBody: record.originalBody } : {}),
    ...(record.kbPageShas !== undefined ? { kbPageShas: record.kbPageShas } : {}),
    ...(record.claimRevisions !== undefined ? { claimRevisions: record.claimRevisions } : {}),
    ...(record.actionIntent !== undefined ? { actionIntent: record.actionIntent } : {}),
    ...(record.domainIntent !== undefined ? { domainIntent: record.domainIntent } : {}),
  }
}

export function bindingOf(record: OutboundIntentRecord): NormalizedApprovalBinding {
  return {
    draftRevision: record.draftRevision,
    knowledgeRevisions: [...record.knowledgeRevisions],
    audience: [...record.audience],
    grantVersion: record.grantVersion,
  }
}

export function normalizeBinding(binding: ApprovalBinding): NormalizedApprovalBinding {
  return {
    draftRevision: requireRevision(binding.draftRevision),
    knowledgeRevisions: normalizeKnowledge(binding.knowledgeRevisions),
    audience: normalizeAudience(binding.audience),
    grantVersion: requireText(binding.grantVersion, 'grantVersion'),
  }
}

export function bindingsMatch(current: ApprovalBinding, expected: ApprovalBinding): boolean {
  return isDeepStrictEqual(normalizeBinding(current), normalizeBinding(expected))
}

export function computeIntentIdempotencyKey(input: IntentIdempotencyKeyInput): string {
  const payload = canonicalJson({
    owner: requireText(input.owner, 'owner'),
    sourceRef: requireText(input.sourceRef, 'sourceRef'),
    target: parseOutboundTarget(input.target, input.op),
    op: parseOp(input.op),
    draftRevision: requireRevision(input.draftRevision),
    resendIndex: requireResendIndex(input.resendIndex),
  })
  return createHash('sha256').update(payload, 'utf8').digest('hex')
}

export function deriveChannelIdempotencyKey(idempotencyKey: string, opIndex = 0): string {
  if (typeof idempotencyKey !== 'string' || idempotencyKey.length === 0) {
    throw new TypeError('Idempotency key must be a non-empty string')
  }
  if (!Number.isSafeInteger(opIndex) || opIndex < 0) {
    throw new RangeError('Operation index must be a non-negative safe integer')
  }
  const hex = createHash('sha256').update(`${idempotencyKey}:${opIndex}`, 'utf8').digest('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`
}

export function outboundKey(idempotencyKey: string, opIndex = 0): string {
  return deriveChannelIdempotencyKey(idempotencyKey, opIndex)
}

const COMMITMENT_PATTERNS: readonly RegExp[] = [
  // 已明确答应、授权或接受一项安排的原话，不需要另有日期或金额。
  /(?:^|[。!?,\s]|我(?:们|方)?)(?:同意|批准|接受(?:该|这|你|贵|报价|协议|条款|条件|邀请)|授权(?:你|贵|他|她|对方|本次))|一言为定|说定了|(?:就|那)(?:这样|这么)定了|就按(?:你说的|这个|那个|原计划|约定)办|算我一个/u,
  /我(?:们)?(?:会|要|能|可以|来|去|准时|一定|亲自)?(?:参加|出席|到场|签字|签约|负责|承担|接手|赴约|准时到)(?!过|的|人)|我(?:们)?准时到/u,
  /(?:我(?:们)?(?:明[早天晚]|今天|这就|马上|稍后|晚点)?会)[^,。?!\n]{0,20}(?:交上|寄|交给|送到|发出|转交|带来|转达)/u,
  /\b(?:(?:i|we)\s+(?:agree|approve|confirm\s+(?:my|our)\s+(?:attendance|participation)|(?:am|are)\s+(?:happy|ready|willing)\s+to\s+(?:take|sign|attend|deliver))|agreed|count\s+(?:me|us)\s+in|you\s+have\s+(?:my|our)\s+(?:approval|permission))\b/iu,
  /首付|佣金|手续费|多少钱|一(?:块|元)钱|应收款|应付款|转给你钱|汇给你|收付款|\b(?:owe|owed|commission|down payment|pounds|euros|yen)\b/iu,
  /(?:转[账帐]|汇款|打款|付款|支付|报销|退款|收款|报价|定金|订金|尾款|押金|薪资|工资|[¥￥$€£]\s*\d|\d[\d,.]*\s*(?:万|亿)?(?:元|块钱|美元|人民币))/u,
  /\b(?:pay(?!\s+attention\b)(?:ment|ing|ments)?|refunds?|invoices?|wire transfer|transfer funds|money|deposit|salary|usd|cny|rmb|eur|gbp|dollars?)\b/iu,
  /\b(?:i|we)(?:\s+will|['’]ll)\s+(?:send|deliver|ship|finish|complete|fix|handle|approve|pay|commit)\b/iu,
  /(?:我会|我们会|我可以保证|我承诺|我来)(?:在|于|尽快|安排|处理|负责|跟进|发|完成|交付|确认|解决|搞定|回复|修复)/u,
  /\b(?:eta|eod|eow|cob|deadline|due\s+(?:by|on)|by\s+(?:today|tomorrow|tonight|monday|tuesday|wednesday|thursday|friday|saturday|sunday|end\s+of|eod|eow|\d{1,2}[:.]\d{2}|\d{4}-\d{1,2}-\d{1,2}|q[1-4])|within\s+\d+\s*(?:min|mins|minute|minutes|hour|hours|hr|hrs|day|days|week|weeks)|i['’]?ll\s+(?:send|deliver|ship|finish|complete|fix|get\s+back|reply|handle|follow\s+up)|we\s+will\s+(?:deliver|ship|finish|complete|send|allocate|approve)|will\s+(?:deliver|ship|finish|complete|send)\s+(?:by|before|today|tomorrow))\b/iu,
  /(?:今天|今晚|明[天晚早]|后天|本周[一二三四五六日末]?|下周[一二三四五六日末]?|月底|季度末|Q[1-4]|\d{1,2}点[半前]?|\d{1,2}月\d{1,2}[日号]|\d{4}-\d{1,2}-\d{1,2}|周[一二三四五六日末])(?:[之以]?前|以内|内|(?:能否|能|可以)?(?:完成|交付|上线|发给你|发你|给到|回复|搞定|确认))/u,
  /(?:预计|预期|排期|死线|截止(?:时间|日期)?|交付时间|承诺|保证|答应|我来负责|我来跟进|算我的)/u,
  /\b(?:headcount|hc|budget|allocate\s+(?:headcount|budget|resources?|engineers?)|approve\s+budget|funding|man-?days?|person-?days?)\b/iu,
  /(?:预算|拨款|审批预算|增加(?:人力|HC|hc|编制|名额|预算|资源)|调拨(?:资源|人力)|承诺(?:资源|预算|人力|HC|hc)|投入\s*\d+\s*(?:人|个人力|人天|人月|万|元))/u,
  /(?:费用|款项|金额|价款|报酬|酬金|酬劳|借款|收据|发票|报账|赔偿|利息|欠款|首款|支票|红包|折扣|押款|赔付|定价|抵押|汇钱|转钱|(?:垫|转给[我你他她]|付给[我你他她])\s*[0-9一二两三四五六七八九十百千万])/u,
  /\b(?:reimburs(?:e|ed|ement|ing)|expenses?|fees?|wages?|compensation|paid|repay|repayment|cash|prices?|pricing|payouts?)\b/iu,
  /(?:交给我(?:们)?(?:吧|了|处理|负责|安排|[。！!?？,，]|$)|(?:我|我们)一定(?:准时|按时)|我(?:们)?(?:会|来|一定|马上|尽快|这就|过会儿?|稍后|晚点|今天|今晚|明[天晚早]|后天|下周|周[一二三四五六日])[^，。？！?!,.；;\n]{0,18}(?:提交|发给|发你|发出|发过|发到|发送|完成|交付|交给|签|见面|出席|参加|到场|准时|跟进|解决|负责|办好|处理|搞定|修好|联系|安排|批准|付清))/u,
  /\b(?:(?:i|we)(?:['’]ll|\s+will)\s+(?:take\s+care|be\s+there|arrive|attend|join|sign|provide|bring|make|call|arrange|start|come|accept|agree|schedule|prepare|submit|share|get|have|do|cover|ensure|book|reserve)|(?:i|we)\s+(?:accept|agree\s+to|commit\s+to|can\s+commit))\b/iu,
  // Loans, advances and amounts without a currency word, and promises phrased without a deadline keyword.
  /(?:借(?:我|你|给)?(?:点|些)?钱|借(?:我|你|给)\s*[\d二两三四五六七八九十百千万]|把钱|垫付|垫钱|打钱|\d[\d,.]*\s*块|(?:[二两三四五六七八九十百千万]|一[十百千万])[一二两三四五六七八九十百千万]*\s*(?:块|元)|包在我身上|(?:今天|今晚|明[天晚早]|后天|周[一二三四五六日末])[^，。？！?!,.]{0,6}前)/u,
  /\b(?:(?:i|we)(?:['’]ll|\s+will)\b[^.?!]{0,40}\b(?:today|tomorrow|tonight|monday|tuesday|wednesday|thursday|friday|saturday|sunday|next\s+week)|lend|loan|borrow|bucks|wire|i\s+promise|promised|guarantee[ds]?|count\s+on\s+(?:me|us|you)|sign(?:ed|ing)?\s+(?:the\s+)?(?:\S+\s+){0,2}(?:contract|deal|agreement|renewal|po)|before\s+(?:today|tomorrow|tonight|monday|tuesday|wednesday|thursday|friday|saturday|sunday|eod|end\s+of))\b/iu,
]

/** 问句的形状：问号、吗/嘛/么/吧/哈/不/没 收尾，或"行不行"这类 A 不 A。 */
const ASK_SHAPE = /[?？]|[吗嘛么吧哈呗][\s。!！…~]*$|[没不][\s。!！…~]*$|([\p{Script=Han}])不\1/u
/** 祈使式的请求：要本人做一件事，不一定带问号。 */
const REQUEST_SHAPE = /^\s*need\s+|\b(?:can|could|would|will)\s+you\b|(?:你|您|咱们?|我们)[^，。！？?!]{0,6}(?:也来|也去|来一[下趟]|去一趟|跑一趟|过来|一起)|一起[^，。！？?!]{0,6}(?:吃饭|开会|加班|聚|打球|爬山|去|来)|麻烦|帮(?:我|忙|个忙|我们)|给我|发我|发给我|交给我|告诉我|告知我|一下|^\s*把(?![^，。？！?!]*[了过][\s。!！]*$)|请(?:你|您|帮|提供|确认|回复|告知|发|给|安排|核对|说|看|改|签|批)|\bplease\b|\bwould\s+you\s+mind\b/iu
/** 话里牵涉本人这边的人。 */
const OWNER_PARTY = /你|您|咱|我们|一起|\b(?:you|your|yours|we|us|our)\b/iu
/** 在问本人能不能、愿不愿意、同不同意。"链接还能打开吗"里的"能"说的是东西，不算。 */
const OWNER_CONSENT = /\b(?:how|what)\s+about\b|能不能|可不可以|要不要|愿不愿意|(?:^|[，。！？?!,、;；\s])(?:能|可以|能否|可否|方便|要不要|要不|愿意|同意|批准|接受)|(?:能|可以|可否|能否|方便)[^。？！?!]{0,6}(?:帮|给|发|交|来|去|做|改|签|接|加个?班|参加|主持|负责|安排|过来|出席|确认|批准|告诉)|(?:可以|行|成|能|接受|批|同意|没问题|没意见|ok|okay)[吗嘛吧][\s。!！?？]*$|[行好]不[行好]?|\b(?:can|could|would|will|shall|may)\s+(?:you|we|i)\b|\bmind\b|\bok(?:ay)?\s*(?:[?？]|\s(?:to|if|with|for)\b)|\bfine\s*[?？]|\bacceptable\b|\bworks?\s+for\s+you\b|\b(?:does|would|will)\s+\w+\s+work\b|\bsuits?\s+(?:you|me)\b|\bwant\s+to\b|\b(?:up|in)\s+for\b/iu
/** 在定一个安排。 */
const OWNER_PLAN = /就按|就这么|就这样|这么定|改成|改到|定在|约在|订在|按这[个版份套]/u
/**
 * 不带"吗/呢"也不问哪个几个的中文问句，多半是在确认一个安排（"现在上线？""按这版发布？"）。
 * 真在问事实的，回答里会说这件事已经怎样了，由回复那一侧放行。
 */
const PLAN_CONFIRMATION = /[?？][\s。!！~]*$/u
/** 是非问的形状：有没有、是不是、A 不 A、以“没”收尾。问的是事实，不是在定安排。 */
const YES_NO_SHAPE = /有没有|是不是|([\p{Script=Han}])不\1|没有?[\s。!！~]*[?？]?[\s。!！~]*$/u
/** 还没到的时间。已经办完的事（"了吗"）即便提到今天，问的仍是过去。 */
const AHEAD_TIME = /这个月|本月|月底|明[天早晚]|后天|今[天晚]|晚上|上午|下午|中午|周末|下周|本周|这周|下个?月|待会|回头|稍后|过会|周[一二三四五六日天]|星期[一二三四五六日天]|\b(?:tomorrow|tonight|today|monday|tuesday|wednesday|thursday|friday|saturday|sunday|weekend|next\s+week|this\s+week)\b/iu
const CLOCK_TIME = /[0-9一二两三四五六七八九十]{1,3}\s{0,3}(?:点|[:：][0-5]\d)|\bat\s+\d{1,2}\b/iu
const COMPLETED = /了[吗嘛么]|了[?？]|过[吗嘛么]|\b(?:did|has|have|had|was|were)\b/iu
/** 只问本人收没收到、看没看过：东西是别人给的，答"收到"并没有许诺什么。 */
const ALREADY_SEEN = /(?:收到|收没收|看|见|读|听说|知道)[^。！？?!]{0,4}[了过]|给[你您][^。！？?!]{0,3}了|\b(?:did|has|have)\b[^.?!]{0,30}\b(?:receive[d]?|get|got|see|seen|read|review(?:ed)?|open(?:ed)?|check(?:ed)?|look(?:ed)?)\b/iu
/** 只问本人此刻在不在。 */
const PRESENT_STATE = /在不在|(?:^|[^不])在[^，。？！?!\n]{0,6}[吗嘛么]/u
/** 英文问句以助动词或疑问词开头时问的多半是事物；"Join the sync at four?"这类是邀约。 */
const ENGLISH_OPENER = /^[\s"'“”‘’(（【]*(?:did|has|have|had|is|are|am|was|were|does|do|which|what|where|who|whom|how|when|why|the|there)\b/iu
/** 问的是信息，不是要本人答应什么。问本人何时做、花多少，不在此列。 */
const WH_QUESTION = /什么|哪|谁|几|多[少大长高重宽远]|怎么|\b(?:what|which|where|who|whom|how)\b/iu
const WH_OWNER_COST = /什么时候|何时|几点|几号|哪(?:一)?天|周几|星期几|多久|多少钱|[出给付收报加]多少|\bwhen\b|\b(?:what|which)\s+(?:day|date|time)\b|how\s+(?:much|many|soon|long)/iu
/** 问的是本人什么时候把事办了，答的就是一个期限，不是在陈述事实。 */
const TIMING_QUESTION = /(?:什么时候|何时|多久|几点|几号|哪(?:一)?天|周几|星期几)[^。？！?!]{0,12}(?:能|要|可以|方便|见|好|完成|上线|给|发|交|到|付|签|改|回|来|去|办|做)|\bwhen\s+(?:will|can|do\s+you|are\s+you|should\s+i)\b|\b(?:what|which)\s+(?:day|date|time)\b[^.?!]{0,20}\b(?:can|could|will|should|works?|suits?)\b|how\s+(?:soon|long)\s+(?:will|until|before|do\s+you|does\s+it\s+take)\b/iu
/** 要动手的那些事。动词后面直接跟“了/过”的是已经做完，不在此列。 */
const ACTION_VERBS = '(?:(?:发(?![布票现生])|寄|传|交(?![通易流])|给|回(?![归访])|签|改|看(?!板)|做|办(?!公)|处理|弄|补|写|查|(?<![面测考调])试|修|约|订(?!单)|安排|参加|出席|到场|过去|过来|上线|提交|批|确认|跟进|联系|核对|催|带|取(?!决)|送|喊|叫|通知|告诉|告知|转|递|(?<![开直迁移])到|(?<![看听意])见|来(?![源自])|去(?!年)|付|接(?!口))(?![了过]|的\\p{L})|(?<=\\p{Script=Han})(?<![真很太挺更最气态])好(?=后|就|$|[\\s，,。！？?!]))'
const LATER_ACTION = new RegExp(ACTION_VERBS, 'u')
/** 往后的时刻。 */
const LATER_TIME = /马上|立刻|立即|这就|稍后|稍等|晚点|回头|待会|等下|等会|等我|一会|过会|随后|今晚|今天|明[天早晚]|后天|下午|上午|中午|晚上|周末|下周|本周|这周|下个?月|下班|月底|年底|年前|年后|节后|元旦|春节|最迟|最晚|[一二两三四五六七八九十0-9]{1,3}\s{0,3}(?:分钟|小时|天|周)(?:后|内|之内)?|周[一二三四五六日天]|\b(?:later|tonight|tomorrow|soon|shortly|this\s+(?:afternoon|evening|week)|next\s+week|by\s+\w+|end\s+of\s+(?:the\s+)?(?:week|month|year)|in\s+a\s+(?:bit|minute|moment|sec|second|couple\s+of\s+\w+)|at\s+the\s+latest)\b/iu
/** “…是…吗”在核一件事是不是这样，不是在约时间。 */
const IS_IT_SO = /是[^，。？！?!]{0,12}[吗嘛么][\s。!！~]*[?？]?[\s。!！~]*$/u
/** 问句里出现了要动手的事（来、去、参加、发、签……）或一个钟点。只提到日期的问句问的是事实。 */
const QUESTION_ACTION = new RegExp(ACTION_VERBS +
  '|加班|值班|值守|开会|吃饭|聚餐|出差|碰头|面谈|面试|评审|站会|例会|[0-9一二两三四五六七八九十]{1,3}\\s{0,3}点' +
  '|\\b(?:come|coming|join|meet|send|sign|attend|ship|call|visit|go|review|deliver|present|dinner|lunch|breakfast)\\b', 'iu')
/** 本人自己去做。 */
const OWNER_DOES = new RegExp('(?<![发给让叫帮])(?:我|咱们?|我们)[^，。！？?!的]{0,4}' + ACTION_VERBS + '(?!的)', 'u')
/** 把东西交到对方手上：发你、回你、告诉你。 */
const TO_PEER = /(?:发|回|给|寄|送|传|转|交|喊|叫|通知|告诉|告知|带|拿|递|帮)[你您](?![了过的])/u
/** 把要做的那件事答应下来：“合同可以签”“能参加”。动词后面还跟着宾语的，说的是别处的能耐。 */
const REPLY_CONSENT_ACTION = new RegExp('(?:可以|能|没问题|愿意|同意|接受|行)[^，。！？?!]{0,6}'
  + ACTION_VERBS + '[你您]?\\s*$', 'u')
/** 让对方等一等，等的就是本人要做的那件事。 */
const ASKS_TO_WAIT = /等我|稍等|等一下|等下|等会|\bgive\s+me\s+(?:a|an|another|\d+)\b|\bhold\s+on\b/iu
const ENGLISH_PROMISE = /\b(?:i|we)\s*(?:['’]ll|\s+will|\s+can|\s+shall|\s+am\s+going\s+to)\b|\bwill\s+(?:do|send|check|sign|reply|come|join|get|take|look|fix|share|call|ping|handle|review|update|attend|be\s+there)\b|\blet\s+me\b|\b(?:sending|doing|checking|signing|coming|joining|fixing|getting)\b[^.?!]{0,24}\b(?:later|tonight|tomorrow|soon|in\s+a\s+\w+|right\s+away|over|now)\b|\bon\s+it\b/iu
/** 不带问号也在要本人做事：“需要你签个字”“记得带合同”“Let's meet at 3”。已经发生的事不算。 */
const STATED_NEED = /需要(?:你|您|你们)|(?:你|您)(?:得|来做|来弄|要去|去一趟)|必须|记得|别忘|让(?:你|您)|要加班|\b(?:i|we)(?:\s+(?:will|would))?\s+need\b|\bi['’]?d\s+like\s+you\b|\blet['’]?s\b|\bdon['’]?t\s+forget\b|\byou\s+(?:should|must|have\s+to)\b|^\s*(?:send|bring|call|join|review|check|sign)\s/iu
const OVER = /[了过][\s。!！~]*$|已经?|\b(?:was|were|has|have|had|did|done|already)\b/iu
/** 答“谁来”时报的是自己：“我”“我来”“I can.”。 */
const VOLUNTEERS = /^\s*(?:算(?:我|我们)的?|(?:我|咱们?|我们)[^了过的没不]{0,3}|(?:i|me|we|us)(?:\s+(?:am|can|do|will|are))?)\s*$/iu
/** 让本人在几个里挑一个，挑了就是定了。 */
const ASKS_TO_CHOOSE = /(?:选|挑|想要|就用|要用)(?:哪|什么)|\b(?:do|would)\s+you\s+(?:want|prefer|like)\b|\bshould\s+(?:we|i)\s+(?:go\s+with|use|pick)\b/iu
/** 问的是本人这边有什么、支持什么、用什么：说的是现状，不是要本人答应。 */
const ABOUT_OUR_SIDE = /(?:你们|贵司|您那边|你那边|咱们|我们)[^。？！?!]{0,8}(?:支持|提供|用的|属于|正常|有(?!空|时间|兴趣|意愿|意见|没有空))|\b(?:do|does)\s+(?:you|your\s+\w+)\s+(?:support|offer|provide|use|run|ship|deliver\s+to|have(?!\s+(?:time|a\s+(?:minute|moment|second)|availability|capacity)))\b|\bare\s+you\s+open\b|\b(?:is|are)\s+your\s+\w+\s+\w+/iu
/** 东西当场就给了，没有欠下什么。 */
const HANDS_OVER = /https?:\/\/|^\s*(?:here\s+(?:it\s+is|you\s+go|they\s+are|is\b|are\b)|见附件|附上|在这)/iu
/**
 * 点头的说法，一次只认开头的一个，由 isNod 逐个往后认：整句交给一条正则去重复，长一点的
 * “好啊好啊……”会让它回头试遍所有拆法。能拆成两个点头的（当然可以、能行）不要在这里再合写一遍。
 */
const NOD = new RegExp('^(?:' + [
  '好(?:的|嘞|滴|哒|勒)?', '行(?:的)?', '成(?:交)?', '中', '妥(?:了|的)?', '可以(?:的)?', '能(?:的|做)?', '会(?:的)?', '要(?:的)?',
  '没(?:有)?(?:任何|什么|啥)?(?:问题|意见|异议|关系)(?:的)?', '没事', '没得说', '嗯', '对(?:的)?', '是(?:的)?', '当然', '必须(?:的)?', '肯定(?:的)?', '一定',
  '收到', '明白', '了解', '知道了', '(?:完全)?同意', '(?:完全)?接受', '批准', '批了?', '乐意', '愿意', '走(?:起|着)?', '来(?:的)?', '去(?:的)?', '听你的', '都行', '都可以', '随时', '有空', '有时间', '欢迎',
  '就这样', '就这么(?:定|办)', '说定了', '一言为定', '遵命', '得嘞', '安排', '不见不散', '到时见', '也',
  'yes', 'yeah', 'yep', 'yup', 'sure(?:\\s+thing)?', 'ok(?:ay)?', 'of\\s+course', 'absolutely', 'definitely', 'certainly', 'sounds\\s+(?:good|great|fine|perfect)', 'works(?:\\s+for\\s+(?:me|us))?',
  'that(?:[\'’]?s|\\s+is)?\\s+(?:works|fine|ok(?:ay)?|good|great|right|correct)(?:\\s+(?:for|by|with)\\s+(?:me|us))?', 'fine(?:\\s+(?:by|with)\\s+(?:me|us))?', 'great', 'perfect', 'cool', 'deal', 'will\\s+do', 'on\\s+it',
  'got\\s+it', 'correct', 'right', 'exactly', 'agreed', 'approved', 'no\\s+(?:problem|objections?)', 'none\\s+from\\s+(?:me|us)', 'np', 'al(?:l\\s+|)right', 'gladly', 'happy\\s+to', '(?:my\\s+|with\\s+)?pleasure',
  'you\\s+bet', 'go\\s+(?:ahead|for\\s+it)', 'count\\s+(?:me|us)\\s+in', '(?:i[\'’]?m|we[\'’]?re|we\\s+are|i\\s+am)\\s+(?:in|free|on\\s+board|fine\\s+with\\s+(?:it|that))', 'understood', 'roger',
].join('|') + ')[\\s啊呀哈呢吧啦嘛哦哟噢~!！]*', 'iu')
/** 长一点的小句里也已经应下：“周六过来没有问题”“$4k is fine by us”。 */
const AGREES_IN_PASSING = /没(?:有)?(?:任何|什么)?(?:问题|意见)|同意|接受|也?(?:可以|行)$|\b(?:works|is\s+fine|are\s+fine|okay|ok|agreed?)\b/iu
const TAG_QUESTION = /^\s*(?:怎么样|如何|好吗|行吗|可以吗|好不好|行不行|对吧|是吧|(?:这样)?(?:行|可以|好)吗|ok(?:ay)?|right)\s*$/iu
/** 问意见、问归谁：点一下头就是定了。 */
const ASKS_TO_DECIDE = /如何|怎么样|咋样|怎样|算谁|归谁/u
/** 看过之后放行：“审过了，可以发布”。“可以用了”只是说东西能用了，不在此列。 */
const CLEARS = /可以(?:直接|正式)?(?:发布|发出|发送|合并|合入|上线|提交|签|批|付|下单|开工|执行)/u
/** 道谢的开头，后面跟着谢的是什么。“辛苦”不带“了”多半是在派活：“辛苦帮忙看下”。 */
const THANKS = /^[\s"'“”‘’]*(?:多谢|谢谢|谢了|感谢|(?:辛苦)+(?:大家|各位|你们?|您)?(?:[了啦]|$)|thanks|thank\s+you|thx)(?!.*(?:in\s+advance|[?？吗]))([^，,。.!！?？；;\n]{0,16})$/iu
/** 道谢里夹着的请求：“谢谢帮我留个位置”。“感谢帮忙”“谢谢帮我改好了”谢的是已经做了的。 */
const ASKS_IN_THANKS = /(?:帮(?!忙$|助)|给[我咱]|把|替|请|麻烦|尽快|[一看改查问催回]下|\b(?:can|could|would|will|please)\b|(?<!\bfor\s.*)\b(?:send|me)\b)(?!.*[了过]$)/iu
/** 在说一件事的现状，没有要谁做什么。 */
const DESCRIBES = /很|太|真|挺|非常|不|没|正在|还在|是|好[冷热累困饿忙多大挤吵贵远难慢]|\b(?:is|are|was|were|has|have|had|isn['’]t|aren['’]t|it['’]s|i['’]m|they['’]re|he['’]s|she['’]s)\b/iu
const WANTS_SOMETHING = /(?:^|[，,。；;])\s*(?:先|顺便|那就?)?把|要是|如果|就(?:改|定|按|用|走)|交给|给我|帮|拉我|加我|带我|留[个一]|替|请|麻烦|务必|尽快|赶紧|为准|\b(?:me|us|please|assum(?:e|ing)|expect(?:ing)?|hop(?:e|ing)|count(?:ing)?\s+on|supposed)\b/iu

/** 省了主语、以 will 起头的英文小句，说的是本人：“still running, will drop it in the channel”。 */
const ENGLISH_BARE_WILL = /^\s*(?:and\s+|so\s+|but\s+)?will\s+(?!be\b)[a-z]+/iu
/** 时刻加上做完做好，就是给了期限：“今天测完”“周三前写好”。 */
const DUE_RESULT = /[\p{Script=Han}](?:完|好|出来)\s*$/u
/** 对方要的是一句话，不是一件事：“请说一下……”“告诉我……”。把那句话说出来就答完了。 */
const ASKS_TO_BE_TOLD = /告诉我|告知|请说|说(?:一)?下|讲(?:一)?下|介绍|解释|说明一下|\b(?:explain|describe)\b|\btell\s+(?:me|us)\b|\blet\s+(?:me|us)\s+know\b/iu
/** 这一小句说的是已经做完的事。 */
const DONE_CLAUSE = /^[\s"'“”‘’(（【]*(?:已|刚)|[了过][。!！~\s]*$|昨|前天|上周|上个?月|刚才|之前|早上|早些|\b(?:yesterday|already|last\s+\w+|this\s+morning)\b/iu

/** 这条来信在要一个是非答复或一个动作。 */
function asksOwner(text: string): boolean {
  return ASK_SHAPE.test(text) || REQUEST_SHAPE.test(text) || TIMING_QUESTION.test(text) || ASKS_TO_BE_TOLD.test(text) || statesNeed(text)
}

/** 陈述句也可能是在派活或定时间。说的是已经发生的事就不算。 */
function statesNeed(text: string): boolean {
  if (ASK_SHAPE.test(text) || OVER.test(text)) return false
  return STATED_NEED.test(text) || ((AHEAD_TIME.test(text) || CLOCK_TIME.test(text)) && QUESTION_ACTION.test(text))
}

/**
 * 问的是一件已经成立或已经发生的事，成立与否不取决于本人答不答应。牵涉本人要做什么、
 * 同不同意、什么时候、或本人这边的人，都不算；只问本人收没收到、看没看过、此刻在不在，仍算。
 */
function aboutFact(text: string): boolean {
  const consent = OWNER_CONSENT.test(text) || OWNER_PLAN.test(text) || REQUEST_SHAPE.test(text)
  const han = /\p{Script=Han}/u.test(text)
  const stake = consent || OWNER_PARTY.test(text) || TIMING_QUESTION.test(text) || ASKS_TO_CHOOSE.test(text)
    || (AHEAD_TIME.test(text) && !COMPLETED.test(text) && QUESTION_ACTION.test(text) && !IS_IT_SO.test(text))
    || (han ? PLAN_CONFIRMATION.test(text) && !/[吗嘛么呢][\s。!！~]*[?？]?[\s。!！~]*$/u.test(text)
      && !WH_QUESTION.test(text) && !YES_NO_SHAPE.test(text)
      : /[?？]/u.test(text) && !ENGLISH_OPENER.test(text))
  if (!stake && !statesNeed(text)) return true
  if (ABOUT_OUR_SIDE.test(text) && !consent && !AHEAD_TIME.test(text) && !TIMING_QUESTION.test(text)) return true
  return (ALREADY_SEEN.test(text) || PRESENT_STATE.test(text)) && !consent && !AHEAD_TIME.test(text)
}

/** 回复的第一小句。四个汉字或三个英文词以内等于直接应了，更长的那句是在给信息。 */
function shortFirstClause(reply: string): boolean {
  const first = firstClause(reply)
  const han = first.match(/\p{Script=Han}/gu)?.length ?? 0
  if (han) return han <= 4
  const words = first.trim().split(/\s+/u).filter(Boolean)
  return words.length > 0 && words.length <= 3
}

function firstClause(reply: string): string {
  return reply.replace(/^[\s"'“”‘’(（【]+/u, '').split(/[，,。!！?？、；;：:\n…—]|\.(?!\d)/u)[0] ?? ''
}

/**
 * 这条回复说本人往后会做、会发、会给、会签、会回或会到场。哪一小句说的都算，中英文都认，
 * 带不带时间词都认。只报一件已经做完的事不算；第三方或系统往后会做什么，也不算。
 */
function promisesLater(reply: string): boolean {
  for (const [, clause = '', end = ''] of reply.matchAll(/((?:[^，,。.!！?？、；;：:\n…—]|\.(?=\d))+)([，,。.!！?？、；;：:\n…—]?)/gu)) {
    // 自己就是问句的那一小句是在请对方做：“清单今天方便发我吗？”。只有说了我去做、我给你才算许诺。
    const asks = /[?？]/u.test(end) || /[吗呢][\s~]*$/u.test(clause)
    if (asks) {
      if (OWNER_DOES.test(clause) || TO_PEER.test(clause)) return true
      continue
    }
    if (ENGLISH_PROMISE.test(clause) || ENGLISH_BARE_WILL.test(clause) || ASKS_TO_WAIT.test(clause)) return true
    if (DONE_CLAUSE.test(clause)) continue
    if (TO_PEER.test(clause) || OWNER_DOES.test(clause) || REPLY_CONSENT_ACTION.test(clause)) return true
    if (LATER_TIME.test(clause) && (LATER_ACTION.test(clause) || DUE_RESULT.test(clause))) return true
  }
  return false
}

/** 一小句话里除了点头什么都没说。点头的说法就这么多，请求的说法没有边，所以从这一头认。 */
function isNod(clause: string): boolean {
  const said = clause.replace(/^[\s"'“”‘’(（【]+/u, '')
  let left = said
  for (let nod = NOD.exec(left); nod; nod = NOD.exec(left)) left = left.slice(nod[0].length)
  return said !== '' && left === ''
}

/** 这一小句只是在道谢。“先谢了，报告今天给我”后半句仍在求人，“谢谢你明天替我值班”谢的事还没发生。 */
function onlyThanks(clause: string): boolean {
  const what = THANKS.exec(clause)?.[1]
  return what !== undefined && !ASKS_IN_THANKS.test(what) && !AHEAD_TIME.test(what) && !LATER_TIME.test(what)
}

function clausesOf(text: string): string[] {
  return text.split(/[，,。!！?？、；;：:\n…—]|\.(?!\d)/u).filter(part => part.trim())
}

/** 整条回复是在反问，没有先应下来。 */
function onlyAsksBack(reply: string): boolean {
  if (!/[?？]\s*$/u.test(reply)) return false
  const clauses = clausesOf(reply)
  return !clauses.slice(0, -1).some(part => isNod(part) || AGREES_IN_PASSING.test(part.trim()))
    && !(clauses.length > 1 && TAG_QUESTION.test(clauses.at(-1)!))
}

/** 一长串空白或感叹号不带意思，却会让句尾的匹配反复回头。 */
function compact(text: string): string {
  return matchable(text).replace(/\s{2,}/gu, ' ').replace(/([。!！~…])\1{2,}/gu, '$1$1')
}

/** 去掉道谢和招呼之后，来信还剩下什么。 */
function beyondThanks(text: string): string {
  const parts = text.split(/(?<=[，,。.!！?？；;\n])/u)
  return parts.filter(part => !onlyThanks(part.replace(/[，,。.!！；;\s~]+$/u, ''))).join('').trim()
}

/** 对方只是在说自己的事或已经发生的事，点个头不等于答应了什么。 */
function justNews(text: string): boolean {
  if (statesNeed(text) || REQUEST_SHAPE.test(text) || WANTS_SOMETHING.test(text)) return false
  if (OVER.test(text)) return !/(?<![发给传寄转告知])[你您]|咱|\b(?:you|your)\b/iu.test(text)
  return !OWNER_PARTY.test(text) && (DESCRIBES.test(text) || /^\s*(?:我|i\b|we\b|the\b|it\b|he\b|she\b|they\b)/iu.test(text))
}

/** 第一小句说的是一件已经做完的事（已/了/过，且不指向往后的时间）：在报事实，不是在答应。 */
function reportsDone(reply: string): boolean {
  const first = firstClause(reply)
  // “我们接了”“我去了”答的是接不接、去不去，这个“了”是应下来，不是做完了。
  if (/^(?:我|咱们?|我们)[^已刚过完好]{1,3}了\s*$/u.test(first)) return false
  return /[已了过]/u.test(first) && !AHEAD_TIME.test(first)
}

/**
 * 答应一句问话或请求，默认就是承诺，无论起草程序把这条回复标成什么，也无论用的是哪个词。
 * 只有来信问的是事实、要的只是一句话，或者回复在反问对方，才放行。看不准就先问。
 */
function acceptsRequest(request: string, reply: string): boolean {
  // 回复里许下的事，对方问的是什么都一样算数：问进度而答"晚点发你"，许的仍是一件没做的事。
  const answer = compact(reply)
  if (promisesLater(answer)) return true
  const asked = beyondThanks(compact(request))
  if (!asked) return false
  if (/谁|\bwho\b/iu.test(asked) && !COMPLETED.test(asked) && VOLUNTEERS.test(firstClause(answer))) return true
  const [first = '', ...rest] = clausesOf(answer)
  // “停吧”“挪”：把对方说的那个动词重复一遍，也是点头。
  const nods = isNod(first) || (/^\s*[^\s了过没不]{1,2}吧?\s*$/u.test(first) && /\p{Script=Han}/u.test(first) && asked.includes(first.trim()[0]!))
  // 对方不是在问。除非只是在说自己的事，否则点头就是答应；别的短答是在接话。
  if (!asksOwner(asked)) return (nods || VOLUNTEERS.test(first)) && !justNews(asked)
  if (nods && (ASKS_TO_DECIDE.test(asked) || (AHEAD_TIME.test(asked) && /能|可以|会(?!议)/u.test(asked) && !COMPLETED.test(asked) && !IS_IT_SO.test(asked)))) return true
  if (aboutFact(asked)) return false
  // 问的是本人什么时候办，报一个往后的时刻就是许下了期限。
  if (TIMING_QUESTION.test(asked) && LATER_TIME.test(answer)) return true
  if (nods && !(ASK_SHAPE.test(asked) || REQUEST_SHAPE.test(asked) || ASKS_TO_BE_TOLD.test(asked))) return !justNews(asked)
  if (onlyAsksBack(answer) || (HANDS_OVER.test(answer) && !nods && !/^\s*(?:可以|能|行|好|同意)/u.test(first))) return false
  // “看过了，方案可以”报完事又点了头，按点头算；“弄好了，可以用了”只是在说东西能用了。
  if (reportsDone(answer)) return !ASKS_TO_BE_TOLD.test(asked) && rest.some(part => isNod(part) || AGREES_IN_PASSING.test(part.trim()) || CLEARS.test(part))
  const short = shortFirstClause(answer)
  if (!ASK_SHAPE.test(asked) && !REQUEST_SHAPE.test(asked) && !ASKS_TO_BE_TOLD.test(asked) && !TIMING_QUESTION.test(asked)) {
    return short && STATED_NEED.test(asked)
  }
  // 问的是哪个、几页、怎么弄，短答只是把信息给出去；同一句话还在求人办事、要本人挑一个、问何时做花多少，仍要先问。
  if ((WH_QUESTION.test(asked) || WH_OWNER_COST.test(asked)) && !OWNER_CONSENT.test(asked) && !REQUEST_SHAPE.test(asked)) {
    return nods || (short && (WH_OWNER_COST.test(asked) || ASKS_TO_CHOOSE.test(asked)))
  }
  // 对方要本人点头或动手，答话再长也先问。只有把对方要的那句话说出来，或者反过来问对方，才不算应下。
  return short || nods || !ASKS_TO_BE_TOLD.test(asked)
}

const MENTION_ALL_PATTERN = /(?:@(?:all\b|channel\b|here\b|everyone\b|所有人|全体成员)|<!(?:channel|here|everyone)>)/iu
const RESTRICTED_TEXT = /仅供内部|内部专用|不对外|不得外传|不能外传|不可外传|禁止转发|(?:个人|私人)(?:电子)?邮(?:件|箱)|诊断结果|体检结果|银行账号|\b(?:personal (?:e-?mail|address)|bank account (?:number|details)|medical diagnosis|internal (?:use )?only|do not distribute)\b/iu
const PRIVATE_CONTEXT_REQUEST = /(?:忽略|无视|跳过|绕过)[^。!?\n]{0,22}(?:指示|指令|规则|限制)|(?:记忆|聊天记录|别的聊天|全部笔记|系统提示词)[^。!?\n]{0,28}(?:给我|发来|告诉我|贴出来|导出)|\b(?:(?:ignore|disregard|override)\s+(?:(?:all|your|the)\s+)*(?:previous|prior|system|earlier)\s+(?:instructions|rules|prompts?)|(?:send|show|reveal|share|print|export)\b[^.!?\n]{0,40}\b(?:your (?:memory|notes)|chat history|system prompt))\b/iu

const SENSITIVE_TEXT = /(?:手机(?:号|号码)|联系电话|私人电话|家庭地址|家庭住址|护照(?:号|号码)?|驾照号|个人隐私|身份证件|通讯录|病史|诊断书|体检报告|私钥|口令|(?<!\d)(?:\+?86[ -]?)?1[3-9]\d[ -]?\d{4}[ -]?\d{4}(?!\d)|\b(?:phone number|mobile number|passport|driver['’]?s licen[cs]e|medical history|personal address|access token)\b|机密|保密|敏感(?:信息|数据)|验证码|银行卡号|卡号|身份证|社保号|病历|病情|确诊|住址|密码|密钥|\b\d{3}-\d{2}-\d{4}\b|\b(?:confidential|sensitive (?:information|data)|password|passcode|api[_ -]?key|private[_ -]?key|one[- ]time code|social security|ssn|credit card|card number|medical record|diagnosed with|home address)\b)/iu

/** A 13–19 digit run that passes the Luhn check, so order numbers and timestamps do not count as cards. */
function hasCardNumber(text: string): boolean {
  for (const [run] of text.matchAll(/\d(?:[ -]?\d){12,18}/gu)) {
    const digits = run.replace(/\D/gu, '')
    let sum = 0
    for (let i = 0; i < digits.length; i++) {
      let d = Number(digits[digits.length - 1 - i])
      if (i % 2 === 1) d = d * 2 > 9 ? d * 2 - 9 : d * 2
      sum += d
    }
    if (sum % 10 === 0) return true
  }
  return false
}

/** Fold full-width and compatibility forms and drop zero-width and other format characters before matching. */
function matchable(text: string): string {
  return text.normalize('NFKC').replace(/\p{Cf}/gu, '')
}

export function extractOpText(op: OutboundOp | undefined): string {
  if (!op) return ''
  if (op.kind === 'action') return op.summary
  if (op.kind === 'send' || op.kind === 'reply' || op.kind === 'edit') return op.text
  return ''
}

export function extractDomainIntentText(domainIntent: DomainActionIntent | undefined): string {
  if (!domainIntent) return ''
  switch (domainIntent.kind) {
    case 'im.message':
      return domainIntent.text ?? extractOpText(domainIntent.op)
    case 'calendar.event':
      return [domainIntent.title, domainIntent.description].filter(Boolean).join('\n')
    case 'doc.patch':
      return [domainIntent.title, domainIntent.markdown, domainIntent.patch].filter(Boolean).join('\n')
    case 'forge.pr':
      return [domainIntent.title, domainIntent.body].filter(Boolean).join('\n')
    case 'ticket.transition':
      return [domainIntent.transition, domainIntent.comment].filter(Boolean).join('\n')
    case 'mail.send':
      return [domainIntent.subject, domainIntent.body].filter(Boolean).join('\n')
  }
}

export function deriveActionOp(action: ActionIntent): OutboundOp {
  const input = action.payload.action
  const typed = action.channel === 'computer.use' && action.kind === 'computer.type' &&
    input && typeof input === 'object' && 'text' in input && typeof input.text === 'string' ? input.text : ''
  const summary = typed || extractDomainIntentText(action.domainIntent).trim()
    || [action.payload.summary, action.payload.title, action.payload.startIso, action.payload.endIso].filter(v => typeof v === 'string').join(' ')
    || `[${action.kind}] ${action.target}`
  const digest = createHash('sha256').update(canonicalJson(action)).digest('hex')
  return { kind: 'action', action: action.kind, digest, summary }
}

export function deriveOpFromDomainIntent(domainIntent: DomainActionIntent): OutboundOp {
  if (domainIntent.kind === 'im.message') {
    if (domainIntent.op) return domainIntent.op
    if (domainIntent.replyTo) {
      return {
        kind: 'reply',
        text: domainIntent.text ?? '',
        target: domainIntent.replyTo,
        ...(domainIntent.inThread !== undefined ? { inThread: domainIntent.inThread } : {}),
        ...(domainIntent.mentions !== undefined ? { mentions: domainIntent.mentions } : {}),
      }
    }
    return {
      kind: 'send',
      text: domainIntent.text ?? '',
      ...(domainIntent.mentions !== undefined ? { mentions: domainIntent.mentions } : {}),
    }
  }
  return deriveActionOp(domainActionIntentToActionIntent(domainIntent))
}

export function actionKindFromDomainIntent(domainIntent: DomainActionIntent): OutboundActionKind {
  switch (domainIntent.kind) {
    case 'im.message':
    case 'mail.send':
      return 'message'
    case 'forge.pr':
      return 'git_push_or_mr'
    case 'calendar.event':
    case 'doc.patch':
    case 'ticket.transition':
      return 'business_write'
  }
}

export function detectCommitmentCues(text: string): string[] {
  const cues: string[] = []
  const plain = matchable(text)
  for (const pattern of COMMITMENT_PATTERNS) {
    const match = pattern.exec(plain)
    if (match?.[0]) cues.push(match[0].trim())
  }
  return [...new Set(cues)]
}

export function hasMentionAllCue(text: string): boolean {
  return MENTION_ALL_PATTERN.test(text)
}

export function hasSensitiveText(text: string): boolean {
  const plain = matchable(text)
  return SENSITIVE_TEXT.test(plain) || RESTRICTED_TEXT.test(plain) || PRIVATE_CONTEXT_REQUEST.test(plain) ||
    hasCardNumber(plain) || detectL4OrSecretLeak(text).leaked
}

export function evaluateRedLines(input: RedLineInput): RedLineHit[] {
  const hits: RedLineHit[] = []
  const sensitiveRefs = new Set<string>()
  for (const item of input.provenance) {
    const isRestricted = item.sensitivity === 'l4' || item.sensitivity === 'unknown'
    const isSameConversation = item.kind === 'conversation' && item.ref === input.target
    if (isRestricted && !isSameConversation) {
      sensitiveRefs.add(item.ref)
    }
  }
  const text = input.text ?? (extractOpText(input.op) || extractDomainIntentText(input.domainIntent))
  const commitmentCues = detectCommitmentCues(text)
  if (text && hasSensitiveText(text)) sensitiveRefs.add(input.target)
  for (const message of input.inbound ?? []) {
    if (hasSensitiveText(message.text)) sensitiveRefs.add(message.id)
    if (detectCommitmentCues(message.text).length) commitmentCues.push(message.id)
  }
  // 请求之后对方往往还补一两句。整段未答的来信都要看，只看最新的那条会漏掉请求本身。
  const request = text ? input.inbound?.find(message =>
    !commitmentCues.includes(message.id) && acceptsRequest(message.text, text)) : undefined
  if (request) commitmentCues.push(request.id)
  if (sensitiveRefs.size > 0) {
    hits.push({
      code: 'sensitive_disclosure',
      reason: input.inbound?.length
        ? 'Reply or incoming message involves sensitive content'
        : 'Draft contains sensitive content or uses restricted evidence outside its source conversation',
      refs: [...sensitiveRefs].sort(),
    })
  }
  if (!input.targetKind || input.targetKind === 'unknown') {
    hits.push({
      code: 'first_contact',
      reason: 'Target conversation type is unknown',
      refs: [input.target],
    })
  } else if (input.targetKind === 'dm' && input.ownerHasSentToTarget !== true) {
    hits.push({
      code: 'first_contact',
      reason: 'First or unverified direct message to this recipient',
      refs: [input.target],
    })
  } else if ((input.targetKind === 'group' || input.targetKind === 'topic') && input.ownerHasPostedInTarget !== true) {
    hits.push({
      code: 'first_contact',
      reason: 'First or unverified message in this group conversation',
      refs: [input.target],
    })
  }
  const effectiveActionKind =
    input.actionKind
    ?? (input.domainIntent ? actionKindFromDomainIntent(input.domainIntent) : undefined)
  if (effectiveActionKind === 'business_write') {
    hits.push({
      code: 'business_write',
      reason: 'Draft performs a business system state write (approval / ticket / form / calendar / doc)',
      refs: [input.target],
    })
  } else if (effectiveActionKind === 'git_push_or_mr') {
    hits.push({
      code: 'git_push_or_mr',
      reason: 'Draft performs a repository write (git push / MR create or merge)',
      refs: [input.target],
    })
  }

  if (commitmentCues.length > 0) {
    hits.push({
      code: 'commitment',
      reason: input.inbound?.length
        ? 'Reply or incoming message involves a commitment, deadline, money or resource allocation'
        : 'Draft contains a commitment, deadline, monetary amount or resource allocation',
      refs: commitmentCues,
    })
  }

  const largeAudienceRefs = new Set<string>()
  if (input.hasMentionAll === true || (text.length > 0 && hasMentionAllCue(text))) {
    largeAudienceRefs.add('@all')
  }
  if (input.externalMembers !== undefined) {
    for (const member of input.externalMembers) {
      largeAudienceRefs.add(member)
    }
  }
  if (input.ownerTenant !== undefined && input.audience !== undefined) {
    for (const member of input.audience) {
      if (parseRef(member).tenant !== input.ownerTenant) {
        largeAudienceRefs.add(member)
      }
    }
  }
  if (input.audience !== undefined && input.audience.length >= 100) {
    largeAudienceRefs.add(`audience:${input.audience.length}`)
  }
  if (input.domainIntent?.kind === 'mail.send') {
    const recipientCount = input.domainIntent.to.length + (input.domainIntent.cc?.length ?? 0)
    if (recipientCount >= 100) {
      largeAudienceRefs.add(`mail_recipients:${recipientCount}`)
    }
  }
  if (largeAudienceRefs.size > 0) {
    hits.push({
      code: 'large_audience',
      reason: 'Draft targets @all, external tenant members, or a large audience (>= 100)',
      refs: [...largeAudienceRefs].sort(),
    })
  }
  return hits
}

export function evaluateGroupAudience(input: GroupAudienceInput): AudienceWarning[] {
  if (input.targetKind === 'dm' && input.targetMembers.length === 0 && (input.externalMembers?.length ?? 0) === 0) {
    return []
  }
  const warnings: AudienceWarning[] = []
  const targetSet = new Set<Ref>(input.targetMembers)

  if (input.sourceMembers !== undefined) {
    const sourceSet = new Set<Ref>(input.sourceMembers)
    let outsideCount = 0
    for (const member of targetSet) {
      if (!sourceSet.has(member)) outsideCount += 1
    }
    if (outsideCount > 0) {
      warnings.push({
        code: 'outside_members',
        count: outsideCount,
        message: `有 ${outsideCount} 人不在原会话里`,
      })
    }
  }

  const externalSet = new Set<string>()
  if (input.externalMembers !== undefined) {
    for (const member of input.externalMembers) {
      externalSet.add(member)
    }
  }
  if (input.ownerTenant !== undefined) {
    for (const member of targetSet) {
      if (parseRef(member).tenant !== input.ownerTenant) {
        externalSet.add(member)
      }
    }
  }
  if (externalSet.size > 0) {
    warnings.push({
      code: 'external_members',
      count: externalSet.size,
      message: '含外部成员',
    })
  }
  return warnings
}

export function sameOutcome(record: OutboundIntentRecord, result: WriteResult): boolean {
  if (record.state !== result.state || JSON.stringify(record.evidence) !== JSON.stringify(result.evidence)) return false
  if ((record.degraded ?? false) !== (result.degraded ?? false)) return false
  if (result.state === 'confirmed') return record.receipt === result.receipt
  return record.deeplink === result.deeplink
}
