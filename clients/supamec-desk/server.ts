import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { createServer, request as httpRequest, type IncomingMessage, type ServerResponse } from 'node:http'
import { basename, extname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  buildDeskSnapshot,
  createInitialOverlay,
  type CoreBriefingWindow,
  type CoreDecision,
  type CoreKnowledge,
  type CoreLedger,
  type CoreNotification,
  type CoreObligation,
  type CoreRuleProposal,
  type CoreRuleSummary,
  type RawCoreBundle,
  type WorkerId,
} from './aggregator.ts'

import {
  createInitialRuntimeState,
  makeArtifactHash,
  reconcileKnowledgeStaleness,
  type AgentSpec,
  type KnowledgeSnapshotRef,
  type RuntimeStoreState,
  type SandboxMode,
  type Session,
  type Turn,
} from './runtime-store.ts'

import {
  buildSuperMePayload,
  createInitialSuperMeState,
  rebuildIdentityMarkdown,
  rebuildMemoryMarkdown,
  type ConnectorLevel,
  type MemorySentence,
  type SuperMeState,
} from './me-store.ts'

const HERE = fileURLToPath(new URL('.', import.meta.url))
const PUBLIC_DIR = join(HERE, 'public')
const SPRITES_DIR = join(PUBLIC_DIR, 'sprites')
const BRAND_DIR = join(HERE, '..', '..', 'resources', 'brand')
const ASSET_DIR =
  process.env.SUPAMEC_ASSET_DIR ||
  join(HERE, '..', 'supamec-mac', 'Resources', 'assets')

const PORT = Number(process.env.SUPAMEC_DESK_PORT || '5178')
const SERVER_BOOT_ID = randomUUID().slice(0, 8)
const CORE_URL_RAW = process.env.SUPAMEC_CORE_URL || 'http://127.0.0.1:8765'
const CORE_TOKEN = process.env.SUPAMEC_CORE_TOKEN || 'supamec-demo-preview'

const coreOrigin = new URL(CORE_URL_RAW)
if (!['http:', 'https:'].includes(coreOrigin.protocol) || !['127.0.0.1', 'localhost', '::1'].includes(coreOrigin.hostname)) {
  throw new Error('SUPAMEC_CORE_URL must be a loopback origin')
}
const CORE_BASE = `http://127.0.0.1:${coreOrigin.port || (coreOrigin.protocol === 'https:' ? 443 : 80)}`

const ALLOWED_ASSETS = new Set([
  'wordmark.png',
  'wordmark-dark.png',
  'supamec.png',
  'me.png',
  'hermes.png',
  'codex.png',
  'claude.png',
  'manus.png',
  'chatgpt.png',
  'chart.png',
  'find-people.png',
  'group-launch.png',
  'group-news.png',
  'group-q4.png',
  'group-pair.png',
  'group-seed.png',
  'group-hiring.png',
  'figtree.ttf',
  'core-boot.gif',
  'reconnecting.gif',
  'funnel-sieve.gif',
  'subagent-dispatch.gif',
  'dream-cycle.gif',
  'outbound-buffer.gif',
  'unplugged.png',
  'invite-friends.png',
])

const ALLOWED_BRAND_FILES = new Set([
  'motion.css',
  'loading-page.html',
  'design-tokens.json',
  'logo.svg',
  'logo-1024.png',
  'badge.svg',
  'wordmark.png',
  'wordmark-dark.png',
  'wordmark-stacked.svg',
  'themes/themes.json',
  'menubar-icon.svg',
  'character-sheet.svg',
  'character-sheet.png',
  'construction-grid.svg',
  'gifs/core-boot.gif',
  'gifs/reconnecting.gif',
  'gifs/funnel-sieve.gif',
  'gifs/subagent-dispatch.gif',
  'gifs/dream-cycle.gif',
  'gifs/outbound-buffer.gif',
  'gifs/loading-hero.gif',
  'gifs/dispatching.gif',
  'gifs/dreaming.gif',
  'sprites/codex-cut.png',
  'sprites/codex-hover.png',
  'sprites/codex-sheet.png',
  'sprites/claude-cut.png',
  'sprites/claude-hover.png',
  'sprites/claude-sheet.png',
  'sprites/opencode-cut.svg',
  'sprites/supamec-cut.png',
  'sprites/supamec-hover.png',
  'sprites/supamec-sheet.png',
])

const ALLOWED_SPRITES = new Set([
  'codex-cut.png',
  'codex-hover.png',
  'codex-sheet.png',
  'claude-cut.png',
  'claude-hover.png',
  'claude-sheet.png',
  'opencode-cut.svg',
  'supamec-cut.png',
  'supamec-hover.png',
  'supamec-sheet.png',
])

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.png': 'image/png',
  '.gif': 'image/gif',
  '.ttf': 'font/ttf',
  '.svg': 'image/svg+xml',
  '.json': 'application/json; charset=utf-8',
}

let overlay = createInitialOverlay()
let runtimeState: RuntimeStoreState | null = null
let meState: SuperMeState | null = null

function ensureMeState(): SuperMeState {
  if (!meState) meState = createInitialSuperMeState()
  return meState
}

function ensureRuntimeState(bundle: RawCoreBundle, snap: ReturnType<typeof buildDeskSnapshot>): RuntimeStoreState {
  if (!runtimeState) {
    const mrEp = snap.episodes.find(e => e.systemOfRecord === 'codebase-mr' && e.status === 'pending')
    const chatEp = snap.episodes.find(e => e.systemOfRecord === 'chat' && e.status === 'pending')
    const chatKw = snap.knowledge.filter(k => k.id.includes('聊天')).map(k => ({ id: k.id, rev: k.revision, hours: k.hours }))
    const aprKw = snap.knowledge.filter(k => k.id.includes('审批')).map(k => ({ id: k.id, rev: k.revision, hours: k.hours }))
    runtimeState = createInitialRuntimeState({
      mrEpisodeId: mrEp?.id,
      mrTitle: mrEp?.title,
      chatEpisodeId: chatEp?.id,
      chatTitle: chatEp?.title,
      chatKnowledge: chatKw,
      aprKnowledge: aprKw,
    })
  }
  const kwMap: Record<string, { revision: number; hours?: number }> = {}
  for (const k of snap.knowledge) kwMap[k.id] = { revision: k.revision, hours: k.hours }
  reconcileKnowledgeStaleness(runtimeState, kwMap, overlay.contextRevs)
  return runtimeState
}

function buildKnowledgeSnapshotForEpisode(
  episodeId: string | null,
  snap: ReturnType<typeof buildDeskSnapshot>,
): KnowledgeSnapshotRef[] {
  if (!episodeId) return [] // Opus #9: unattached sessions inject zero business knowledge
  const ep = snap.episodes.find(e => e.id === episodeId)
  if (!ep) return []
  const refs: KnowledgeSnapshotRef[] = []
  if (ep.knowledgeRef) {
    refs.push({ id: ep.knowledgeRef.id, rev: ep.knowledgeRef.revision, hours: ep.knowledgeRef.hours })
  } else {
    for (const k of snap.knowledge) {
      if (ep.project && k.id.startsWith(ep.project)) refs.push({ id: k.id, rev: k.revision, hours: k.hours })
    }
  }
  return refs
}

function executeSimulatedTurn(
  st: RuntimeStoreState,
  sess: Session,
  turn: Turn,
  opts: { forceApproval?: boolean; isEphemeral?: boolean } = {},
) {
  const rt = st.runtimes.find(r => r.id === sess.runtimeId)
  const needsShell = opts.forceApproval || /test|race|build|run|单测|审批|改|patch|lint/i.test(turn.prompt)
  const toolKey = 'shell:go test'
  const cachedByHub = !opts.isEphemeral && sess.hubApprovalCache.includes(toolKey)

  setTimeout(() => {
    if (turn.status !== 'running') return
    if (needsShell && !cachedByHub) {
      const permId = `perm_${randomUUID().slice(0, 8)}`
      const cmd = rt?.hostId === 'bj02' ? 'go test ./pkg/retry/... -race -count=1' : 'swift test --filter DeskStoreTests'
      turn.status = 'blocked'
      turn.steps.push({ at: Date.now(), ok: true, text: `已准备执行校验命令：${cmd}` })
      turn.permission = {
        id: permId,
        sessionId: sess.id,
        turnId: turn.id,
        tool: 'shell',
        command: cmd,
        cwd: sess.worktree?.path ?? sess.cwd,
        network: false,
        summary: opts.isEphemeral
          ? '临时子 Agent 请求只读校验（仅允许 once 或 reject）'
          : '在断网沙箱中运行测试命令',
        options: opts.isEphemeral ? ['once', 'reject'] : ['once', 'session', 'reject'],
      }
      sess.status = 'blocked'
      sess.updatedAt = Date.now()
      sess.ptyLog.push({ at: Date.now(), kind: 'warn', text: `[acp] awaiting PermissionRequest ${permId}: ${cmd}` })
      st.hubAuditLog.unshift({ id: `aud_${randomUUID().slice(0, 6)}`, at: Date.now(), text: `${sess.runtimeId} Turn #${turn.seq} 进入 blocked，等待审批 ${permId}` })
      return
    }
    if (needsShell && cachedByHub) {
      turn.permission = {
        id: `perm_auto_${randomUUID().slice(0, 6)}`,
        sessionId: sess.id,
        turnId: turn.id,
        tool: 'shell',
        command: 'go test ./pkg/retry/... -race -count=1',
        cwd: sess.worktree?.path ?? sess.cwd,
        network: false,
        summary: '命中 Hub 本地会话缓存，已自动代答',
        options: ['once', 'session', 'reject'],
        decision: 'session',
        downstreamSent: 'allow_once',
        autoAnsweredByHubCache: true,
        decidedAt: Date.now(),
      }
      turn.steps.push({ at: Date.now(), ok: true, text: '命中 Hub 本地审批缓存：向下游 CLI 发送 allow_once（未触发 allow_always）' })
      st.hubAuditLog.unshift({ id: `aud_${randomUUID().slice(0, 6)}`, at: Date.now(), text: `Hub 缓存代答 ${sess.id} Turn #${turn.seq}，下游发送 allow_once` })
    }
    const hash = makeArtifactHash(`${sess.id}:${turn.id}:${turn.prompt}`)
    turn.status = 'completed'
    turn.finishedAt = Date.now()
    turn.steps.push({ at: Date.now(), ok: true, text: `Turn #${turn.seq} 执行完毕，产物哈希 sha256:${hash}` })
    turn.response = sess.episodeId
      ? `已基于最新上下文（rev.${turn.contextRev ?? 1}，团队约定 ${turn.knowledgeSnapshot.length} 条）完成本轮处理，结果已保存并可更新到待办回复草稿。`
      : `已完成直连排错（未关联待办事项，未注入业务约定）。如需更新待办草稿或发送回复，请先点击顶部「关联待办事项」。`
    turn.artifacts.push({
      id: `art_${randomUUID().slice(0, 8)}`,
      turnId: turn.id,
      kind: opts.isEphemeral ? 'test_report' : sess.episodeId ? 'draft' : 'file',
      title: opts.isEphemeral ? '只读竞态核查结论' : `Turn #${turn.seq} 执行产物`,
      summary: turn.prompt.slice(0, 48),
      sha256: hash,
      uri: `artifact://${sess.runtimeId}/${sess.id}/t${turn.seq}`,
      createdAt: Date.now(),
    })
    sess.status = 'done'
    sess.updatedAt = Date.now()
    sess.lastCompletedAt = Date.now()
    sess.ptyLog.push({ at: Date.now(), kind: 'ok', text: `Turn #${turn.seq} completed · sha256=${hash}` })
  }, 950)
}

