/**
 * Runtime dock view model from Core's harness: registered ACP runtimes (`/api/runtimes/probe`), runs
 * and sessions (`/api/harness/runs`), pending tool approvals, transcripts and working-tree diffs.
 * Shape matches what runtime-ui.js renders: hosts → runtimes → sessions → turns.
 */
import { isEn, t } from '../i18n.js'

const L = (zh, en) => (isEn() ? en : zh)
/** Infrastructure runtimes that are not agents a person would pick. */
const INFRA = new Set(['acp', 'pty', 'microvm'])

const presetOf = id => (/codex/i.test(id) ? 'codex' : /claude/i.test(id) ? 'claude' : /opencode/i.test(id) ? 'opencode' : 'custom')

function sessionStatus(s) {
  if (s.state === 'running') return 'working'
  if (s.state === 'blocked') return 'blocked'
  if (s.state === 'waiting') return 'idle'
  return s.exitCode && s.exitCode !== 0 ? 'failed' : 'done'
}

/** Unified diff → numbered lines for the review pane. */
export function parseUnifiedDiff(text) {
  const lines = []
  let oldNo = 0
  let newNo = 0
  for (const line of String(text ?? '').split('\n')) {
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line)
    if (hunk) {
      oldNo = Number(hunk[1])
      newNo = Number(hunk[2])
      lines.push({ kind: 'hdr', text: line })
    } else if (line.startsWith('diff --git') || line.startsWith('+++') || line.startsWith('---') || line.startsWith('index ')) {
      if (line.startsWith('+++ ')) lines.push({ kind: 'hdr', text: line.slice(4).replace(/^b\//, '') })
    } else if (line.startsWith('+')) {
      lines.push({ kind: 'add', newNo: newNo++, text: line.slice(1) })
    } else if (line.startsWith('-')) {
      lines.push({ kind: 'del', oldNo: oldNo++, text: line.slice(1) })
    } else if (line.startsWith(' ')) {
      lines.push({ kind: 'ctx', oldNo: oldNo++, newNo: newNo++, text: line.slice(1) })
    }
  }
  return lines
}

export function applyExecutionDetail(session, { transcript, diff } = {}) {
  const { id, status, approval } = session
  const turns = []
  for (const message of transcript?.transcript ?? []) {
    if (message.role === 'user' || !turns.length) {
      turns.push({
        id: `${id}:${message.seq}`, sessionId: id, seq: turns.length + 1,
        prompt: message.role === 'user' ? message.content : session.goal, knowledgeSnapshot: [], stale: false,
        status: 'completed', enforcement: 'approval', steps: [], response: '', artifacts: [], startedAt: message.createdAt,
      })
      if (message.role === 'user') continue
    }
    const turn = turns[turns.length - 1]
    if (message.role === 'assistant') {
      if (message.content) turn.response = turn.response ? `${turn.response}\n\n${message.content}` : message.content
      for (const call of message.toolCalls ?? []) turn.steps.push({ at: message.createdAt, ok: true, text: call.name })
    } else if (message.role === 'tool') {
      turn.steps.push({ at: message.createdAt, ok: !message.isError, text: message.toolName ?? 'tool' })
    }
    turn.finishedAt = message.createdAt
  }
  if (!turns.length) {
    turns.push({
      id: `${id}:1`, sessionId: id, seq: 1, prompt: session.goal || session.title, knowledgeSnapshot: [],
      stale: false, status: 'completed', enforcement: 'approval', steps: [], response: session.summary ?? '', artifacts: [], startedAt: session.updatedAt ?? Date.now(),
    })
  }
  const last = turns[turns.length - 1]
  last.status = status === 'working' ? 'running' : status === 'blocked' ? 'blocked' : status === 'failed' ? 'failed' : 'completed'
  if (diff) {
    last.diffLines = parseUnifiedDiff(diff.unifiedDiff)
    last.diffComments = (diff.notes ?? []).map(n => ({ id: n.noteId ?? n.id, line: n.startLine ?? n.start_line ?? 0, text: n.body, at: n.createdAt ?? 0 }))
    // Files after the first drop the folder they share with it: "pkg/retry/client.go & client_test.go".
    const folder = diff.files[0]?.path.replace(/[^/]*$/, '') ?? ''
    const sum = key => diff.files.reduce((n, f) => n + f[key], 0)
    last.artifacts.push({
      id: diff.diffIdentity, turnId: last.id, kind: 'diff', summary: `${diff.files.length} files`,
      title: diff.files.map((f, i) => i && folder && f.path.startsWith(folder) ? f.path.slice(folder.length) : f.path).join(' & ') || diff.branch,
      sha256: diff.headSha, uri: diff.worktreePath, stats: `+${sum('additions')} -${sum('deletions')}`, createdAt: Date.now(),
    })
  }
  if (approval) {
    last.permission = {
      id: approval.approvalId, sessionId: id, turnId: last.id, tool: approval.toolName,
      command: typeof approval.args?.command === 'string' ? approval.args.command : approval.title, cwd: session.cwd,
      network: approval.args?.network, summary: approval.reason, options: ['once', 'always_allow_rule', 'reject'],
    }
  }
  session.turns = turns
  session.detailsLoaded = Boolean(transcript)
  session.checkpoint = transcript?.workspaceCheckpoint
  return session
}

function specView(spec) {
  return {
    id: spec.specId, kind: 'configured', name: spec.name, summary: spec.description || spec.role, instructions: spec.systemPrompt,
    sourcePath: spec.sourcePath ?? '', iconAsset: spec.avatar ?? undefined, defaultRuntime: spec.runtimeId,
    sandbox: /rw|egress/.test(spec.sandboxTier) ? 'workspace_write' : 'read_only', skills: spec.skills ?? [], createdAt: spec.createdAt,
  }
}

/** What the chief thinks with, by name, or nothing while no agent and no key is chosen. */
function thinksWith(chief, probe) {
  const id = chief?.runtimeId ?? ''
  if (id.startsWith('acp:') && !id.startsWith('acp:provider:')) {
    return probe?.programs?.find(p => p.id === id.slice(4))?.label ?? id.slice(4)
  }
  return chief?.model || ''
}

export function buildRuntimeView({ probe, harness, approvals, specs, chiefSpecId, unlisted = new Set(), assistantIds, local }) {
  const pending = new Map(approvals.filter(a => a.status === 'pending').map(a => [a.sessionId, a]))
  const runsById = new Map((harness.runs ?? []).map(r => [r.runId, r]))
  const sessions = (harness.sessions ?? []).map(s => {
    const run = runsById.get(s.runId)
    const approval = pending.get(s.sessionId)
    const status = approval ? 'blocked' : sessionStatus(s)
    return applyExecutionDetail({
      id: s.sessionId, runId: s.runId, title: run?.title ?? s.role, role: s.role, kind: s.kind,
      program: s.runtimeId, runtimeId: s.agentSpecId ?? s.runtimeId, specId: s.agentSpecId ?? undefined,
      goal: run?.goal, summary: s.summary, approval, hasLiveExec: s.hasLiveExec, turnCount: s.turns,
      episodeId: null, episodeTitle: null, originRef: run?.originRef ?? null, cwd: s.cwd,
      // Core's branch and diff stat, absent when unknown: a folder name is never shown as a branch.
      ...(s.worktreePath ? { worktree: { path: s.worktreePath } } : {}), branch: s.branch, diffStat: s.diffStat,
      nativeSessionId: s.nativeSessionId ?? '', status, link: 'attached', ptyAttachable: false,
      origin: s.parentSessionId ? 'agent' : 'user_dock', sandbox: /rw|egress/.test(s.sandboxTier) ? 'workspace_write' : 'read_only',
      parentSessionId: s.parentSessionId ?? undefined, hubApprovalCache: [],
      ptyLog: [], createdAt: s.createdAt ?? run?.createdAt ?? 0, updatedAt: s.updatedAt ?? run?.updatedAt ?? 0,
      ...(status === 'done' && run?.stoppedAt ? { lastCompletedAt: run.stoppedAt } : {}),
    })
  })
  const order = local.dock.order.local ?? []
  const programs = Object.entries(probe?.runtimes ?? {})
    .filter(([id]) => !INFRA.has(id))
    .map(([id, p], i) => ({
      id, hostId: 'local', cli: id, preset: presetOf(id), name: id, version: p.version ?? '', binaryPath: '', channel: 'acp',
      auth: p.available === false ? 'offline' : 'ok',
      authHint: p.missingDependencies?.length ? L(`缺少：${p.missingDependencies.join('、')}`, `Missing: ${p.missingDependencies.join(', ')}`) : p.canaryDetail,
      hasSprite: ['codex', 'claude'].includes(presetOf(id)), hidden: local.dock.hidden.includes(id),
      order: order.includes(id) ? order.indexOf(id) : order.length + i,
      capabilities: [], recentCwds: [...new Set(sessions.filter(s => s.program === id).map(s => s.cwd))].slice(0, 5),
    }))
  const byProgram = new Map(programs.map(p => [p.id, p]))
  const chief = specs.find(s => s.specId === chiefSpecId)
  const agent = spec => {
    if (spec.runtimeId.startsWith('provider:')) return 'acp:' + spec.runtimeId
    if (!['default', 'internal'].includes(spec.runtimeId)) return spec.runtimeId
    if (spec.model?.includes(':')) return 'acp:provider:' + spec.model.split(':')[0]
    return chief && spec !== chief ? agent(chief) : undefined
  }
  // The sandbox provider that serves a tier, by its own name (local_seatbelt → its displayName).
  const sandboxName = tier => Object.values(probe?.providers ?? {}).find(p => p.sandboxTiers?.includes(tier))?.displayName ?? ''
  const runtimes = specs.filter(s => s.enabled && s.specId !== chiefSpecId && (!assistantIds || assistantIds.has(s.specId)))
    .map((spec, i) => {
      const program = byProgram.get(agent(spec))
      const id = spec.specId
      const preset = presetOf(spec.avatar || spec.runtimeId)
      return {
        hostId: 'local', channel: 'acp', capabilities: [], auth: 'offline',
        cli: spec.runtimeId, ...program, preset, hasSprite: ['codex', 'claude'].includes(preset),
        id, specId: id, program: spec.runtimeId, name: spec.name, hidden: local.dock.hidden.includes(id), listed: !unlisted.has(id),
        binaryPath: spec.command ?? '', sandboxBackend: sandboxName(spec.sandboxTier),
        order: order.includes(id) ? order.indexOf(id) : order.length + i,
        recentCwds: [...new Set([spec.defaultCwd, ...sessions.filter(s => s.specId === id && !s.cwd?.includes('/.mec-worktrees/')).map(s => s.cwd)].filter(Boolean))],
      }
    })
    .sort((a, b) => a.order - b.order)
  return {
    hosts: [{
      id: 'local', label: L('本机', 'This Mac'), shortLabel: L('本机', 'Local'), kind: 'local', address: '127.0.0.1', online: true,
      latencyMs: 0, nodeVersion: '', daemon: t('rtui_daemon_local'),
    }],
    programs, runtimes, discovered: probe?.programs ?? [],
    thinksWith: thinksWith(chief, probe),
    specs: specs.map(specView),
    skills: [],
    sessions, runs: harness.runs ?? [],
    recentScanHit: false,
    hubAuditLog: [],
  }
}
