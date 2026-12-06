import { createHash } from 'node:crypto'

export interface CoreEvidence {
  kind: string
  ref: string
}

export interface CoreHistoryEntry {
  state: string
  occurredAt: string
  reason: string
  reasonEn?: string
  evidence?: CoreEvidence[]
}

export interface CoreReplyTarget {
  token: string
  label: string
  sentAt: string
  excerpt?: string | null
  qualifier?: string | null
}

export interface CoreObligation {
  id: string
  owner?: string
  project?: string
  entityKey?: string
  direction?: string
  category?: string
  state: string
  conclusion: string
  conclusionEn?: string
  systemOfRecord: string
  sourceTitle?: { zh: string; en: string }
  actionVersion?: string | null
  actionAsOf?: string | null
  undoUntil?: string | null
  until?: { time?: string | null; condition?: string | null } | null
  replyTargets?: CoreReplyTarget[] | null
  sourceNames?: Record<string, string> | null
  dueAt?: string | null
  deadlineBasis?: string | null
  history: CoreHistoryEntry[]
}

export interface CoreLedger {
  pending_me: CoreObligation[]
  waiting_other: CoreObligation[]
  done_today: CoreObligation[]
  life: CoreObligation[]
  snoozed?: CoreObligation[]
  verificationIncomplete?: boolean
}

export interface CoreNotification {
  id: string
  owner: string
  watchId: string
  project: string
  decisionId: number
  generation: number
  obligationId: string | null
  deliveredAt: number
  reason: string
  evidenceRefs: string[]
  knowledgeRefs: string[]
}

export interface CoreDecision {
  id: number
  watchId: string
  owner: string
  project: string
  choice: string
  reason: string
  asOf: number
  nextCheckAt: number | null
  evidenceRefs: string[]
  knowledgeRefs: string[]
  observationRef?: string
  messageAnchors?: Array<{ event: string; stream: string; evidenceRef?: string }>
}

export interface CoreKnowledge {
  documentState?: string
  excerpt?: { heading: string; text: string; startLine: number; endLine: number }
  version: {
    id: string
    revision: number
    project: string
    subject: string
    value: string
    validFrom: number
    validTo: number | null
    recordedAt: number
    source: { kind: string; ref: string; version: string; anchor: string }
  }
  valueKind: 'duration_ms' | 'text' | 'mixed'
  previousRevision: number | null
  currentRevision: number | null
  canEdit: boolean
}

export interface CoreBriefingWindow {
  slot: number
  since: number
  cut: number
  timeZone: string
  items: Array<{ group: 'added' | 'escalated' | 'completed'; item: CoreObligation }>
  watches: CoreDecision[]
}

export interface CoreRuleSummary {
  id: string
  version: number
  status: string
  description: string
  effects: number
  project?: string
}

export interface CoreAccountRoom {
  id: string
  name: string
  kind: string
}

export interface CoreRuleProposal {
  origin: string
  project: string
  conditions: Array<{
    leaf: { field: string; op: string; value: string; scope?: string }
    selected: boolean
    label: string
  }>
}

export type WorkerId = 'codex' | 'claude' | 'manus'

export interface WorkerJob {
  id: string
  agent: WorkerId
  episodeId: string
  status: 'running' | 'done' | 'stale'
  summary: string
  bullets: string[]
  boundRev: number
  startedAt: number
  finishedAt?: number
}

export interface AgentLogEntry {
  id: string
  at: number
  episodeId: string
  episodeTitle: string
  status: 'idle' | 'running' | 'done' | 'stale'
  title: string
  detail: string
  boundRev: number
}

export interface WatchLink {
  id: string
  from: string
  to: string
  kind: 'solid' | 'watch'
  label: string
}

export interface WalReceipt {
  id: string
  idempotencyKey: string
  episodeId: string
  targetLabel: string
  text: string
  recordedAt: number
  mode: 'simulated-wal'
}

export interface SimulatedMessage {
  id: string
  roomId: string
  episodeId: string
  author: string
  text: string
  at: number
}

export interface ChiefChatMessage {
  id: string
  own: boolean
  at: number
  text: string
  ref?: string
}

export interface OverlayState {
  frozen: boolean
  jobs: Record<string, WorkerJob>
  agentLogs: Record<WorkerId, AgentLogEntry[]>
  watchLinks: WatchLink[]
  dismissedEdges: string[]
  confirmedEdges: Record<string, string>
  merges: Array<{ srcId: string; dstId: string }>
  contextRevs: Record<string, number>
  staleReasons: Record<string, string>
  simulatedMessages: SimulatedMessage[]
  walReceipts: WalReceipt[]
  deferredToEvening: string[]
  readIssues: Record<string, boolean>
  chiefReplies: ChiefChatMessage[]
  customDrafts: Record<string, string>
  feedback: Record<string, string>
}