function sendJson(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  })
  res.end(JSON.stringify(body))
}

function sameLoopbackOrigin(req: IncomingMessage): boolean {
  const host = req.headers.host ?? ''
  if (!/^(?:127\.0\.0\.1|localhost)(?::\d+)?$/i.test(host)) return false
  if (req.method === 'POST' && req.headers.origin !== undefined) {
    return req.headers.origin === `http://${host}`
  }
  return true
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = []
  let total = 0
  for await (const c of req) {
    const buf = Buffer.isBuffer(c) ? c : Buffer.from(c)
    total += buf.length
    if (total > 256 * 1024) throw new Error('Body too large')
    chunks.push(buf)
  }
  if (!total) return {}
  return JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>
}

async function coreFetchJson<T>(pathAndQuery: string, method: 'GET' | 'POST' = 'GET', body?: unknown): Promise<{ status: number; data: T }> {
  const headers: Record<string, string> = {
    'X-SupaMec-Token': CORE_TOKEN,
    Accept: 'application/json',
  }
  let payload: string | undefined
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json'
    payload = JSON.stringify(body)
  }
  const resp = await fetch(`${CORE_BASE}${pathAndQuery}`, { method, headers, body: payload })
  const text = await resp.text()
  let data: unknown = null
  try {
    data = text ? JSON.parse(text) : null
  } catch {
    data = { raw: text }
  }
  return { status: resp.status, data: data as T }
}

async function fetchCoreBundle(): Promise<RawCoreBundle> {
  const [ledgerRes, notifRes, briefRes, rulesRes, chatsRes, feedRes] = await Promise.all([
    coreFetchJson<CoreLedger>('/api/ledger'),
    coreFetchJson<{ items: CoreNotification[]; sourceIssues?: unknown[] }>('/api/notifications'),
    coreFetchJson<{ windows: CoreBriefingWindow[] }>('/api/briefings'),
    coreFetchJson<{ items: CoreRuleSummary[] }>('/api/rules'),
    coreFetchJson<{ enabled: boolean; account?: string | null; session?: string | null; items: Array<{ id: string; name: string; kind: string }> }>('/api/account/chats'),
    coreFetchJson<{ sources: Array<{ name: string; link: string; ready: boolean; openGaps: number; localVerification: boolean }> }>('/api/account/feed'),
  ])

  if (ledgerRes.status !== 200) {
    throw new Error(`Core /api/ledger returned HTTP ${ledgerRes.status}`)
  }

  const ledger = ledgerRes.data
  const allObls = [
    ...(ledger.pending_me ?? []),
    ...(ledger.waiting_other ?? []),
    ...(ledger.snoozed ?? []),
    ...(ledger.done_today ?? []),
    ...(ledger.life ?? []),
  ]

  const details: Record<string, CoreObligation> = {}
  const proposals: Record<string, CoreRuleProposal> = {}
  await Promise.all(
    allObls.map(async it => {
      const d = await coreFetchJson<CoreObligation>(`/api/obligations/${it.id}`)
      if (d.status === 200 && d.data) details[it.id] = d.data
      if (it.state === 'pending_me' || it.state === 'waiting_other' || it.state === 'snoozed') {
        const rp = await coreFetchJson<CoreRuleProposal>(`/api/obligations/${it.id}/rule`)
        if (rp.status === 200 && rp.data?.conditions) proposals[it.id] = rp.data
      }
    }),
  )

  const notifications = notifRes.status === 200 ? notifRes.data.items ?? [] : []
  const decisions: Record<number, CoreDecision> = {}
  const knowledgeIds = new Set<string>()
  await Promise.all(
    notifications.map(async n => {
      for (const kr of n.knowledgeRefs ?? []) {
        knowledgeIds.add(kr.includes('@') ? kr.slice(0, kr.lastIndexOf('@')) : kr)
      }
      const d = await coreFetchJson<CoreDecision>(`/api/decisions/${n.decisionId}`)
      if (d.status === 200 && d.data) {
        decisions[n.decisionId] = d.data
        for (const kr of d.data.knowledgeRefs ?? []) {
          knowledgeIds.add(kr.includes('@') ? kr.slice(0, kr.lastIndexOf('@')) : kr)
        }
      }
    }),
  )

  const knowledge: Record<string, CoreKnowledge> = {}
  await Promise.all(
    [...knowledgeIds].map(async kid => {
      const k = await coreFetchJson<CoreKnowledge>(`/api/knowledge/${encodeURIComponent(kid)}`)
      if (k.status === 200 && k.data?.version) knowledge[kid] = k.data
    }),
  )

  return {
    coreUrl: CORE_BASE,
    fetchedAt: Date.now(),
    ledger,
    details,
    proposals,
    notifications,
    sourceIssues: notifRes.status === 200 ? notifRes.data.sourceIssues ?? [] : [],
    decisions,
    knowledge,
    briefings: briefRes.status === 200 ? briefRes.data.windows ?? [] : [],
    rules: rulesRes.status === 200 ? rulesRes.data.items ?? [] : [],
    chats: chatsRes.status === 200 ? chatsRes.data : { enabled: false, items: [] },
    feedSources: feedRes.status === 200 ? feedRes.data.sources ?? [] : [],
  }
}

async function buildSimulatedArtifact(agent: WorkerId, episodeId: string, bundle: RawCoreBundle, boundRev: number) {
  const snap = buildDeskSnapshot(bundle, overlay)
  const ep = snap.episodes.find(e => e.id === episodeId)
  if (!ep) return { summary: '已完成只读备料（模拟）', bullets: [] }
  if (agent === 'codex') {
    return {
      summary: `已预审 ${ep.title.split('·').pop()?.trim()}（模拟只读）：核心逻辑通过，建议补 1 条边界断言`,
      bullets: [
        `绑定真实 Core 义务：${ep.primaryId.slice(0, 12)}（rev.${boundRev}）`,
        `核验来源：${ep.systemOfRecord} · 耗时约 1.1s（阶段 1 模拟 Worker）`,
        '建议：在 timeout 分支补一条最大重试上限断言后再点 Approve',
      ],
    }
  }
  if (agent === 'claude') {
    return {
      summary:
        boundRev > 1
          ? `已按最新消息（rev.${boundRev}）重新预核完成：核心指标口径一致`
          : `已归并预核 ${ep.mergedCount} 条会话请求：整理好合并追问草稿`,
      bullets:
        boundRev > 1
          ? [`纳入最新模拟变更 rev.${boundRev}`, '对比口径无异常，草稿已自动解锁可确认发送']
          : [
              `归并真实义务 ${ep.mergedCount} 条，避免重复刷屏`,
              ep.knowledgeRef ? `已对齐签名约定「${ep.knowledgeRef.id}」${ep.knowledgeRef.hours} 小时 (v${ep.knowledgeRef.revision})` : '未绑定额外文档时限',
            ],
    }
  }
  return {
    summary: `已整理 ${ep.title.split('·').pop()?.trim()} 前置检查清单（不代点审批）`,
    bullets: [
      `当前义务数：${ep.mergedCount}（${ep.systemOfRecord}）`,
      ep.blockedBy ? `已关联条件 Watch：等待「${ep.blockedBy.title}」完结` : '提示：可在空间画布将其设为 MR!17 的条件 Watch',
    ],
  }
}

function startSimulatedJob(agent: WorkerId, episodeId: string, episodeTitle: string) {
  const rev = overlay.contextRevs[episodeId] ?? 1
  const jobId = `job_${agent}_${randomUUID().slice(0, 8)}`
  delete overlay.staleReasons[episodeId]
  overlay.jobs[episodeId] = {
    id: jobId,
    agent,
    episodeId,
    status: 'running',
    summary: `${agent === 'codex' ? 'Codex' : agent === 'claude' ? 'Claude' : 'Manus'} 正在只读备料（rev.${rev}）…`,
    bullets: [],
    boundRev: rev,
    startedAt: Date.now(),
  }
  overlay.agentLogs[agent].unshift({
    id: jobId,
    at: Date.now(),
    episodeId,
    episodeTitle,
    status: 'running',
    title: `处理中：${episodeTitle}`,
    detail: `绑定上下文 rev.${rev} · 只读备料（阶段 1 模拟 Worker），不执行外发。`,
    boundRev: rev,
  })
  setTimeout(async () => {
    const current = overlay.jobs[episodeId]
    if (!current || current.id !== jobId) return
    const latestRev = overlay.contextRevs[episodeId] ?? 1
    try {
      const bundle = await fetchCoreBundle()
      const out = await buildSimulatedArtifact(agent, episodeId, bundle, rev)
      const stale = latestRev !== rev
      overlay.jobs[episodeId] = {
        ...current,
        status: stale ? 'stale' : 'done',
        summary: out.summary,
        bullets: out.bullets,
        finishedAt: Date.now(),
      }
      if (!stale) {
        delete overlay.customDrafts[episodeId]
        overlay.feedback[episodeId] = `${agent === 'codex' ? 'Codex' : agent === 'claude' ? 'Claude' : 'Manus'} 只读备料完成，已自动用产物更新草稿（尚未外发）。`
      }
      const log = overlay.agentLogs[agent].find(l => l.id === jobId)
      if (log) {
        log.status = stale ? 'stale' : 'done'
        log.title = `${stale ? '已过期' : '已完成'}：${episodeTitle}`
        log.detail = out.summary
      }
    } catch {
      overlay.jobs[episodeId] = { ...current, status: 'stale', summary: 'Core 暂时不可达，备料未完成', finishedAt: Date.now() }
    }
  }, 1050)
}

const activeSseResponses = new Set<{ res: ServerResponse; upstream: ReturnType<typeof httpRequest> }>()
const MAX_CONCURRENT_SSE = 2

function proxySse(req: IncomingMessage, res: ServerResponse) {
  while (activeSseResponses.size >= MAX_CONCURRENT_SSE) {
    const oldest = activeSseResponses.values().next().value
    if (!oldest) break
    activeSseResponses.delete(oldest)
    try { oldest.upstream.destroy() } catch {}
    try { oldest.res.end() } catch {}
  }

  const upstream = httpRequest(
    `${CORE_BASE}/api/notifications/events`,
    { method: 'GET', headers: { 'X-SupaMec-Token': CORE_TOKEN, Accept: 'text/event-stream' } },
    upRes => {
      res.writeHead(upRes.statusCode ?? 200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-store',
        Connection: 'keep-alive',
      })
      upRes.pipe(res)
    },
  )
  const entry = { res, upstream }
  activeSseResponses.add(entry)

  const cleanup = () => {
    activeSseResponses.delete(entry)
    try { upstream.destroy() } catch {}
  }
  upstream.on('error', () => {
    activeSseResponses.delete(entry)
    if (!res.headersSent) res.writeHead(502)
    res.end()
  })
  req.on('close', cleanup)
  res.on('close', cleanup)
  upstream.end()
}

