/**
 * Runtime dock view model from Core's harness: registered ACP runtimes (`/api/runtimes/probe`), runs
 * and sessions (`/api/harness/runs`), pending tool approvals, transcripts and working-tree diffs.
 * Shape matches what runtime-ui.js renders: hosts → runtimes → sessions → turns.
 */
import { isEn } from '../i18n.js'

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

function turnsOf(session, run, transcript, approval, diff) {
  const status = sessionStatus(session)
  const turns = []
  for (const message of transcript?.transcript ?? []) {
    if (message.role === 'user' || !turns.length) {
      turns.push({
        id: `${session.sessionId}:${message.seq}`, sessionId: session.sessionId, seq: turns.length + 1,
        prompt: message.role === 'user' ? message.content : run?.goal ?? '', knowledgeSnapshot: [], stale: false,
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
      id: `${session.sessionId}:1`, sessionId: session.sessionId, seq: 1, prompt: run?.goal || run?.title || '', knowledgeSnapshot: [],
      stale: false, status: 'completed', enforcement: 'approval', steps: [], response: session.summary ?? '', artifacts: [], startedAt: session.updatedAt ?? Date.now(),
    })
  }
  const last = turns[turns.length - 1]
  last.status = status === 'working' ? 'running' : status === 'blocked' ? 'blocked' : status === 'failed' ? 'failed' : 'completed'
  if (diff) {
    last.diffLines = parseUnifiedDiff(diff.unifiedDiff)
    last.diffComments = (diff.notes ?? []).map(n => ({ id: n.noteId ?? n.id, line: n.startLine ?? n.start_line ?? 0, text: n.body, at: n.createdAt ?? 0 }))
    last.artifacts.push({
      id: diff.diffIdentity, turnId: last.id, kind: 'diff', title: diff.branch, summary: `${diff.files.length} files`,
      sha256: diff.headSha, uri: diff.worktreePath, stats: diff.files.map(f => `+${f.additions} -${f.deletions} ${f.path}`).join(' · '), createdAt: Date.now(),
    })
  }
  if (approval) {
    last.permission = {
      id: approval.approvalId, sessionId: session.sessionId, turnId: last.id, tool: approval.toolName,
      command: typeof approval.args?.command === 'string' ? approval.args.command : approval.title, cwd: session.cwd,
      network: false, summary: approval.reason, options: ['once', 'session', 'reject'],
    }
  }
  return turns
}

function specView(spec) {
  return {
    id: spec.specId, kind: 'configured', name: spec.name, summary: spec.description || spec.role, instructions: spec.systemPrompt,
    sourcePath: spec.sourcePath ?? '', iconAsset: spec.avatar ?? undefined, defaultRuntime: spec.runtimeId,
    sandbox: /rw|egress/.test(spec.sandboxTier) ? 'workspace_write' : 'read_only', skills: spec.skills ?? [], createdAt: spec.createdAt,
  }
}

export function buildRuntimeView({ probe, harness, approvals, specs, transcripts, diffs = {}, local }) {
  const runsById = new Map((harness.runs ?? []).map(r => [r.runId, r]))
  const sessions = (harness.sessions ?? []).map(s => {
    const run = runsById.get(s.runId)
    const status = sessionStatus(s)
    return {
      id: s.sessionId, runId: s.runId, title: run?.title ?? s.role, runtimeId: s.runtimeId, specId: s.agentSpecId ?? undefined,
      episodeId: null, episodeTitle: null, originRef: run?.originRef ?? null, cwd: s.cwd,
      ...(s.worktreePath ? { worktree: { branch: s.worktreePath.split('/').pop(), path: s.worktreePath } } : {}),
      nativeSessionId: s.nativeSessionId ?? '', status, link: 'attached', ptyAttachable: false,
      origin: s.parentSessionId ? 'agent' : 'user_dock', sandbox: /rw|egress/.test(s.sandboxTier) ? 'workspace_write' : 'read_only',
      parentSessionId: s.parentSessionId ?? undefined, hubApprovalCache: [],
      turns: turnsOf(s, run, transcripts[s.sessionId], approvals.find(a => a.sessionId === s.sessionId && a.status === 'pending'), diffs[s.sessionId]),
      ptyLog: [], createdAt: run?.createdAt ?? 0, updatedAt: run?.updatedAt ?? 0,
      ...(status === 'done' && run?.stoppedAt ? { lastCompletedAt: run.stoppedAt } : {}),
    }
  })
  const order = local.dock.order.local ?? []
  const runtimes = Object.entries(probe?.runtimes ?? {})
    .filter(([id]) => !INFRA.has(id))
    .map(([id, p], i) => ({
      id, hostId: 'local', cli: id, preset: presetOf(id), name: id, version: p.version ?? '', binaryPath: '', channel: 'acp',
      auth: p.available === false ? 'offline' : 'ok',
      authHint: p.missingDependencies?.length ? L(`缺少：${p.missingDependencies.join('、')}`, `Missing: ${p.missingDependencies.join(', ')}`) : p.canaryDetail,
      hasSprite: presetOf(id) !== 'custom', hidden: local.dock.hidden.includes(id),
      order: order.includes(id) ? order.indexOf(id) : order.length + i,
      capabilities: [], recentCwds: [...new Set(sessions.filter(s => s.runtimeId === id).map(s => s.cwd))].slice(0, 5),
    }))
    .sort((a, b) => a.order - b.order)
  return {
    hosts: [{
      id: 'local', label: L('本机', 'This Mac'), shortLabel: L('本机', 'Local'), kind: 'local', address: '127.0.0.1', online: true,
      latencyMs: 0, nodeVersion: '', daemon: 'supamec-core',
      sandboxBackend: Object.entries(probe?.providers ?? {}).filter(([, v]) => v?.available).map(([k]) => k).join(', '),
    }],
    runtimes,
    specs: specs.map(specView),
    skills: [],
    sessions,
    recentScanHit: false,
    hubAuditLog: [],
  }
}