export function createInitialOverlay(): OverlayState {
  const now = Date.now()
  return {
    frozen: false,
    jobs: {},
    agentLogs: {
      codex: [
        {
          id: 'seed-codex',
          at: now - 45 * 60_000,
          episodeId: '',
          episodeTitle: '代码与 MR 评审',
          status: 'idle',
          title: '本机只读评审通道待命（阶段 1 模拟）',
          detail: '在幕僚台或画布委派 MR 事态后，将基于真实 Core 观测生成评审备料并回填草稿。',
          boundRev: 1,
        },
      ],
      claude: [
        {
          id: 'seed-claude',
          at: now - 30 * 60_000,
          episodeId: '',
          episodeTitle: '会话核对与文档',
          status: 'idle',
          title: '本机核对与起草通道待命（阶段 1 模拟）',
          detail: '支持把同一协作对象的多条聊天请求归并核对并生成带引用的回复草稿。',
          boundRev: 1,
        },
      ],
      manus: [
        {
          id: 'seed-manus',
          at: now - 20 * 60_000,
          episodeId: '',
          episodeTitle: '跨系统前置整理',
          status: 'idle',
          title: '本机前置清单通道待命（阶段 1 模拟）',
          detail: '为飞书审批单整理只读前置检查（遵守红线：应用内不代点审批）。',
          boundRev: 1,
        },
      ],
    },
    watchLinks: [],
    dismissedEdges: [],
    confirmedEdges: {},
    merges: [],
    contextRevs: {},
    staleReasons: {},
    simulatedMessages: [],
    walReceipts: [],
    deferredToEvening: [],
    readIssues: {},
    chiefReplies: [],
    customDrafts: {},
    feedback: {},
  }
}

export interface RawCoreBundle {
  coreUrl: string
  fetchedAt: number
  ledger: CoreLedger
  details: Record<string, CoreObligation>
  proposals: Record<string, CoreRuleProposal>
  notifications: CoreNotification[]
  sourceIssues: unknown[]
  decisions: Record<number, CoreDecision>
  knowledge: Record<string, CoreKnowledge>
  briefings: CoreBriefingWindow[]
  rules: CoreRuleSummary[]
  chats: { enabled: boolean; account?: string | null; session?: string | null; items: CoreAccountRoom[] }
  feedSources: Array<{ name: string; link: string; ready: boolean; openGaps: number; localVerification: boolean }>
}

export interface DraftPart {
  text: string
  cite?: {
    id: string
    kind: string
    label: string
    detail: string
    knowledgeId?: string
    knowledgeRev?: number
    knowledgeHours?: number
    canEditKnowledge?: boolean
    obligationId?: string
    eventRef?: string
    obsId?: string
    roomId?: string
  }
}

export interface TimelineItem {
  at: string
  atMs: number
  actor: string
  kind: string
  text: string
  obligationId?: string
  eventRef?: string
  obsId?: string
  roomId?: string
}

export interface DeskEpisode {
  id: string
  title: string
  project: string
  person: string
  ownerLabel: string
  status: 'pending' | 'watching' | 'done'
  coreBucket: 'pending_me' | 'waiting_other' | 'snoozed' | 'done_today' | 'life'
  stageLabel: string
  tag: string
  ageHours: number
  urgency: number
  mergedCount: number
  primaryId: string
  memberIds: string[]
  members: Array<{
    id: string
    conclusion: string
    state: string
    systemOfRecord: string
    actionVersion: string | null
    undoUntil: string | null
    until: { time?: string | null; condition?: string | null } | null
    replyTargets: CoreReplyTarget[]
    hasRuleProposal: boolean
  }>
  systemOfRecord: string
  avatar: { img?: string; monogram?: string; color?: string }
  subBadges: string[]
  roomId: string | null
  suggestedAgent: WorkerId | null
  externalLink: { label: string; note: string } | null
  knowledgeRef: { id: string; revision: number; hours: number; canEdit: boolean; excerpt?: string; anchor?: string } | null
  wiki: Array<{ text: string; refLabel: string; obligationId?: string; eventRef?: string; obsId?: string; roomId?: string }>
  draftParts: DraftPart[] | null
  customDraft: string | null
  targetLabel: string
  job: WorkerJob | null
  staleReason: string | null
  blockedBy: { id: string; title: string } | null
  contextRev: number
  walReceipt: WalReceipt | null
  feedback: string | null
  timeline: TimelineItem[]
  isManualMerge: boolean
}

export interface DeskEdge {
  id: string
  from: string
  to: string
  kind: 'solid' | 'dashed' | 'watch'
  label: string
}

function extractPersonFromProposal(prop?: CoreRuleProposal): string | null {
  if (!prop) return null
  const cp = prop.conditions.find(c => c.leaf.field === 'counterparty')
  if (cp) {
    const m = /「([^」]+)」/.exec(cp.label)
    if (m?.[1]) return m[1]
  }
  const conv = prop.conditions.find(c => c.leaf.field === 'conversation')
  if (conv) {
    const m = /「([^」]+)」/.exec(conv.label)
    if (m?.[1]) return m[1]
  }
  return null
}