const server = createServer(async (req, res) => {
  try {
    if (!sameLoopbackOrigin(req)) {
      sendJson(res, 403, { error: 'Forbidden origin' })
      return
    }
    const url = new URL(req.url ?? '/', `http://${req.headers.host ?? `127.0.0.1:${PORT}`}`)
    const pathname = url.pathname

    // Standalone SupaMec Loading Page & Brand Design System Collateral (strict allowlist)
    if (req.method === 'GET' && (pathname === '/loading' || pathname.startsWith('/brand/'))) {
      const rel = pathname === '/loading' ? 'loading-page.html' : pathname.slice('/brand/'.length)
      if (!ALLOWED_BRAND_FILES.has(rel)) {
        sendJson(res, 404, { error: 'Not found' })
        return
      }
      const filePath = join(BRAND_DIR, rel)
      if (!existsSync(filePath)) {
        sendJson(res, 404, { error: 'Brand asset missing' })
        return
      }
      const data = readFileSync(filePath)
      res.writeHead(200, { 'Content-Type': MIME[extname(rel)] ?? 'application/octet-stream', 'Cache-Control': 'no-cache' })
      res.end(data)
      return
    }

    // Static SupaMec PNG & font assets (strict allowlist)
    if (req.method === 'GET' && pathname.startsWith('/assets/')) {
      const name = basename(pathname.slice('/assets/'.length))
      if (!ALLOWED_ASSETS.has(name)) {
        sendJson(res, 404, { error: 'Not found' })
        return
      }
      const filePath = join(ASSET_DIR, name)
      if (!existsSync(filePath)) {
        sendJson(res, 404, { error: 'Asset missing' })
        return
      }
      const data = readFileSync(filePath)
      res.writeHead(200, { 'Content-Type': MIME[extname(name)] ?? 'application/octet-stream', 'Cache-Control': 'public, max-age=3600' })
      res.end(data)
      return
    }

    // Generated 8-bit transparent cutout sprites & APNG animations
    if (req.method === 'GET' && pathname.startsWith('/sprites/')) {
      const name = basename(pathname.slice('/sprites/'.length))
      if (!ALLOWED_SPRITES.has(name)) {
        sendJson(res, 404, { error: 'Not found' })
        return
      }
      const filePath = join(SPRITES_DIR, name)
      if (!existsSync(filePath)) {
        sendJson(res, 404, { error: 'Sprite missing' })
        return
      }
      const data = readFileSync(filePath)
      res.writeHead(200, { 'Content-Type': MIME[extname(name)] ?? 'application/octet-stream', 'Cache-Control': 'no-cache' })
      res.end(data)
      return
    }

    // Static web UI files (Desktop + Mobile Companion)
    if (
      req.method === 'GET' &&
      (pathname === '/' || pathname === '/index.html' ||
       pathname === '/parallel-run' || pathname === '/parallel-run.html' ||
       pathname === '/liquid-glass' || pathname === '/liquid-glass.html' ||
       pathname === '/mobile' || pathname === '/mobile/' || pathname === '/mobile.html' ||
       pathname === '/styles.css' || pathname === '/mobile.css' ||
       pathname === '/app.js' || pathname === '/mobile.js' ||
       pathname === '/runtime-ui.js' || pathname === '/me-ui.js' || pathname === '/theme-engine.js' || pathname === '/i18n.js' ||
       pathname === '/parallel-run.js' || pathname === '/liquid-glass.js')
    ) {
      const rel =
        pathname === '/' ? 'index.html' :
        pathname === '/parallel-run' ? 'parallel-run.html' :
        pathname === '/liquid-glass' ? 'liquid-glass.html' :
        (pathname === '/mobile' || pathname === '/mobile/') ? 'mobile.html' :
        pathname.slice(1)
      const filePath = join(PUBLIC_DIR, rel)
      const data = readFileSync(filePath)
      res.writeHead(200, {
        'Content-Type': MIME[extname(rel)] ?? 'text/plain; charset=utf-8',
        'Cache-Control': 'no-store',
        'Content-Security-Policy': "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; font-src 'self';",
      })
      res.end(data)
      return
    }

    // Aggregated Desk API (includes Opus Q2 Runtime/Session/Turn/Artifact state)
    if (pathname === '/desk/bootstrap' && req.method === 'GET') {
      const bundle = await fetchCoreBundle()
      const snap = buildDeskSnapshot(bundle, overlay)
      const runtime = ensureRuntimeState(bundle, snap)
      const me = buildSuperMePayload(ensureMeState())
      sendJson(res, 200, { ...snap, runtime, me, uiBuildId: SERVER_BOOT_ID })
      return
    }

    // --- Q2 Runtime / Session / Turn / Permission / Spec / PTY endpoints ---
    if (pathname === '/desk/sessions' && req.method === 'POST') {
      const body = await readJsonBody(req)
      const bundle = await fetchCoreBundle()
      const snap = buildDeskSnapshot(bundle, overlay)
      const st = ensureRuntimeState(bundle, snap)
      const runtimeId = String(body.runtimeId ?? '')
      const cwd = String(body.cwd ?? '').trim()
      const prompt = String(body.prompt ?? '').trim()
      const rt = st.runtimes.find(r => r.id === runtimeId)
      if (!rt) { sendJson(res, 404, { error: 'Runtime not found' }); return }
      if (rt.auth === 'offline') { sendJson(res, 409, { error: 'Runtime offline' }); return }
      if (rt.auth === 'login_required') { sendJson(res, 409, { error: 'Runtime requires PTY login' }); return }
      if (!cwd) { sendJson(res, 400, { error: 'cwd is required before creating a Session' }); return }
      if (!prompt) { sendJson(res, 400, { error: 'First prompt is required (zero zombie sessions)' }); return }

      const episodeId = body.episodeId ? String(body.episodeId) : null
      const ep = episodeId ? snap.episodes.find(e => e.id === episodeId) : null
      const specId = body.specId ? String(body.specId) : undefined
      const sandbox: SandboxMode = body.sandbox === 'workspace_write' ? 'workspace_write' : 'read_only'
      const origin = body.origin === 'router' ? 'router' : body.origin === 'agent' ? 'agent' : 'user_dock'
      const sessId = `sess_${randomUUID().slice(0, 8)}`
      const turnId = `turn_${randomUUID().slice(0, 8)}`
      const branch = body.worktreeBranch ? String(body.worktreeBranch).trim() : ''
      const now = Date.now()
      const knowledgeSnapshot = buildKnowledgeSnapshotForEpisode(episodeId, snap)
      const contextRev = episodeId ? (overlay.contextRevs[episodeId] ?? 1) : undefined

      if (!rt.recentCwds.includes(cwd)) rt.recentCwds.unshift(cwd)
      const title = String(body.title ?? '').trim() || (ep ? `${ep.title.split('·').pop()?.trim()} · ${rt.name}` : prompt.slice(0, 24))
      const turn: Turn = {
        id: turnId,
        sessionId: sessId,
        seq: 1,
        prompt,
        contextRev,
        knowledgeSnapshot,
        stale: false,
        status: 'running',
        enforcement: rt.preset === 'codex' && sandbox === 'read_only' ? 'hard' : 'approval',
        steps: [
          {
            at: now,
            ok: true,
            text: episodeId
              ? `已通过 ${rt.channel.toUpperCase()} 创建 Session 与 Turn #1（注入 ${knowledgeSnapshot.length} 条签名知识，rev.${contextRev}）`
              : `已通过 ${rt.channel.toUpperCase()} 创建直连 Session 与 Turn #1（未关联待办事项，knowledgeSnapshot 为空）`,
          },
        ],
        artifacts: [],
        startedAt: now,
      }
      const sess: Session = {
        id: sessId,
        title,
        runtimeId,
        specId,
        episodeId,
        episodeTitle: ep?.title ?? null,
        cwd,
        worktree: branch ? { branch, path: `${cwd.replace(/\/$/, '')}/.worktrees/${branch.replaceAll('/', '-')}` } : undefined,
        nativeSessionId: `${rt.preset === 'claude' ? 'cc' : 'thr'}_${randomUUID().slice(0, 12).replaceAll('-', '')}`,
        status: 'working',
        link: 'attached',
        ptyAttachable: true,
        origin,
        sandbox,
        hubApprovalCache: [],
        turns: [turn],
        ptyLog: [
          { at: now, kind: 'sys', text: `[${rt.channel}] session/new @ ${rt.hostId}:${cwd} (${sandbox})` },
          { at: now, kind: 'in', text: `> ${prompt}` },
        ],
        createdAt: now,
        updatedAt: now,
      }
      st.sessions.unshift(sess)
      st.hubAuditLog.unshift({ id: `aud_${randomUUID().slice(0, 6)}`, at: now, text: `原子创建 ${sess.id} + Turn #1 (${runtimeId}, origin=${origin})` })
      if (episodeId) {
        delete overlay.staleReasons[episodeId]
      }
      executeSimulatedTurn(st, sess, turn, { forceApproval: Boolean(body.triggerApproval) })
      sendJson(res, 200, { ok: true, session: sess })
      return
    }

    const turnMatch = /^\/desk\/sessions\/([^/]+)\/turns$/.exec(pathname)
    if (turnMatch && req.method === 'POST') {
      const body = await readJsonBody(req)
      const bundle = await fetchCoreBundle()
      const snap = buildDeskSnapshot(bundle, overlay)
      const st = ensureRuntimeState(bundle, snap)
      const sess = st.sessions.find(s => s.id === turnMatch[1])
      if (!sess) { sendJson(res, 404, { error: 'Session not found' }); return }
      if (sess.link === 'detached') { sendJson(res, 409, { error: '主机处于 detached 断连态，恢复连接后可发送' }); return }
      if (sess.status === 'lost') { sendJson(res, 409, { error: '进程已确认退出，请先点击 Resume 恢复会话' }); return }
      const prompt = String(body.prompt ?? '').trim()
      if (!prompt) { sendJson(res, 400, { error: 'Empty prompt' }); return }
      const now = Date.now()
      const seq = (sess.turns.at(-1)?.seq ?? 0) + 1
      const knowledgeSnapshot = buildKnowledgeSnapshotForEpisode(sess.episodeId, snap)
      const contextRev = sess.episodeId ? (overlay.contextRevs[sess.episodeId] ?? 1) : undefined
      const turn: Turn = {
        id: `turn_${randomUUID().slice(0, 8)}`,
        sessionId: sess.id,
        seq,
        prompt,
        contextRev,
        knowledgeSnapshot,
        stale: false,
        status: 'running',
        enforcement: sess.sandbox === 'read_only' ? 'hard' : 'approval',
        steps: [
          { at: now, ok: true, text: `发出 Turn #${seq}（锁定 ${knowledgeSnapshot.length} 条签名知识${contextRev ? ` · rev.${contextRev}` : ''}）` },
        ],
        artifacts: [],
        startedAt: now,
      }
      sess.turns.push(turn)
      sess.status = 'working'
      sess.updatedAt = now
      sess.ptyLog.push({ at: now, kind: 'in', text: `> [Turn #${seq}] ${prompt}` })
      if (sess.episodeId) delete overlay.staleReasons[sess.episodeId]
      executeSimulatedTurn(st, sess, turn, { forceApproval: Boolean(body.triggerApproval), isEphemeral: sess.origin === 'agent' })
      sendJson(res, 200, { ok: true, turn })
      return
    }

    const permMatch = /^\/desk\/permissions\/([^/]+)$/.exec(pathname)
    if (permMatch && req.method === 'POST') {
      const body = await readJsonBody(req)
      const decision = String(body.decision ?? '') as 'once' | 'session' | 'reject'
      const note = String(body.note ?? '').trim()
      if (!['once', 'session', 'reject'].includes(decision)) { sendJson(res, 400, { error: 'Invalid decision' }); return }
      if (!runtimeState) { sendJson(res, 404, { error: 'State not initialized' }); return }
      const st = runtimeState
      let targetSess: Session | undefined
      let targetTurn: Turn | undefined
      for (const s of st.sessions) {
        const t = s.turns.find(x => x.permission?.id === permMatch[1])
        if (t) { targetSess = s; targetTurn = t; break }
      }
      if (!targetSess || !targetTurn || !targetTurn.permission) { sendJson(res, 404, { error: 'Permission request not found' }); return }
      if (decision === 'session' && targetSess.origin === 'agent') {
        sendJson(res, 400, { error: '临时子 Agent 仅允许 once 或 reject，禁止 session 级放行' })
        return
      }
      const now = Date.now()
      const p = targetTurn.permission
      p.decision = decision
      p.note = note || undefined
      p.decidedAt = now
      p.downstreamSent = decision === 'reject' ? 'deny' : 'allow_once'
      if (decision === 'session') {
        const key = `${p.tool}:go test`
        if (!targetSess.hubApprovalCache.includes(key)) targetSess.hubApprovalCache.push(key)
        targetTurn.steps.push({ at: now, ok: true, text: '已记录到 Hub 本地会话缓存；向下游 CLI 发送 allow_once（永不发 allow_always）' })
        st.hubAuditLog.unshift({ id: `aud_${randomUUID().slice(0, 6)}`, at: now, text: `审批 ${p.id}: session(Hub缓存) -> 下游 allow_once` })
      } else if (decision === 'once') {
        targetTurn.steps.push({ at: now, ok: true, text: '本人批准「仅本次允许」；向下游 CLI 发送 allow_once' })
        st.hubAuditLog.unshift({ id: `aud_${randomUUID().slice(0, 6)}`, at: now, text: `审批 ${p.id}: once -> 下游 allow_once` })
      } else {
        targetTurn.status = 'interrupted'
        targetTurn.finishedAt = now
        targetTurn.steps.push({ at: now, ok: false, text: `本人已拒绝执行${note ? `（${note}）` : ''}` })
        targetSess.status = 'idle'
        targetSess.updatedAt = now
        targetSess.ptyLog.push({ at: now, kind: 'warn', text: `[acp] permission ${p.id} denied${note ? `: ${note}` : ''}` })
        sendJson(res, 200, { ok: true })
        return
      }
      targetTurn.status = 'running'
      targetSess.status = 'working'
      targetSess.updatedAt = now
      targetSess.ptyLog.push({ at: now, kind: 'ok', text: `[acp] respond_approval ${p.id} -> allow_once (hubCached=${decision === 'session'})` })

      const sessRef = targetSess
      const turnRef = targetTurn
      setTimeout(() => {
        if (turnRef.status !== 'running') return
        const h = makeArtifactHash(`report:${sessRef.id}:${turnRef.id}`)
        turnRef.status = 'completed'
        turnRef.finishedAt = Date.now()
        turnRef.steps.push({ at: Date.now(), ok: true, text: 'PASS · 14/14 竞态单测全绿（0 data race，0.42s）' })
        turnRef.response = '命令已通过并全部绿灯。Diff 与测试报告已附 sha256 校验值，可直接回到待办核对草稿并确认发送。'
        turnRef.artifacts.push({
          id: `art_${randomUUID().slice(0, 8)}`,
          turnId: turnRef.id,
          kind: 'test_report',
          title: 'go test -race 报告',
          summary: '14 passed, 0 failed, 0 race (0.42s)',
          sha256: h,
          uri: `artifact://${sessRef.runtimeId}/${sessRef.id}/race.log`,
          createdAt: Date.now(),
        })
        sessRef.status = 'done'
        sessRef.updatedAt = Date.now()
        sessRef.lastCompletedAt = Date.now()
        sessRef.ptyLog.push({ at: Date.now(), kind: 'ok', text: `ok   pkg/retry  0.421s  (14 tests, -race clean) · sha256=${h}` })
      }, 850)
      sendJson(res, 200, { ok: true, downstreamSent: 'allow_once' })
      return
    }

    const attachMatch = /^\/desk\/sessions\/([^/]+)\/attach$/.exec(pathname)
    if (attachMatch && req.method === 'POST') {
      const body = await readJsonBody(req)
      const bundle = await fetchCoreBundle()
      const snap = buildDeskSnapshot(bundle, overlay)
      const st = ensureRuntimeState(bundle, snap)
      const sess = st.sessions.find(s => s.id === attachMatch[1])
      const ep = snap.episodes.find(e => e.id === String(body.episodeId ?? ''))
      if (!sess || !ep) { sendJson(res, 404, { error: 'Session or Episode not found' }); return }
      sess.episodeId = ep.id
      sess.episodeTitle = ep.title
      const baseRev = overlay.contextRevs[ep.id] ?? 1
      const last = sess.turns.at(-1)
      if (last && last.contextRev === undefined) last.contextRev = baseRev
      sess.updatedAt = Date.now()
      st.hubAuditLog.unshift({ id: `aud_${randomUUID().slice(0, 6)}`, at: Date.now(), text: `Session ${sess.id} 已关联待办事项 ${ep.title} (基线 rev.${baseRev})` })
      sendJson(res, 200, { ok: true })
      return
    }

    const resumeMatch = /^\/desk\/sessions\/([^/]+)\/resume$/.exec(pathname)
    if (resumeMatch && req.method === 'POST') {
      if (!runtimeState) { sendJson(res, 404, { error: 'State not initialized' }); return }
      const sess = runtimeState.sessions.find(s => s.id === resumeMatch[1])
      if (!sess) { sendJson(res, 404, { error: 'Session not found' }); return }
      sess.status = 'idle'
      sess.link = 'attached'
      sess.updatedAt = Date.now()
      sess.ptyLog.push({ at: Date.now(), kind: 'ok', text: `[acp] session/resume ${sess.nativeSessionId} -> attached & ready` })
      runtimeState.hubAuditLog.unshift({ id: `aud_${randomUUID().slice(0, 6)}`, at: Date.now(), text: `已按 ${sess.nativeSessionId} 恢复 ${sess.id}` })
      sendJson(res, 200, { ok: true })
      return
    }

    const linkMatch = /^\/desk\/sessions\/([^/]+)\/link$/.exec(pathname)
    if (linkMatch && req.method === 'POST') {
      const body = await readJsonBody(req)
      if (!runtimeState) { sendJson(res, 404, { error: 'State not initialized' }); return }
      const sess = runtimeState.sessions.find(s => s.id === linkMatch[1])
      if (!sess) { sendJson(res, 404, { error: 'Session not found' }); return }
      sess.link = body.link === 'detached' ? 'detached' : 'attached'
      sess.updatedAt = Date.now()
      sess.ptyLog.push({
        at: Date.now(),
        kind: sess.link === 'detached' ? 'warn' : 'ok',
        text: sess.link === 'detached'
          ? `[ssh] 隧道闪断 link=detached（远端 systemd --user 进程保活，最后已知 status=${sess.status}）`
          : `[ssh] 隧道已重连 link=attached（保留原 status=${sess.status}）`,
      })
      sendJson(res, 200, { ok: true, link: sess.link })
      return
    }

    const otpMatch = /^\/desk\/sessions\/([^/]+)\/otp$/.exec(pathname)
    if (otpMatch && req.method === 'POST') {
      if (!runtimeState) { sendJson(res, 404, { error: 'State not initialized' }); return }
      const sess = runtimeState.sessions.find(s => s.id === otpMatch[1])
      if (!sess) { sendJson(res, 404, { error: 'Session not found' }); return }
      sess.ptyNeedsOtp = true
      sess.status = 'blocked'
      sess.updatedAt = Date.now()
      sess.ptyLog.push({ at: Date.now(), kind: 'warn', text: 'fatal: internal Go proxy requires SSO re-auth. Run `sso-login` or enter 6-digit OTP:' })
      sendJson(res, 200, { ok: true })
      return
    }

    const dcMatch = /^\/desk\/sessions\/([^/]+)\/diff-comment$/.exec(pathname)
    if (dcMatch && req.method === 'POST') {
      const body = await readJsonBody(req)
      if (!runtimeState) { sendJson(res, 404, { error: 'State not initialized' }); return }
      const sess = runtimeState.sessions.find(s => s.id === dcMatch[1])
      const turn = sess?.turns.find(t => t.diffLines?.length)
      const text = String(body.text ?? '').trim()
      const line = Number(body.line ?? 0)
      if (!sess || !turn || !text) { sendJson(res, 400, { error: 'Invalid diff comment' }); return }
      turn.diffComments = turn.diffComments ?? []
      turn.diffComments.push({ id: `dc_${randomUUID().slice(0, 6)}`, line, text, at: Date.now() })
      sendJson(res, 200, { ok: true })
      return
    }

    const ephMatch = /^\/desk\/sessions\/([^/]+)\/ephemeral$/.exec(pathname)
    if (ephMatch && req.method === 'POST') {
      const body = await readJsonBody(req)
      const bundle = await fetchCoreBundle()
      const snap = buildDeskSnapshot(bundle, overlay)
      const st = ensureRuntimeState(bundle, snap)
      const parent = st.sessions.find(s => s.id === ephMatch[1])
      if (!parent) { sendJson(res, 404, { error: 'Parent session not found' }); return }
      const roleName = String(body.name ?? 'retry-race-auditor').trim()
      const instructions = String(body.instructions ?? '仅只读扫描并发竞态与 context 泄漏，严禁修改文件或二次派生子 Agent。').trim()
      const specId = `eph_${randomUUID().slice(0, 8)}`
      const now = Date.now()
      st.specs.push({
        id: specId,
        kind: 'ephemeral',
        name: roleName,
        summary: `临时子 Agent（源自 ${parent.title.slice(0, 16)}）`,
        instructions,
        defaultRuntime: parent.runtimeId,
        sandbox: 'read_only',
        parentSessionId: parent.id,
        allowNestedSpawn: false,
        createdAt: now,
      })
      const childId = `sess_sub_${randomUUID().slice(0, 6)}`
      const turnId = `turn_sub_${randomUUID().slice(0, 6)}`
      const turn: Turn = {
        id: turnId,
        sessionId: childId,
        seq: 1,
        prompt: `define_agent(${roleName}) · ${instructions}`,
        contextRev: parent.episodeId ? (overlay.contextRevs[parent.episodeId] ?? 1) : undefined,
        knowledgeSnapshot: buildKnowledgeSnapshotForEpisode(parent.episodeId, snap),
        stale: false,
        status: 'running',
        enforcement: 'hard',
        steps: [
          { at: now, ok: true, text: `已动态定义 ephemeral AgentSpec「${roleName}」（同 Runtime ${parent.runtimeId} · 只读沙箱 · allow_nested_spawn=false）` },
        ],
        artifacts: [],
        startedAt: now,
      }
      const child: Session = {
        id: childId,
        title: `${roleName}（临时子 Agent）`,
        runtimeId: parent.runtimeId,
        specId,
        episodeId: parent.episodeId,
        episodeTitle: parent.episodeTitle,
        cwd: parent.cwd,
        worktree: parent.worktree,
        nativeSessionId: `sub_${randomUUID().slice(0, 10)}`,
        status: 'working',
        link: 'attached',
        ptyAttachable: false,
        origin: 'agent',
        sandbox: 'read_only',
        parentSessionId: parent.id,
        hubApprovalCache: [],
        turns: [turn],
        ptyLog: [{ at: now, kind: 'sys', text: `[define_agent] ${roleName} (read_only, allow_nested_spawn=false)` }],
        createdAt: now,
        updatedAt: now,
      }
      st.sessions.unshift(child)
      st.hubAuditLog.unshift({ id: `aud_${randomUUID().slice(0, 6)}`, at: now, text: `实时生成 ephemeral 子 Agent ${roleName} (${child.id})` })
      executeSimulatedTurn(st, child, turn, { forceApproval: Boolean(body.triggerApproval), isEphemeral: true })
      sendJson(res, 200, { ok: true, session: child, specId })
      return
    }

    if (pathname === '/desk/specs/promote' && req.method === 'POST') {
      const body = await readJsonBody(req)
      if (!runtimeState) { sendJson(res, 404, { error: 'State not initialized' }); return }
      const spec = runtimeState.specs.find(s => s.id === String(body.specId ?? '') && s.kind === 'ephemeral')
      if (!spec || spec.kind !== 'ephemeral') { sendJson(res, 404, { error: 'Ephemeral spec not found' }); return }
      if (spec.promotedToSpecId) { sendJson(res, 200, { ok: true, id: spec.promotedToSpecId }); return }
      const slug = spec.name.toLowerCase().replace(/[^a-z0-9-]+/g, '-') || 'custom-agent'
      const newId = `spec_${randomUUID().slice(0, 6)}`
      spec.promotedToSpecId = newId
      const promoted: AgentSpec = {
        id: newId,
        kind: 'configured',
        name: spec.name,
        summary: `由临时子 Agent 固化（${slug}.md）`,
        instructions: spec.instructions,
        sourcePath: `.superagent/agents/${slug}.md`,
        defaultRuntime: spec.defaultRuntime,
        sandbox: 'read_only',
        skills: [],
        promotedFromSessionId: spec.parentSessionId,
        createdAt: Date.now(),
      }
      runtimeState.specs.unshift(promoted)
      runtimeState.hubAuditLog.unshift({ id: `aud_${randomUUID().slice(0, 6)}`, at: Date.now(), text: `已将临时 Agent「${spec.name}」固化为 .superagent/agents/${slug}.md` })
      sendJson(res, 200, { ok: true, spec: promoted })
      return
    }

    if (pathname === '/desk/specs' && req.method === 'POST') {
      const body = await readJsonBody(req)
      if (!runtimeState) { sendJson(res, 404, { error: 'State not initialized' }); return }
      const name = String(body.name ?? '').trim()
      const instructions = String(body.instructions ?? '').trim()
      if (!name || !instructions) { sendJson(res, 400, { error: 'Name and instructions required' }); return }
      const slug = name.toLowerCase().replace(/[^a-z0-9-]+/g, '-') || 'agent'
      const spec: AgentSpec = {
        id: `spec_${randomUUID().slice(0, 6)}`,
        kind: 'configured',
        name,
        summary: String(body.summary ?? '').trim() || '用户自定义 AgentSpec',
        instructions,
        sourcePath: body.scope === 'repo' ? `.superagent/agents/${slug}.md` : `~/.superagent/agents/${slug}.md`,
        defaultRuntime: body.defaultRuntime ? String(body.defaultRuntime) : 'local:codex',
        sandbox: body.sandbox === 'workspace_write' ? 'workspace_write' : 'read_only',
        skills: [],
        createdAt: Date.now(),
      }
      runtimeState.specs.unshift(spec)
      sendJson(res, 200, { ok: true, spec })
      return
    }

    if (pathname === '/desk/runtimes' && req.method === 'POST') {
      const body = await readJsonBody(req)
      if (!runtimeState) { sendJson(res, 404, { error: 'State not initialized' }); return }
      if (body.action === 'scan_demo') {
        runtimeState.recentScanHit = true
        sendJson(res, 200, { ok: true })
        return
      }
      if (body.action === 'add_demo_host') {
        if (!runtimeState.hosts.some(h => h.id === 'sh01')) {
          runtimeState.hosts.push({
            id: 'sh01',
            label: 'devbox-sh-01',
            shortLabel: 'sh01',
            kind: 'ssh',
            address: 'ssh://devbox-sh-01.internal',
            online: true,
            latencyMs: 28,
            nodeVersion: 'v0.1.0-linux-x86_64',
            daemon: 'systemd --user · SSH 反向隧道',
            sandboxBackend: 'bubblewrap + Landlock',
          })
          runtimeState.runtimes.push({
            id: 'sh01:codex',
            hostId: 'sh01',
            cli: 'codex',
            preset: 'codex',
            name: 'Codex',
            version: '0.172.0',
            binaryPath: '/opt/dev/bin/codex',
            channel: 'acp',
            auth: 'ok',
            hasSprite: true,
            order: 0,
            capabilities: runtimeState.runtimes[0]!.capabilities,
            recentCwds: ['/srv/repos/ml-serving'],
          })
        }
        runtimeState.recentScanHit = false
        sendJson(res, 200, { ok: true })
        return
      }
      const hostId = String(body.hostId ?? 'local')
      const cli = String(body.cli ?? 'custom-cli').trim().toLowerCase()
      const name = String(body.name ?? cli).trim()
      const id = `${hostId}:${cli}`
      if (runtimeState.runtimes.some(r => r.id === id)) {
        const existing = runtimeState.runtimes.find(r => r.id === id)!
        existing.hidden = false
        sendJson(res, 200, { ok: true, runtime: existing })
        return
      }
      const siblingCount = runtimeState.runtimes.filter(r => r.hostId === hostId).length
      const preset = cli === 'codex' || cli === 'claude' || cli === 'opencode' ? cli : 'custom'
      runtimeState.runtimes.push({
        id,
        hostId,
        cli,
        preset,
        name,
        version: String(body.version ?? '0.9.0'),
        binaryPath: String(body.binaryPath ?? `/usr/local/bin/${cli}`),
        channel: body.channel === 'pty' ? 'pty' : 'acp',
        auth: 'ok',
        hasSprite: preset === 'codex' || preset === 'claude',
        order: siblingCount,
        capabilities: [
          { key: 'permission', label: '命令审批', enforcement: 'approval', note: 'Hub 托管 session 缓存，下游恒发 allow_once' },
        ],
        recentCwds: [hostId === 'local' ? '~/workspace' : '/srv/repos'],
      })
      runtimeState.recentScanHit = false
      sendJson(res, 200, { ok: true })
      return
    }

    if (pathname === '/desk/runtimes/reorder' && req.method === 'POST') {
      const body = await readJsonBody(req)
      if (!runtimeState) { sendJson(res, 404, { error: 'State not initialized' }); return }
      const hostId = String(body.hostId ?? '')
      const ids = Array.isArray(body.ids) ? body.ids.map(String) : []
      ids.forEach((id, idx) => {
        const rt = runtimeState!.runtimes.find(r => r.id === id && r.hostId === hostId)
        if (rt) rt.order = idx
      })
      sendJson(res, 200, { ok: true })
      return
    }

    const rtToggleMatch = /^\/desk\/runtimes\/([^/]+)\/toggle$/.exec(pathname)
    if (rtToggleMatch && req.method === 'POST') {
      const body = await readJsonBody(req)
      if (!runtimeState) { sendJson(res, 404, { error: 'State not initialized' }); return }
      const rtId = decodeURIComponent(rtToggleMatch[1]!)
      const rt = runtimeState.runtimes.find(r => r.id === rtId)
      if (!rt) { sendJson(res, 404, { error: 'Runtime not found' }); return }
      if (typeof body.hidden === 'boolean') rt.hidden = body.hidden
      if (body.auth === 'ok' || body.auth === 'login_required' || body.auth === 'offline') {
        rt.auth = body.auth
        if (body.auth === 'ok') rt.channel = 'acp'
      }
      if (body.hostLink === 'detached' || body.hostLink === 'attached') {
        for (const s of runtimeState.sessions) {
          if (s.runtimeId === rt.id) s.link = body.hostLink
        }
      }
      sendJson(res, 200, { ok: true, runtime: rt })
      return
    }

    if (pathname === '/desk/pty/exec' && req.method === 'POST') {
      const body = await readJsonBody(req)
      if (!runtimeState) { sendJson(res, 404, { error: 'State not initialized' }); return }
      const cmd = String(body.cmd ?? '').trim()
      const sessionId = body.sessionId ? String(body.sessionId) : null
      const runtimeId = body.runtimeId ? String(body.runtimeId) : null
      const now = Date.now()
      const lines: Array<{ at: number; kind: 'sys' | 'in' | 'out' | 'warn' | 'ok'; text: string }> = [
        { at: now, kind: 'in', text: `$ ${cmd}` },
      ]
      let unlockedRuntime = false
      let clearedOtp = false

      if (cmd === 'help') {
        lines.push({ at: now, kind: 'out', text: '可用演示命令: sso-login | 123456 (OTP) | git status | ls | whoami | go test | clear' })
      } else if (cmd === 'sso-login' || /^\d{6}$/.test(cmd)) {
        if (runtimeId) {
          const rt = runtimeState.runtimes.find(r => r.id === runtimeId)
          if (rt && rt.auth === 'login_required') {
            rt.auth = 'ok'
            rt.channel = 'acp'
            rt.authHint = undefined
            unlockedRuntime = true
            lines.push({ at: now, kind: 'ok', text: `✓ SSO 令牌已刷新 (${rt.id}) · 通道已自动恢复为 ACP 就绪态` })
            runtimeState.hubAuditLog.unshift({ id: `aud_${randomUUID().slice(0, 6)}`, at: now, text: `PTY 登录成功：${rt.id} 恢复就绪 (ACP)` })
          }
        }
        if (sessionId) {
          const s = runtimeState.sessions.find(x => x.id === sessionId)
          if (s && s.ptyNeedsOtp) {
            s.ptyNeedsOtp = false
            const hasPendingPerm = s.turns.some(t => t.status === 'blocked' && t.permission && !t.permission.decision)
            s.status = hasPendingPerm ? 'blocked' : 'idle'
            clearedOtp = true
            lines.push({ at: now, kind: 'ok', text: '✓ OTP 验证通过，已交还控制权给 Agent（零丢上下文、零重启进程）' })
          } else if (!unlockedRuntime) {
            lines.push({ at: now, kind: 'ok', text: '✓ 当前 SSO 会话有效（有效期剩余 11h 42m）' })
          }
        }
      } else if (cmd === 'git status') {
        lines.push({ at: now, kind: 'out', text: 'On branch wt/mr-17-retry\nChanges not staged for commit:\n  modified:   pkg/retry/client.go\n  modified:   pkg/retry/client_test.go' })
      } else if (cmd === 'ls') {
        lines.push({ at: now, kind: 'out', text: 'go.mod  go.sum  cmd/  pkg/retry/  AGENTS.md  .superagent/' })
      } else if (cmd === 'whoami') {
        lines.push({ at: now, kind: 'out', text: runtimeId?.startsWith('bj02') ? 'dev@devbox-bj-02 (systemd --user)' : 'bytedance@macbook-pro (local)' })
      } else if (cmd.startsWith('go test')) {
        lines.push({ at: now, kind: 'ok', text: 'ok   github.com/demo/backend-core/pkg/retry  0.418s' })
      } else {
        lines.push({ at: now, kind: 'out', text: `[pty-sim] executed: ${cmd} (exit 0)` })
      }

      if (sessionId) {
        const s = runtimeState.sessions.find(x => x.id === sessionId)
        if (s) {
          if (cmd === 'clear') s.ptyLog = [{ at: now, kind: 'sys', text: '[screen cleared]' }]
          else s.ptyLog.push(...lines)
        }
      }
      sendJson(res, 200, { ok: true, lines, unlockedRuntime, clearedOtp })
      return
    }

    if (pathname === '/desk/jobs/dispatch' && req.method === 'POST') {
      const body = await readJsonBody(req)
      const agent = body.agent as WorkerId
      const episodeId = String(body.episodeId ?? '')
      const episodeTitle = String(body.episodeTitle ?? episodeId)
      if (!['codex', 'claude', 'manus'].includes(agent) || !episodeId) {
        sendJson(res, 400, { error: 'Invalid agent or episodeId' })
        return
      }
      startSimulatedJob(agent, episodeId, episodeTitle)
      sendJson(res, 200, { ok: true, job: overlay.jobs[episodeId] })
      return
    }

    if (pathname === '/desk/watches' && req.method === 'POST') {
      const body = await readJsonBody(req)
      const from = String(body.from ?? '')
      const to = String(body.to ?? '')
      const kind = body.kind === 'solid' ? 'solid' : 'watch'
      if (!from || !to || from === to) {
        sendJson(res, 400, { error: 'Invalid watch link' })
        return
      }
      overlay.watchLinks = overlay.watchLinks.filter(w => !(w.from === from && w.to === to))
      overlay.watchLinks.push({
        id: `wl_${randomUUID().slice(0, 8)}`,
        from,
        to,
        kind,
        label: kind === 'watch' ? 'Watch · 前置完结后唤醒' : '已确认 · 同属发布窗',
      })
      sendJson(res, 200, { ok: true })
      return
    }

    if (pathname === '/desk/watches/remove' && req.method === 'POST') {
      const body = await readJsonBody(req)
      const to = String(body.to ?? '')
      const edgeId = String(body.edgeId ?? '')
      if (to) overlay.watchLinks = overlay.watchLinks.filter(w => w.to !== to)
      if (edgeId) overlay.dismissedEdges.push(edgeId)
      sendJson(res, 200, { ok: true })
      return
    }

    if (pathname === '/desk/edges/confirm' && req.method === 'POST') {
      const body = await readJsonBody(req)
      const edgeId = String(body.edgeId ?? '')
      if (!edgeId) { sendJson(res, 400, { error: 'Missing edgeId' }); return }
      overlay.confirmedEdges[edgeId] = '已确认 · 同属发布窗'
      sendJson(res, 200, { ok: true })
      return
    }

    if (pathname === '/desk/episodes/merge' && req.method === 'POST') {
      const body = await readJsonBody(req)
      const srcId = String(body.srcId ?? '')
      const dstId = String(body.dstId ?? '')
      if (!srcId || !dstId || srcId === dstId) { sendJson(res, 400, { error: 'Invalid merge' }); return }
      overlay.merges.push({ srcId, dstId })
      sendJson(res, 200, { ok: true })
      return
    }

    if (pathname === '/desk/episodes/unmerge' && req.method === 'POST') {
      const body = await readJsonBody(req)
      const dstId = String(body.dstId ?? '')
      overlay.merges = overlay.merges.filter(m => m.dstId !== dstId)
      sendJson(res, 200, { ok: true })
      return
    }

    if (pathname === '/desk/draft' && req.method === 'POST') {
      const body = await readJsonBody(req)
      const episodeId = String(body.episodeId ?? '')
      if (body.text === null) delete overlay.customDrafts[episodeId]
      else overlay.customDrafts[episodeId] = String(body.text ?? '')
      if (body.feedback) overlay.feedback[episodeId] = String(body.feedback)
      else if (body.text === null) delete overlay.feedback[episodeId]
      sendJson(res, 200, { ok: true })
      return
    }

    if (pathname === '/desk/outbound/stop' && req.method === 'POST') {
      const body = await readJsonBody(req)
      overlay.frozen = Boolean(body.frozen)
      sendJson(res, 200, { ok: true, frozen: overlay.frozen })
      return
    }

    if (pathname === '/desk/outbound/approve' && req.method === 'POST') {
      if (overlay.frozen) {
        sendJson(res, 409, { error: 'Outbound frozen by Stop' })
        return
      }
      const body = await readJsonBody(req)
      const episodeId = String(body.episodeId ?? '')
      if (overlay.staleReasons[episodeId]) {
        sendJson(res, 409, { error: 'Context stale; rerun worker first' })
        return
      }
      const key = String(body.idempotencyKey || randomUUID())
      const existing = overlay.walReceipts.find(w => w.idempotencyKey === key)
      if (existing) { sendJson(res, 200, { ok: true, receipt: existing }); return }
      const receipt = {
        id: `wal_${randomUUID().slice(0, 8)}`,
        idempotencyKey: key,
        episodeId,
        targetLabel: String(body.targetLabel ?? ''),
        text: String(body.text ?? ''),
        recordedAt: Date.now(),
        mode: 'simulated-wal' as const,
      }
      overlay.walReceipts.unshift(receipt)
      sendJson(res, 200, { ok: true, receipt })
      return
    }

    if (pathname === '/desk/outbound/reopen' && req.method === 'POST') {
      const body = await readJsonBody(req)
      const episodeId = String(body.episodeId ?? '')
      overlay.walReceipts = overlay.walReceipts.filter(w => w.episodeId !== episodeId)
      sendJson(res, 200, { ok: true })
      return
    }

    if (pathname === '/desk/editions/read' && req.method === 'POST') {
      const body = await readJsonBody(req)
      const id = String(body.id ?? '')
      overlay.readIssues[id] = Boolean(body.read)
      sendJson(res, 200, { ok: true })
      return
    }

    if (pathname === '/desk/editions/defer' && req.method === 'POST') {
      const body = await readJsonBody(req)
      const title = String(body.title ?? '')
      if (title && !overlay.deferredToEvening.includes(title)) overlay.deferredToEvening.push(title)
      sendJson(res, 200, { ok: true })
      return
    }

    if (pathname === '/desk/simulate/incoming' && req.method === 'POST') {
      const bundle = await fetchCoreBundle()
      const snap = buildDeskSnapshot(bundle, overlay)
      const target =
        snap.episodes.find(e => e.systemOfRecord === 'chat' && e.status === 'pending') ??
        snap.episodes.find(e => e.status === 'pending') ??
        snap.episodes[0]
      if (!target) { sendJson(res, 404, { error: 'No episode available' }); return }
      const nextRev = (overlay.contextRevs[target.id] ?? 1) + 1
      overlay.contextRevs[target.id] = nextRev
      const text = `等等，我刚换了新版数据表链接 v${nextRev}，指标请按这版核对！`
      overlay.simulatedMessages.push({
        id: `sim_${randomUUID().slice(0, 8)}`,
        roomId: target.roomId ?? 'oc_demo_lin',
        episodeId: target.id,
        author: target.person,
        text,
        at: Date.now(),
      })
      overlay.staleReasons[target.id] = `感知层捕获 ${target.person} 新消息（rev.${nextRev}）。为避免基于过期前提外发，旧草稿与备料已自动暂停。`
      if (overlay.jobs[target.id]) {
        overlay.jobs[target.id]!.status = 'stale'
      }
      overlay.chiefReplies.push({
        id: `cr_${randomUUID().slice(0, 8)}`,
        own: false,
        at: Date.now(),
        text: `感知保护已触发：${target.person} 发来新版链接 v${nextRev}，已暂停「${target.title}」旧草稿外发，请先重跑核对。`,
        ref: `change/simulated/rev.${nextRev}`,
      })
      sendJson(res, 200, { ok: true, episodeId: target.id, rev: nextRev })
      return
    }

    if (pathname === '/desk/chief/message' && req.method === 'POST') {
      const body = await readJsonBody(req)
      const text = String(body.text ?? '').trim()
      if (!text) { sendJson(res, 400, { error: 'Empty message' }); return }
      overlay.chiefReplies.push({ id: `cu_${randomUUID().slice(0, 8)}`, own: true, at: Date.now(), text })
      const bundle = await fetchCoreBundle()
      const snap = buildDeskSnapshot(bundle, overlay)
      const hourMatch = /(24|48|72|96)\s*小时/.exec(text)
      if (hourMatch) {
        const hours = Number(hourMatch[1])
        const kw = snap.knowledge.find(k => (text.includes('审批') ? k.id.includes('审批') : k.id.includes('聊天'))) ?? snap.knowledge[0]
        if (kw && kw.canEdit) {
          const r = await coreFetchJson<{ version: { id: string; revision: number } }>(
            `/api/knowledge/${encodeURIComponent(kw.id)}/revisions`,
            'POST',
            { requestId: randomUUID(), baseRevision: kw.revision, value: String(hours * 3_600_000) },
          )
          if (r.status === 200) {
            overlay.chiefReplies.push({
              id: `ca_${randomUUID().slice(0, 8)}`,
              own: false,
              at: Date.now(),
              text: `已更新团队约定：「${kw.id}」调整为 ${hours} 小时（第 ${r.data.version.revision} 版），待办回复草稿引用已同步刷新。`,
              ref: `${kw.id}@${r.data.version.revision}`,
            })
            sendJson(res, 200, { ok: true })
            return
          }
        }
      }
      if (/codex|claude|manus|预审|预核/i.test(text)) {
        const agent: WorkerId = /claude|指标/i.test(text) ? 'claude' : /manus|审批/i.test(text) ? 'manus' : 'codex'
        const target = snap.episodes.find(e => e.status === 'pending' && e.suggestedAgent === agent) ?? snap.episodes.find(e => e.status === 'pending')
        if (target) {
          startSimulatedJob(agent, target.id, target.title)
          overlay.chiefReplies.push({
            id: `ca_${randomUUID().slice(0, 8)}`,
            own: false,
            at: Date.now(),
            text: `已向 ${agent.toUpperCase()} 派发「${target.title}」只读备料任务（阶段 1 模拟），完成后自动回填草稿。`,
            ref: target.primaryId.slice(0, 12),
          })
          sendJson(res, 200, { ok: true })
          return
        }
      }
      const matchNotif = bundle.notifications.find(n => (text.includes('801') ? n.reason.includes('APR_801') : text.includes('灰度') ? n.reason.includes('灰度') : true))
      overlay.chiefReplies.push({
        id: `ca_${randomUUID().slice(0, 8)}`,
        own: false,
        at: Date.now(),
        text: matchNotif
          ? `根据 Core 规则 #${matchNotif.decisionId}：${matchNotif.reason}（引用约定 ${matchNotif.knowledgeRefs.join('、') || '无'}）。当前共 ${snap.episodes.filter(e => e.status === 'pending').length} 项待处理。`
          : `当前共 ${snap.episodes.filter(e => e.status === 'pending').length} 项待处理、${snap.episodes.filter(e => e.status === 'done').length} 项今日已完成。`,
        ref: matchNotif ? `decision/${matchNotif.decisionId}` : 'api/ledger',
      })
      sendJson(res, 200, { ok: true })
      return
    }

    // --- Super Agent "我" Asset Hub & Settings Vault endpoints ---
    if (pathname === '/desk/me/identity' && req.method === 'POST') {
      const body = await readJsonBody(req)
      const ms = ensureMeState()
      const p = ms.profile
      const isSafeImgData = (v: unknown): v is string =>
        typeof v === 'string' &&
        v.length <= 140_000 &&
        /^data:image\/(?:png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/.test(v)
      const isSafeHex = (v: unknown): v is string =>
        typeof v === 'string' && /^#[0-9a-fA-F]{6}$/.test(v)

      if (body.reset === true) {
        const fresh = createInitialSuperMeState().profile
        Object.assign(p, fresh, { pauseMemory: p.pauseMemory, lastOrganizedAt: p.lastOrganizedAt })
        ms.filesMd['Identity.md'] = rebuildIdentityMarkdown(p)
        sendJson(res, 200, { ok: true, me: buildSuperMePayload(ms) })
        return
      }
      if (typeof body.name === 'string' && body.name.trim()) p.name = body.name.trim().slice(0, 24)
      if (typeof body.title === 'string' && body.title.trim()) p.title = body.title.trim().slice(0, 32)
      if (typeof body.role === 'string' && body.role.trim()) p.role = body.role.trim().slice(0, 64)
      if (typeof body.rhythm === 'string' && body.rhythm.trim()) p.rhythm = body.rhythm.trim().slice(0, 48)
      if (typeof body.timezone === 'string' && body.timezone.trim()) p.timezone = body.timezone.trim().slice(0, 40)

      if (body.avatarKind === 'mono' || body.avatarKind === 'preset' || body.avatarKind === 'data') {
        if (body.avatarKind === 'data') {
          if (isSafeImgData(body.avatarDataUrl)) {
            p.avatarKind = 'data'
            p.avatarDataUrl = body.avatarDataUrl
          } else if (p.avatarDataUrl) {
            p.avatarKind = 'data'
          } else {
            sendJson(res, 400, { error: '仅支持 PNG/JPEG/WebP 图片（裁切后不超过 140KB）' }); return
          }
        } else if (body.avatarKind === 'preset') {
          const pre = String(body.avatarPreset ?? 'aurora')
          if (pre === 'aurora' || pre === 'mint' || pre === 'dusk' || pre === 'slate') {
            p.avatarPreset = pre
          }
          p.avatarKind = 'preset'
        } else {
          p.avatarKind = 'mono'
        }
      }
      if (typeof body.avatarText === 'string' && body.avatarText.trim()) {
        p.avatarText = [...body.avatarText.trim()].slice(0, 2).join('')
      }
      if (isSafeHex(body.avatarColor)) p.avatarColor = body.avatarColor
      if (body.clearAvatarData === true) delete p.avatarDataUrl

      if (typeof body.assistantName === 'string' && body.assistantName.trim()) {
        p.assistantName = body.assistantName.trim().slice(0, 28)
      }
      if (typeof body.assistantRole === 'string' && body.assistantRole.trim()) {
        p.assistantRole = body.assistantRole.trim().slice(0, 64)
      }
      if (body.assistantAvatarKind === 'asset' || body.assistantAvatarKind === 'data') {
        if (body.assistantAvatarKind === 'data') {
          if (isSafeImgData(body.assistantAvatarDataUrl)) {
            p.assistantAvatarKind = 'data'
            p.assistantAvatarDataUrl = body.assistantAvatarDataUrl
          } else if (p.assistantAvatarDataUrl) {
            p.assistantAvatarKind = 'data'
          } else {
            sendJson(res, 400, { error: '助手头像仅支持 PNG/JPEG/WebP 图片' }); return
          }
        } else {
          p.assistantAvatarKind = 'asset'
        }
      }
      if (typeof body.assistantAvatarAsset === 'string' && ['supamec', 'hermes', 'codex', 'claude', 'manus', 'chatgpt'].includes(body.assistantAvatarAsset)) {
        p.assistantAvatarAsset = body.assistantAvatarAsset as 'supamec' | 'hermes' | 'codex' | 'claude' | 'manus' | 'chatgpt'
      }
      if (body.clearAssistantData === true) delete p.assistantAvatarDataUrl

      ms.filesMd['Identity.md'] = rebuildIdentityMarkdown(p)
      sendJson(res, 200, { ok: true, me: buildSuperMePayload(ms) })
      return
    }

    if (pathname === '/desk/me/pages' && req.method === 'POST') {
      const body = await readJsonBody(req)
      const ms = ensureMeState()
      const action = String(body.action ?? '')
      const now = Date.now()
      if (action === 'pin') {
        const pg = ms.pages.find(x => x.id === String(body.id ?? ''))
        if (!pg) { sendJson(res, 404, { error: 'Page not found' }); return }
        pg.pinned = !pg.pinned
      } else if (action === 'refresh') {
        const pg = ms.pages.find(x => x.id === String(body.id ?? ''))
        if (!pg) { sendJson(res, 404, { error: 'Page not found' }); return }
        pg.updatedAt = now
      } else if (action === 'create') {
        const prompt = String(body.prompt ?? '').trim().slice(0, 140)
        if (!prompt) { sendJson(res, 400, { error: 'Prompt required' }); return }
        const title = String(body.title ?? '').trim().slice(0, 48) || prompt.slice(0, 18)
        const page = {
          id: `page_${randomUUID().slice(0, 6)}`,
          title,
          subtitle: `由 ${ms.profile.assistantName || 'Mec'} 动态生成 · 自动同步`,
          kind: 'custom' as const,
          pinned: true,
          autoRefresh: '每日 09:00 及相关事项变化时刷新',
          updatedAt: now,
          summary: `根据指令「${prompt}」装配的持续追踪页。后续变更将直接刷新本页，不再刷屏聊天记录。`,
          sections: [
            {
              heading: '初始追踪要点',
              bullets: [
                '已关联本机 Core 实时事项与相关飞书会话记录。',
                '已绑定 devbox-bj-02 与本机活跃 CLI 产物快照。',
                '可在「自动化」中为本页设置定时或事件刷新频率。',
              ],
            },
          ],
          sourceLabel: `${ms.profile.assistantName || 'Mec'} · 动态装配`,
        }
        ms.pages.unshift(page)
        sendJson(res, 200, { ok: true, page, me: buildSuperMePayload(ms) })
        return
      } else if (action === 'delete') {
        ms.pages = ms.pages.filter(x => x.id !== String(body.id ?? ''))
      } else {
        sendJson(res, 400, { error: 'Unknown page action' }); return
      }
      sendJson(res, 200, { ok: true, me: buildSuperMePayload(ms) })
      return
    }

    if (pathname === '/desk/me/files' && req.method === 'POST') {
      const body = await readJsonBody(req)
      const ms = ensureMeState()
      const action = String(body.action ?? '')
      if (action === 'add') {
        const name = String(body.name ?? '').trim().slice(0, 64)
        const preview = String(body.preview ?? '').trim().slice(0, 1500)
        if (!name) { sendJson(res, 400, { error: 'File name required' }); return }
        const folder = String(body.folder ?? '').trim().slice(0, 24) || '我的资料'
        const kb = Math.max(0.4, Buffer.byteLength(preview || name, 'utf8') / 1024).toFixed(1)
        ms.files.unshift({
          id: `file_${randomUUID().slice(0, 6)}`,
          name,
          folder,
          kind: name.endsWith('.csv') ? 'data' : 'note',
          sizeLabel: `${kb} KB`,
          host: '本机共享区',
          updatedAt: Date.now(),
          preview: preview || `# ${name}\n\n（空文档）`,
        })
      } else if (action === 'delete') {
        ms.files = ms.files.filter(x => x.id !== String(body.id ?? ''))
      } else {
        sendJson(res, 400, { error: 'Unknown file action' }); return
      }
      sendJson(res, 200, { ok: true, me: buildSuperMePayload(ms) })
      return
    }

    if (pathname === '/desk/me/routines' && req.method === 'POST') {
      const body = await readJsonBody(req)
      const ms = ensureMeState()
      const action = String(body.action ?? '')
      const now = Date.now()
      if (action === 'toggle') {
        const r = ms.routines.find(x => x.id === String(body.id ?? ''))
        if (r) r.enabled = !r.enabled
      } else if (action === 'run') {
        const r = ms.routines.find(x => x.id === String(body.id ?? ''))
        if (!r) { sendJson(res, 404, { error: 'Routine not found' }); return }
        const dur = 640 + Math.floor(Math.random() * 620)
        const runLog = {
          id: `rr_${randomUUID().slice(0, 6)}`,
          at: now,
          durationMs: dur,
          status: 'ok' as const,
          summary: `手动试跑完成（${(dur / 1000).toFixed(2)}s）· 命中 ${r.dryRunSample.matched} 项，已在独立子线程只读执行`,
        }
        r.runs.unshift(runLog)
        if (r.id === 'rt_release_page') {
          const pg = ms.pages.find(p => p.id === 'page_release_a')
          if (pg) pg.updatedAt = now
        }
        runtimeState?.hubAuditLog.unshift({ id: `aud_${randomUUID().slice(0, 6)}`, at: now, text: `Routine「${r.name}」手动试跑完成（${r.runtimeId}）` })
        sendJson(res, 200, { ok: true, run: runLog, me: buildSuperMePayload(ms) })
        return
      } else if (action === 'create') {
        const name = String(body.name ?? '').trim().slice(0, 48)
        const instruction = String(body.instruction ?? '').trim().slice(0, 300)
        if (!name || !instruction) { sendJson(res, 400, { error: 'Name and instruction required' }); return }
        const triggerKind = body.triggerKind === 'event' ? 'event' as const : 'schedule' as const
        const triggerLabel = String(body.triggerLabel ?? '').trim().slice(0, 40) || (triggerKind === 'schedule' ? '工作日 09:00' : '事件 · 飞书提及我')
        const runtimeId = String(body.runtimeId ?? 'local:claude')
        ms.routines.unshift({
          id: `rt_${randomUUID().slice(0, 6)}`,
          name,
          triggerKind,
          triggerLabel,
          runtimeId,
          enabled: true,
          description: instruction.slice(0, 80),
          instruction,
          dryRunSample: {
            scanned: 22,
            matched: 3,
            examples: ['过去 7 天共匹配 3 条高相关事件', '默认在独立子线程只读执行，不触发真实外发'],
          },
          runs: [],
        })
      } else if (action === 'delete') {
        ms.routines = ms.routines.filter(x => x.id !== String(body.id ?? ''))
      } else {
        sendJson(res, 400, { error: 'Unknown routine action' }); return
      }
      sendJson(res, 200, { ok: true, me: buildSuperMePayload(ms) })
      return
    }

    if (pathname === '/desk/me/skills' && req.method === 'POST') {
      const body = await readJsonBody(req)
      const ms = ensureMeState()
      const action = String(body.action ?? '')
      if (action === 'toggle') {
        const sk = ms.skills.find(x => x.id === String(body.id ?? ''))
        if (sk) sk.enabled = !sk.enabled
      } else if (action === 'save') {
        const sk = ms.skills.find(x => x.id === String(body.id ?? ''))
        if (!sk) { sendJson(res, 404, { error: 'Skill not found' }); return }
        const md = String(body.markdown ?? '').trim()
        if (md) sk.markdown = md
      } else if (action === 'create') {
        const rawCmd = String(body.command ?? '').trim().replace(/^\/+/, '').slice(0, 28)
        const name = String(body.name ?? '').trim().slice(0, 48)
        const summary = String(body.summary ?? '').trim().slice(0, 120)
        if (!rawCmd || !name) { sendJson(res, 400, { error: 'Command and name required' }); return }
        const command = `/${rawCmd}`
        const source = String(body.source ?? '手动创建 · SKILL.md')
        const markdown = String(body.markdown ?? '').trim() || `# ${command}\n\n## 目标\n${summary || name}\n\n## 步骤\n1. 读取上下文与关联事项。\n2. 在隔离环境中只读核验。\n3. 输出结构化结论与下一步建议。`
        ms.skills.unshift({
          id: `sk_${randomUUID().slice(0, 6)}`,
          command,
          name,
          summary: summary || name,
          enabled: true,
          usageCount: 1,
          source,
          markdown,
        })
      } else if (action === 'delete') {
        ms.skills = ms.skills.filter(x => x.id !== String(body.id ?? ''))
      } else {
        sendJson(res, 400, { error: 'Unknown skill action' }); return
      }
      sendJson(res, 200, { ok: true, me: buildSuperMePayload(ms) })
      return
    }

    if (pathname === '/desk/me/connectors' && req.method === 'POST') {
      const body = await readJsonBody(req)
      const ms = ensureMeState()
      const conn = ms.connectors.find(x => x.id === String(body.id ?? ''))
      if (!conn) { sendJson(res, 404, { error: 'Connector not found' }); return }
      const lvl = String(body.level ?? '') as ConnectorLevel
      if (!['off', 'read', 'interact'].includes(lvl)) { sendJson(res, 400, { error: 'Invalid level' }); return }
      const rank: Record<ConnectorLevel, number> = { off: 0, read: 1, interact: 2 }
      if (rank[lvl] > rank[conn.maxLevel]) {
        sendJson(res, 409, { error: conn.lockReason || '该连接器权限上限已锁定' })
        return
      }
      conn.level = lvl
      conn.statusText =
        lvl === 'off' ? '已关闭' :
        lvl === 'read' ? (conn.maxLevel === 'read' ? '只读锁定' : '只读已连接') :
        '可交互 · 受门禁保护'
      runtimeState?.hubAuditLog.unshift({
        id: `aud_${randomUUID().slice(0, 6)}`,
        at: Date.now(),
        text: `连接器「${conn.name}」权限调整为 ${lvl}`,
      })
      sendJson(res, 200, { ok: true, me: buildSuperMePayload(ms) })
      return
    }

    if (pathname === '/desk/me/memory' && req.method === 'POST') {
      const body = await readJsonBody(req)
      const ms = ensureMeState()
      const action = String(body.action ?? '')
      const now = Date.now()
      const validSec = (s: unknown): MemorySentence['section'] => (s === 'rhythm' || s === 'style' ? s : 'focus')
      if (action === 'pause') {
        ms.profile.pauseMemory = Boolean(body.paused)
      } else if (action === 'add') {
        const text = String(body.text ?? '').trim().slice(0, 240)
        if (!text) { sendJson(res, 400, { error: 'Memory text required' }); return }
        // Support natural conversational "忘掉 xxx" detection!
        const forgetMatch = /^(?:忘掉|忘记|删除记忆)[：:\s]*(.+)$/.exec(text)
        if (forgetMatch) {
          const kw = forgetMatch[1]!.trim().toLowerCase()
          const hit = ms.memorySentences.find(s => s.text.toLowerCase().includes(kw))
          if (hit) {
            ms.memorySentences = ms.memorySentences.filter(s => s.id !== hit.id)
            ms.filesMd['Memory.md'] = rebuildMemoryMarkdown(ms.memorySentences)
            sendJson(res, 200, { ok: true, forgot: hit, me: buildSuperMePayload(ms) })
            return
          }
        }
        const cleaned = text.replace(/^(?:记住|请记住)[：:\s]*/, '')
        const inferred: MemorySentence['section'] =
          /时段|每天|每周|作息|开发机|时区|早报|晚报/.test(cleaned) ? 'rhythm' :
          /语气|风格|简洁|回复|周报|不要|避免|称呼|偏好|习惯/.test(cleaned) ? 'style' :
          validSec(body.section)
        const item: MemorySentence = {
          id: `ms_${randomUUID().slice(0, 6)}`,
          section: inferred,
          text: cleaned.endsWith('。') ? cleaned : `${cleaned}。`,
          source: '刚刚通过指令记住',
          updatedAt: now,
        }
        ms.memorySentences.push(item)
        ms.filesMd['Memory.md'] = rebuildMemoryMarkdown(ms.memorySentences)
        sendJson(res, 200, { ok: true, added: item, me: buildSuperMePayload(ms) })
        return
      } else if (action === 'edit') {
        const s = ms.memorySentences.find(x => x.id === String(body.id ?? ''))
        if (!s) { sendJson(res, 404, { error: 'Sentence not found' }); return }
        const text = String(body.text ?? '').trim().slice(0, 240)
        if (!text) { sendJson(res, 400, { error: 'Text required' }); return }
        s.text = text
        s.source = '手动修改'
        s.updatedAt = now
        ms.filesMd['Memory.md'] = rebuildMemoryMarkdown(ms.memorySentences)
      } else if (action === 'delete') {
        const id = String(body.id ?? '')
        const removed = ms.memorySentences.find(x => x.id === id)
        ms.memorySentences = ms.memorySentences.filter(x => x.id !== id)
        ms.filesMd['Memory.md'] = rebuildMemoryMarkdown(ms.memorySentences)
        sendJson(res, 200, { ok: true, removed, me: buildSuperMePayload(ms) })
        return
      } else if (action === 'restore') {
        const raw = body.item as Record<string, unknown> | undefined
        if (raw?.id && raw?.text && !ms.memorySentences.some(x => x.id === String(raw.id))) {
          ms.memorySentences.push({
            id: String(raw.id),
            section: validSec(raw.section),
            text: String(raw.text),
            source: String(raw.source ?? '撤销恢复'),
            updatedAt: Number(raw.updatedAt) || now,
          })
          ms.filesMd['Memory.md'] = rebuildMemoryMarkdown(ms.memorySentences)
        }
      } else if (action === 'saveMd') {
        const file = String(body.file ?? '') as 'Identity.md' | 'Soul.md' | 'Memory.md'
        if (!['Identity.md', 'Soul.md', 'Memory.md'].includes(file)) {
          sendJson(res, 400, { error: 'Invalid markdown file' }); return
        }
        ms.filesMd[file] = String(body.content ?? '')
        ms.profile.lastOrganizedAt = now
      } else if (action === 'organize') {
        ms.profile.lastOrganizedAt = now
      } else {
        sendJson(res, 400, { error: 'Unknown memory action' }); return
      }
      sendJson(res, 200, { ok: true, me: buildSuperMePayload(ms) })
      return
    }

    if (pathname === '/desk/me/vault' && req.method === 'POST') {
      const body = await readJsonBody(req)
      const ms = ensureMeState()
      const action = String(body.action ?? '')
      if (action === 'add') {
        const name = String(body.name ?? '').trim().slice(0, 48)
        const scope = String(body.scope ?? '').trim().slice(0, 80) || '仅授权主机注入'
        const rawVal = String(body.value ?? '').trim()
        if (!name || !rawVal) { sendJson(res, 400, { error: 'Name and secret value required' }); return }
        const tail = rawVal.length >= 4 ? rawVal.slice(-4) : '••••'
        const kind = body.kind === 'ssh' || body.kind === 'sso' || body.kind === 'session' ? body.kind : 'token'
        ms.vault.unshift({
          id: `vk_${randomUUID().slice(0, 6)}`,
          name,
          kind,
          masked: `${kind}_••••••••••${tail}`,
          scope,
          lastUsedAt: Date.now(),
          expiresLabel: '本地加密存储（模型不可见）',
        })
      } else if (action === 'delete') {
        ms.vault = ms.vault.filter(x => x.id !== String(body.id ?? ''))
      } else {
        sendJson(res, 400, { error: 'Unknown vault action' }); return
      }
      sendJson(res, 200, { ok: true, me: buildSuperMePayload(ms) })
      return
    }

    if (pathname === '/desk/themes' && req.method === 'GET') {
      const themesPath = join(BRAND_DIR, 'themes', 'themes.json')
      if (!existsSync(themesPath)) {
        sendJson(res, 404, { error: 'Themes bundle not found' })
        return
      }
      const parsed = JSON.parse(readFileSync(themesPath, 'utf-8'))
      sendJson(res, 200, parsed)
      return
    }

    if (pathname === '/desk/reset' && req.method === 'POST') {
      overlay = createInitialOverlay()
      runtimeState = null
      meState = null
      sendJson(res, 200, { ok: true })
      return
    }

    // Verified direct Core SSE proxy
    if (pathname === '/core/events' && req.method === 'GET') {
      proxySse(req, res)
      return
    }

    // Verified direct Core JSON proxy (injects X-SupaMec-Token server-side, never exposes to browser)
    if (pathname.startsWith('/core/')) {
      const sub = pathname.slice('/core'.length) // e.g. /obligations/...
      const allowed =
        /^\/obligations\/[a-f0-9]{64}(\/(actions|rule|message|observations\/[1-9]\d*))?$/.test(sub) ||
        /^\/rules(\/(dry-run|rule_[a-f0-9]{24}(\/(disable|delete))?))?$/.test(sub) ||
        /^\/knowledge\/[^/]+(\/revisions)?$/.test(sub) ||
        /^\/decisions\/[1-9]\d*(\/(observations\/[1-9]\d*|replies\/[1-9]\d*))?$/.test(sub) ||
        /^\/account\/chats(\/oc_[A-Za-z0-9_-]+\/messages)?$/.test(sub)
      if (!allowed) {
        sendJson(res, 404, { error: 'Route not allowlisted' })
        return
      }
      const body = req.method === 'POST' ? await readJsonBody(req) : undefined
      const upstream = await coreFetchJson(`/api${sub}${url.search}`, req.method === 'POST' ? 'POST' : 'GET', body)
      sendJson(res, upstream.status, upstream.data)
      return
    }

    sendJson(res, 404, { error: 'Not found' })
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Internal error'
    sendJson(res, 500, { error: msg })
  }
})

server.listen(PORT, '127.0.0.1', () => {
  console.log(JSON.stringify({ ready: true, deskUrl: `http://127.0.0.1:${PORT}`, coreUrl: CORE_BASE, assetsDir: ASSET_DIR }))
})