function formatDurationHours(kw?: CoreKnowledge): number | null {
  if (!kw || kw.valueKind !== 'duration_ms') return null
  const ms = Number(kw.version.value)
  if (!Number.isFinite(ms) || ms <= 0) return null
  return Math.round((ms / 3_600_000) * 10) / 10
}

function parseObsNumber(ref?: string): string | undefined {
  if (!ref) return undefined
  const m = /^observation\/private\/([1-9]\d*)$/.exec(ref)
  return m?.[1]
}

function findRoomForPerson(person: string, rooms: CoreAccountRoom[], fallbackGroup: boolean): string | null {
  const exact = rooms.find(r => r.name === person)
  if (exact) return exact.id
  if (fallbackGroup) {
    const grp = rooms.find(r => r.kind === 'group')
    if (grp) return grp.id
  }
  return rooms[0]?.id ?? null
}

function pickAvatar(sor: string, person: string, status: string): { img?: string; monogram?: string; color?: string } {
  if (sor === 'codebase-mr') return { img: 'group-q4' }
  if (sor === 'lark-approval') return status === 'done' ? { monogram: '审', color: '#17634e' } : { img: 'group-launch' }
  if (person === '小林') return { monogram: '林', color: '#8f4736' }
  if (person === '小周') return { monogram: '周', color: '#3b5f8a' }
  return { monogram: person.slice(0, 1) || '事', color: '#5945c6' }
}

function formatShortTime(ms: number): string {
  const d = new Date(ms)
  return d.toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false })
}

export function buildDeskSnapshot(raw: RawCoreBundle, overlay: OverlayState) {
  const allRows: Array<{ bucket: DeskEpisode['coreBucket']; item: CoreObligation }> = [
    ...(raw.ledger.pending_me ?? []).map(item => ({ bucket: 'pending_me' as const, item })),
    ...(raw.ledger.waiting_other ?? []).map(item => ({ bucket: 'waiting_other' as const, item })),
    ...(raw.ledger.snoozed ?? []).map(item => ({ bucket: 'snoozed' as const, item })),
    ...(raw.ledger.done_today ?? []).map(item => ({ bucket: 'done_today' as const, item })),
    ...(raw.ledger.life ?? []).map(item => ({ bucket: 'life' as const, item })),
  ]

  // Map obligationId -> notification -> knowledgeRef
  const notifByObl = new Map<string, CoreNotification>()
  for (const n of raw.notifications) {
    if (n.obligationId) notifByObl.set(n.obligationId, n)
  }

  const resolveKnowledge = (item: CoreObligation): DeskEpisode['knowledgeRef'] => {
    const direct = notifByObl.get(item.id)?.knowledgeRefs?.[0]
    const byProject = raw.notifications.find(n => {
      if (n.project !== item.project) return false
      if (item.systemOfRecord === 'lark-approval') return n.reason.includes(item.conclusion.split('·')[0]?.trim() ?? '')
      return false
    })?.knowledgeRefs?.[0]
    const ref = direct ?? byProject ?? (item.systemOfRecord === 'chat' ? Object.keys(raw.knowledge).find(k => k.includes('聊天')) : undefined)
    if (!ref) return null
    const id = ref.includes('@') ? ref.slice(0, ref.lastIndexOf('@')) : ref
    const kw = raw.knowledge[id]
    if (!kw) return null
    const hours = formatDurationHours(kw)
    if (hours === null) return null
    return {
      id: kw.version.id,
      revision: kw.version.revision,
      hours,
      canEdit: kw.canEdit,
      excerpt: kw.excerpt?.text,
      anchor: kw.version.source.anchor,
    }
  }

  // Deterministic smart clustering:
  // Merge pending chat requests from the SAME counterparty + project into 1 coherent Episode (real 2 -> 1 dedupe!)
  const clusterBuckets = new Map<string, { bucket: DeskEpisode['coreBucket']; items: CoreObligation[]; person: string }>()

  for (const { bucket, item } of allRows) {
    const full = raw.details[item.id] ?? item
    const prop = raw.proposals[item.id]
    const inferredPerson =
      extractPersonFromProposal(prop) ??
      (full.systemOfRecord === 'codebase-mr'
        ? bucket === 'waiting_other'
          ? '评审同事'
          : '研发协作'
        : full.systemOfRecord === 'lark-approval'
          ? '飞书审批'
          : '协作对象')

    const key =
      bucket === 'pending_me' && full.systemOfRecord === 'chat' && inferredPerson !== '协作对象'
        ? `chat:${full.project ?? '默认'}:${inferredPerson}`
        : `single:${full.id}`

    const existing = clusterBuckets.get(key)
    if (existing) existing.items.push(full)
    else clusterBuckets.set(key, { bucket, items: [full], person: inferredPerson })
  }

  const nowMs = raw.fetchedAt
  let episodes: DeskEpisode[] = []

  for (const [key, group] of clusterBuckets.entries()) {
    // Sort oldest first so primaryId is the earliest unresolved request
    group.items.sort((a, b) => {
      const ta = Date.parse(a.history[0]?.occurredAt ?? '') || nowMs
      const tb = Date.parse(b.history[0]?.occurredAt ?? '') || nowMs
      return ta - tb
    })
    const primary = group.items[0]!
    const project = primary.project ?? '默认项目'
    const sor = primary.systemOfRecord
    const id = key.startsWith('single:')
      ? `ep_${primary.id.slice(0, 12)}`
      : `ep_grp_${createHash('sha256').update(key).digest('hex').slice(0, 12)}`
    const earliestMs = Date.parse(primary.history[0]?.occurredAt ?? '') || nowMs
    const ageHours = Math.max(1, Math.round((nowMs - earliestMs) / 3_600_000))
    const mergedCount = group.items.length
    const walReceipt = overlay.walReceipts.find(w => w.episodeId === id) ?? null
    const watchBlocker = overlay.watchLinks.find(w => w.kind === 'watch' && w.to === id)

    let status: DeskEpisode['status'] =
      group.bucket === 'pending_me' ? 'pending' : group.bucket === 'done_today' ? 'done' : 'watching'
    if (walReceipt && status === 'pending') status = 'done'
    if (watchBlocker && status === 'pending') status = 'watching'

    const job = overlay.jobs[id] ?? null
    const staleReason = overlay.staleReasons[id] ?? null
    const contextRev = overlay.contextRevs[id] ?? 1
    const kwRef = resolveKnowledge(primary)
    const roomId = findRoomForPerson(group.person, raw.chats.items, sor !== 'chat')
    const roomName = raw.chats.items.find(r => r.id === roomId)?.name ?? group.person

    const title =
      mergedCount > 1
        ? `${project} · ${group.person}（${mergedCount} 项合并）`
        : `${project} · ${primary.conclusion.replace(/ · 待我.*$| · 我在等.*$/, '')}`

    const stageLabel = walReceipt
      ? '已登记 WAL'
      : staleReason
        ? '上下文变更'
        : watchBlocker
          ? '待前置完成'
          : group.bucket === 'snoozed'
            ? '已推迟'
            : job?.status === 'running'
              ? `${job.agent === 'codex' ? 'Codex' : job.agent === 'claude' ? 'Claude' : 'Manus'} 推进中`
              : job?.status === 'done'
                ? '产出待审'
                : status === 'pending'
                  ? '待我拍板'
                  : status === 'done'
                    ? '已自动完结'
                    : '等待对方'

    const ownerLabel =
      status === 'done'
        ? '当前状态：已完结'
        : status === 'watching'
          ? watchBlocker
            ? '当前状态：等待前置事态完结'
            : group.bucket === 'snoozed'
              ? '当前状态：本人已推迟'
              : `当前责任人：${group.person}`
          : sor === 'lark-approval'
            ? '当前责任人：我（需亲办审批）'
            : '当前责任人：我'

    const tag = walReceipt
      ? '已批准 · 演示 WAL 未真发'
      : staleReason
        ? '收到新消息 · 待重跑'
        : group.bucket === 'snoozed'
          ? primary.until?.condition === 'system_complete'
            ? '推迟至办结'
            : primary.until?.condition === 'reply'
              ? '等对方回复'
              : primary.until?.time
                ? `推迟至 ${formatShortTime(Date.parse(primary.until.time))}`
                : '已推迟'
          : mergedCount > 1
            ? `已合并 ${mergedCount} 条 · ${ageHours}h`
            : `${primary.sourceTitle?.zh ?? sor} · ${ageHours}h`

    const subBadges: string[] = []
    if (sor === 'codebase-mr') subBadges.push('合并请求')
    else if (sor === 'lark-approval') subBadges.push(status === 'done' ? '审批已转交' : '飞书审批 · 不代点')
    else subBadges.push(`会话请求 ${mergedCount}`)
    if (kwRef) subBadges.push(`约定 ${kwRef.hours}h (v${kwRef.revision})`)
    if (primary.replyTargets?.length) subBadges.push('含本人追问')

    const suggestedAgent: WorkerId | null =
      status !== 'pending' ? null : sor === 'codebase-mr' ? 'codex' : sor === 'lark-approval' ? 'manus' : 'claude'

    const externalLink =
      sor === 'lark-approval' && status === 'pending'
        ? {
            label: `前往飞书审批亲办 ${primary.conclusion.split('·')[0]?.trim()} ↗`,
            note: '遵守 P1 红线：应用内不代点审批。你在飞书处理完后，Core 将通过 SoR 实查自动完结。',
          }
        : sor === 'codebase-mr' && status === 'pending'
          ? {
              label: `前往 Codebase 查看 ${primary.conclusion.split('·')[0]?.trim()} ↗`,
              note: `目标实体：${primary.entityKey ?? primary.conclusion}`,
            }
          : null

    // Build real hard-cited living wiki lines
    const wiki: DeskEpisode['wiki'] = group.items.map(it => {
      const latest = it.history[it.history.length - 1]
      const evEntry = [...it.history].reverse().find(h => h.evidence?.some(e => e.kind === 'observation' || e.kind === 'event' || e.kind === 'reply'))
      const ev = evEntry?.evidence?.find(e => e.kind === 'observation' || e.kind === 'event' || e.kind === 'reply') ?? latest?.evidence?.[0]
      const obsId = ev?.kind === 'observation' ? parseObsNumber(ev.ref) : undefined
      const eventRef = ev && (ev.kind === 'event' || ev.kind === 'reply') ? ev.ref : undefined
      const cleanReason = (latest?.reason ?? it.conclusion).replace(/[。.]+$/u, '')
      const itAge = Math.max(1, Math.round((nowMs - (Date.parse(it.history[0]?.occurredAt ?? '') || nowMs)) / 3_600_000))
      const text =
        it.systemOfRecord === 'chat'
          ? `${group.person} ${itAge} 小时前提出「${it.conclusion}」，最新记录：${cleanReason}。`
          : `${it.conclusion}（${it.sourceTitle?.zh ?? it.systemOfRecord}），最新状态于 ${formatShortTime(Date.parse(latest?.occurredAt ?? '') || nowMs)} 核验：${cleanReason}。`
      return {
        text,
        refLabel: obsId ? `observation #${obsId}` : eventRef ? eventRef.split('/').pop() ?? '消息锚点' : it.systemOfRecord,
        obligationId: it.id,
        eventRef,
        obsId,
        roomId: roomId ?? undefined,
      }
    })
    if (kwRef && status === 'pending') {
      wiki.push({
        text: `适用项目约定「${kwRef.id}」当前为 ${kwRef.hours} 小时（第 ${kwRef.revision} 版，来源 ${kwRef.anchor ?? '签名文档'}）。`,
        refLabel: `知识 @v${kwRef.revision}`,
      })
    }

    // Build timeline directly from Core obligation_history + simulated interruptions + worker output
    const timeline: TimelineItem[] = []
    for (const it of group.items) {
      for (const h of it.history) {
        const ev = h.evidence?.[0]
        const obsId = ev?.kind === 'observation' ? parseObsNumber(ev.ref) : undefined
        const eventRef = ev && (ev.kind === 'event' || ev.kind === 'reply') ? ev.ref : undefined
        const ms = Date.parse(h.occurredAt) || nowMs
        timeline.push({
          at: formatShortTime(ms),
          atMs: ms,
          actor: it.systemOfRecord === 'chat' ? group.person : it.sourceTitle?.zh ?? it.systemOfRecord,
          kind: h.state === 'done' ? '完结' : obsId ? '实查' : '消息',
          text: mergedCount > 1 ? `${it.conclusion}：${h.reason}` : h.reason,
          obligationId: it.id,
          eventRef,
          obsId,
          roomId: roomId ?? undefined,
        })
      }
    }
    for (const sm of overlay.simulatedMessages.filter(m => m.episodeId === id)) {
      timeline.push({
        at: formatShortTime(sm.at),
        atMs: sm.at,
        actor: sm.author,
        kind: '新消息',
        text: sm.text,
        roomId: sm.roomId,
      })
    }
    if (job && (job.status === 'done' || job.status === 'stale')) {
      timeline.push({
        at: formatShortTime(job.finishedAt ?? job.startedAt),
        atMs: job.finishedAt ?? job.startedAt,
        actor: job.agent === 'codex' ? 'Codex' : job.agent === 'claude' ? 'Claude' : 'Manus',
        kind: job.status === 'stale' ? '已过期' : '备料',
        text: job.summary,
      })
    }
    if (walReceipt) {
      timeline.push({
        at: formatShortTime(walReceipt.recordedAt),
        atMs: walReceipt.recordedAt,
        actor: '我',
        kind: 'WAL',
        text: `批准外发草稿（幂等键 ${walReceipt.idempotencyKey.slice(0, 8)}，演示模式未真发飞书）`,
      })
    }
    timeline.sort((a, b) => a.atMs - b.atMs)

    // Build cited Ghost Draft (reacts to live knowledge revision AND completed Worker Job!)
    const firstEv = primary.history[0]?.evidence?.[0]
    const firstObs = firstEv?.kind === 'observation' ? parseObsNumber(firstEv.ref) : undefined
    const firstEventRef = firstEv && (firstEv.kind === 'event' || firstEv.kind === 'reply') ? firstEv.ref : undefined

    let draftParts: DraftPart[] | null = null
    if (status === 'pending') {
      if (sor === 'codebase-mr') {
        const mrCode = primary.conclusion.split('·')[0]?.trim() ?? primary.conclusion
        draftParts =
          job?.status === 'done'
            ? [
                { text: '我已完成 ' },
                {
                  text: mrCode,
                  cite: {
                    id: 'obs-mr',
                    kind: '业务查证',
                    label: `Codebase · #${firstObs ?? 'live'}`,
                    detail: `${primary.conclusion}（来自真实 Core 观测，点击查看完整字段）`,
                    obligationId: primary.id,
                    obsId: firstObs,
                  },
                },
                { text: ' 预审，' },
                {
                  text: '核心改动与边界检查已整理完毕',
                  cite: {
                    id: 'job-mr',
                    kind: 'Codex 备料',
                    label: `${job.id.slice(0, 10)} · rev.${job.boundRev}`,
                    detail: job.summary,
                  },
                },
                { text: '；建议补一条超时重试上限断言，确认后我直接 Approve。' },
              ]
            : [
                { text: '收到，' },
                {
                  text: mrCode,
                  cite: {
                    id: 'obs-mr',
                    kind: '业务查证',
                    label: `Codebase · #${firstObs ?? 'live'}`,
                    detail: `${primary.conclusion}（点击核对真实观测字段）`,
                    obligationId: primary.id,
                    obsId: firstObs,
                  },
                },
                { text: ' 我先安排 Codex 只读预审 diff 与边界用例，稍后同步评审结论。' },
              ]
      } else if (sor === 'lark-approval') {
        const aprCode = primary.conclusion.split('·')[0]?.trim() ?? primary.conclusion
        draftParts = [
          { text: '单据 ' },
          {
            text: aprCode,
            cite: {
              id: 'obs-apr',
              kind: '飞书审批实查',
              label: `lark-approval · #${firstObs ?? 'live'}`,
              detail: `${primary.conclusion}（不代点审批，需本人在飞书处理）`,
              obligationId: primary.id,
              obsId: firstObs,
            },
          },
          { text: job?.status === 'done' ? ' 前置核对已完成，' : ' 我已收到，' },
          ...(kwRef
            ? [
                { text: '按咱们 ' },
                {
                  text: `${kwRef.hours} 小时审批约定`,
                  cite: {
                    id: 'kw-apr',
                    kind: '签名知识',
                    label: `${kwRef.id}@v${kwRef.revision}`,
                    detail: kwRef.excerpt ?? `当前值 ${kwRef.hours} 小时`,
                    knowledgeId: kwRef.id,
                    knowledgeRev: kwRef.revision,
                    knowledgeHours: kwRef.hours,
                    canEditKnowledge: kwRef.canEdit,
                  },
                },
                { text: ' ' },
              ]
            : []),
          { text: '确认前置变更后我去飞书审批里处理。' },
        ]
      } else {
        const topics = group.items.map(x => `「${x.conclusion}」`).join('与')
        draftParts = [
          { text: `${group.person}，` },
          {
            text: topics,
            cite: {
              id: 'msg-primary',
              kind: '消息原文',
              label: `${group.person} · ${mergedCount} 条`,
              detail: group.items.map(x => x.history[0]?.reason ?? x.conclusion).join(' / '),
              obligationId: primary.id,
              eventRef: firstEventRef,
              roomId: roomId ?? undefined,
            },
          },
          {
            text:
              job?.status === 'done'
                ? contextRev > 1
                  ? ' 已基于最新消息重新预核完成，口径一致，'
                  : ' 已先做只读预核，待补齐最新链接后'
                : ' 我合并一起看。方便的话把最新材料链接发我一下，',
          },
          ...(kwRef
            ? [
                { text: '按咱们 ' },
                {
                  text: `${kwRef.hours} 小时约定`,
                  cite: {
                    id: 'kw-chat',
                    kind: '签名知识',
                    label: `${kwRef.id}@v${kwRef.revision}`,
                    detail: kwRef.excerpt ?? `当前值 ${kwRef.hours} 小时（可直接在线修订）`,
                    knowledgeId: kwRef.id,
                    knowledgeRev: kwRef.revision,
                    knowledgeHours: kwRef.hours,
                    canEditKnowledge: kwRef.canEdit,
                  },
                },
                { text: ' ' },
              ]
            : []),
          { text: '今天下班前给你明确结论。' },
        ]
      }
    }

    const urgency =
      status === 'done' ? 0.08 : status === 'watching' ? 0.3 : Math.min(0.98, Math.max(0.35, ageHours / (kwRef?.hours ?? 48) * 0.9))

    episodes.push({
      id,
      title,
      project,
      person: group.person,
      ownerLabel,
      status,
      coreBucket: group.bucket,
      stageLabel,
      tag,
      ageHours,
      urgency,
      mergedCount,
      primaryId: primary.id,
      memberIds: group.items.map(x => x.id),
      members: group.items.map(x => ({
        id: x.id,
        conclusion: x.conclusion,
        state: x.state,
        systemOfRecord: x.systemOfRecord,
        actionVersion: x.actionVersion ?? null,
        undoUntil: x.undoUntil ?? null,
        until: x.until ?? null,
        replyTargets: x.replyTargets ?? [],
        hasRuleProposal: Boolean(raw.proposals[x.id]),
      })),
      systemOfRecord: sor,
      avatar: pickAvatar(sor, group.person, status),
      subBadges,
      roomId,
      suggestedAgent,
      externalLink,
      knowledgeRef: kwRef,
      wiki,
      draftParts,
      customDraft: overlay.customDrafts[id] ?? null,
      targetLabel: `拟发往 · ${roomName}（仅演示 WAL，不真发）`,
      job,
      staleReason,
      blockedBy: null,
      contextRev,
      walReceipt,
      feedback: overlay.feedback[id] ?? null,
      timeline,
      isManualMerge: false,
    })
  }

  // Apply user manual canvas merges
  for (const m of overlay.merges) {
    const src = episodes.find(e => e.id === m.srcId)
    const dst = episodes.find(e => e.id === m.dstId)
    if (!src || !dst || src.id === dst.id) continue
    dst.title = `${dst.title} + ${src.title.split('·').pop()?.trim() ?? src.title}`
    dst.mergedCount += src.mergedCount
    dst.memberIds = [...dst.memberIds, ...src.memberIds]
    dst.members = [...dst.members, ...src.members]
    dst.subBadges = [...new Set([...dst.subBadges, ...src.subBadges])]
    dst.wiki = [...dst.wiki, ...src.wiki]
    dst.timeline = [...dst.timeline, ...src.timeline].sort((a, b) => a.atMs - b.atMs)
    dst.isManualMerge = true
    episodes = episodes.filter(e => e.id !== src.id)
  }

  // Resolve blockedBy labels for conditional Watch edges
  for (const link of overlay.watchLinks) {
    if (link.kind !== 'watch') continue
    const fromEp = episodes.find(e => e.id === link.from)
    const toEp = episodes.find(e => e.id === link.to)
    if (fromEp && toEp) {
      toEp.blockedBy = { id: fromEp.id, title: fromEp.title }
      if (fromEp.status === 'done') {
        // Prerequisite already done! Auto-wake label!
        toEp.blockedBy = null
        if (toEp.coreBucket === 'pending_me' && !toEp.walReceipt) {
          toEp.status = 'pending'
          toEp.stageLabel = '前置已完结'
        }
      }
    }
  }

  // Derive deterministic solid edges + candidate dashed edge + user Watch edges
  const edges: DeskEdge[] = []
  const seenPair = new Set<string>()
  const pushEdge = (e: DeskEdge) => {
    if (e.from === e.to) return
    if (overlay.dismissedEdges.includes(e.id)) return
    const pair = `${e.from}->${e.to}`
    if (seenPair.has(pair)) return
    seenPair.add(pair)
    edges.push(e)
  }

  for (const wl of overlay.watchLinks) {
    if (episodes.some(e => e.id === wl.from) && episodes.some(e => e.id === wl.to)) {
      pushEdge(wl)
    }
  }

  // Same-project / same-repo deterministic edges
  for (let i = 0; i < episodes.length; i++) {
    for (let j = i + 1; j < episodes.length; j++) {
      const a = episodes[i]!
      const b = episodes[j]!
      if (a.systemOfRecord === 'codebase-mr' && b.systemOfRecord === 'codebase-mr' && a.project === b.project) {
        pushEdge({ id: `solid-mr-${a.id}-${b.id}`, from: a.id, to: b.id, kind: 'solid', label: '同仓库 MR' })
      } else if (a.systemOfRecord === 'lark-approval' && b.systemOfRecord === 'lark-approval' && a.project === b.project) {
        pushEdge({ id: `solid-apr-${a.id}-${b.id}`, from: a.id, to: b.id, kind: 'solid', label: '同审批定义' })
      } else if (
        a.project === b.project &&
        ((a.systemOfRecord === 'chat' && b.systemOfRecord === 'lark-approval' && b.status === 'pending') ||
          (b.systemOfRecord === 'chat' && a.systemOfRecord === 'lark-approval' && a.status === 'pending'))
      ) {
        pushEdge({ id: `solid-proj-${a.id}-${b.id}`, from: a.id, to: b.id, kind: 'solid', label: `同项目 · ${a.project}` })
      }
    }
  }

  // Candidate AI cross-project link: pending MR -> pending approval
  const pendingMr = episodes.find(e => e.systemOfRecord === 'codebase-mr' && e.status === 'pending')
  const pendingApr = episodes.find(e => e.systemOfRecord === 'lark-approval' && (e.status === 'pending' || e.blockedBy?.id === pendingMr?.id))
  if (pendingMr && pendingApr && !overlay.watchLinks.some(w => w.from === pendingMr.id && w.to === pendingApr.id)) {
    const cid = `cand-${pendingMr.id}-${pendingApr.id}`
    const confirmedLabel = overlay.confirmedEdges[cid]
    pushEdge({
      id: cid,
      from: pendingMr.id,
      to: pendingApr.id,
      kind: confirmedLabel ? 'solid' : 'dashed',
      label: confirmedLabel ?? 'AI 候选 · 可设为阻塞触发',
    })
  }

  // Build sealed newspaper editions from REAL /api/briefings (plus sample previous issue clearly tagged)
  const editions = raw.briefings.map((w, idx) => {
    const slotLabel = formatShortTime(w.slot)
    return {
      id: `live-${w.slot}`,
      isLive: true,
      tab: idx === 0 ? `本期简报 (${slotLabel.split(' ').pop()})` : slotLabel,
      vol: `实时封版 · ${slotLabel} · ${w.timeZone}`,
      range: `${formatShortTime(w.since)} 至 ${formatShortTime(w.cut)}`,
      headline:
        w.items.some(x => x.group === 'completed')
          ? `本窗口 ${w.items.filter(x => x.group === 'completed').length} 项自动完结，当前 ${episodes.filter(e => e.status === 'pending').length} 项待我拍板`
          : `本窗口记录 ${w.items.length} 项变化，当前 ${episodes.filter(e => e.status === 'pending').length} 项待我拍板`,
      lead: `数据直出本机 Core /api/briefings 与 /api/ledger。本窗口覆盖 ${formatShortTime(w.since)} 至 ${formatShortTime(w.cut)}，verificationIncomplete 为 ${raw.ledger.verificationIncomplete ? 'true' : 'false'}。`,
      items: w.items.map(x => ({
        group: x.group,
        id: x.item.id,
        conclusion: x.item.conclusion,
        project: x.item.project ?? '',
        episodeId: episodes.find(ep => ep.memberIds.includes(x.item.id))?.id ?? null,
      })),
      watches: w.watches.map(wt => ({ id: wt.id, reason: wt.reason, project: wt.project })),
      topPending: episodes
        .filter(e => e.status === 'pending')
        .slice(0, 3)
        .map(e => ({ episodeId: e.id, title: e.title, meta: `${e.project} · ${e.tag}` })),
      quiet: [
        ...episodes.filter(e => e.status === 'watching').map(e => `${e.title}（${e.stageLabel}）保持静默。`),
        `当前已启用忽略规则 ${raw.rules.filter(r => r.status === 'active').length} 条。`,
        `原始飞书连接源就绪：${raw.feedSources.filter(s => s.ready).length} / ${raw.feedSources.length}。`,
      ],
    }
  })

  if (!editions.length) {
    editions.push({
      id: 'live-snapshot',
      isLive: true,
      tab: '当前快照',
      vol: `实时快照 · ${formatShortTime(nowMs)}`,
      range: '尚无定时简报窗口',
      headline: `当前 ${episodes.filter(e => e.status === 'pending').length} 项待我拍板`,
      lead: 'Core 当前尚未跨越定时简报时间点，以下为实时账本摘要。',
      items: [],
      watches: [],
      topPending: episodes.filter(e => e.status === 'pending').slice(0, 3).map(e => ({ episodeId: e.id, title: e.title, meta: `${e.project} · ${e.tag}` })),
      quiet: [`已启用忽略规则 ${raw.rules.filter(r => r.status === 'active').length} 条。`],
    })
  }

  // Auto-compression count (real raw obligations merged into fewer episodes)
  const rawPendingCount = (raw.ledger.pending_me ?? []).length
  const clusteredPendingCount = episodes.filter(e => e.coreBucket === 'pending_me').length
  const mergedSaved = Math.max(0, rawPendingCount - clusteredPendingCount)

  return {
    meta: {
      coreUrl: raw.coreUrl,
      fetchedAt: raw.fetchedAt,
      verificationIncomplete: Boolean(raw.ledger.verificationIncomplete),
      rawCounts: {
        pending_me: (raw.ledger.pending_me ?? []).length,
        waiting_other: (raw.ledger.waiting_other ?? []).length,
        snoozed: (raw.ledger.snoozed ?? []).length,
        done_today: (raw.ledger.done_today ?? []).length,
      },
      mergedSaved,
      feedSources: raw.feedSources,
      sourceIssues: raw.sourceIssues,
      frozen: overlay.frozen,
      walCount: overlay.walReceipts.length,
    },
    episodes,
    edges,
    editions,
    notifications: raw.notifications.map(n => ({
      ...n,
      episodeId: n.obligationId ? episodes.find(ep => ep.memberIds.includes(n.obligationId!))?.id ?? null : episodes.find(ep => n.reason.includes(ep.title.split('·').pop()?.trim() ?? '___'))?.id ?? null,
    })),
    rules: raw.rules,
    knowledge: Object.values(raw.knowledge).map(k => ({
      id: k.version.id,
      revision: k.version.revision,
      project: k.version.project,
      hours: formatDurationHours(k),
      valueKind: k.valueKind,
      canEdit: k.canEdit,
      excerpt: k.excerpt ?? null,
      anchor: k.version.source.anchor,
      ref: k.version.source.ref,
    })),
    chats: raw.chats,
    simulatedMessages: overlay.simulatedMessages,
    agentLogs: overlay.agentLogs,
    walReceipts: overlay.walReceipts,
    deferredToEvening: overlay.deferredToEvening,
    readIssues: overlay.readIssues,
    chiefReplies: overlay.chiefReplies,
  }
}
