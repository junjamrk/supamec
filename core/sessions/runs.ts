import { constants, closeSync, fstatSync, openSync, readSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import type { HarnessFacade } from '../harness/facade.ts'
import { chiefSpecId, isChiefSpec } from '../harness/chief-spec.ts'
import { migratedWorktreePath } from '../workspace/worktree-migration.ts'
import { latestChiefMessage } from './chief-messages.ts'
import type { SessionSeed } from './model.ts'

// A linked worktree stores a pointer into its repository. Never follow it or run Git on a read.
function repositoryName(cwd: string): string {
  let fd: number | undefined
  try {
    fd = openSync(join(cwd, '.git'), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    const stat = fstatSync(fd)
    if (stat.isFile() && stat.size > 0 && stat.size <= 4096) {
      const data = Buffer.alloc(stat.size)
      const read = readSync(fd, data)
      const pointer = /^gitdir: ([^\r\n\0]+)\r?\n?$/u.exec(data.toString('utf8', 0, read))?.[1]
      if (pointer) {
        const worktrees = dirname(resolve(cwd, pointer))
        if (basename(worktrees) === 'worktrees' && basename(dirname(worktrees)) === '.git') {
          return basename(dirname(dirname(worktrees)))
        }
      }
    }
  } catch {
    // An archived workspace can be offline.
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
  return basename(cwd) || cwd
}

function ownerActivity(db: DatabaseSync, owner: string) {
  return db.prepare(`
    SELECT s.run_id, s.agent_spec_id, s.kind, s.session_id, s.state, s.updated_at, s.parent_session_id,
      s.worktree_path, s.cwd, s.workspace_mode, s.role, r.state AS run_state, r.title AS run_title
    FROM sessions s JOIN runs r ON s.run_id = r.run_id
    WHERE r.owner = ? ORDER BY s.updated_at DESC, s.session_id
  `).all(owner).map(row => ({
    id: String(row.session_id), runId: String(row.run_id), spec: typeof row.agent_spec_id === 'string' ? row.agent_spec_id : undefined,
    chief: row.kind === 'chief' || row.role === 'chief', root: !row.parent_session_id,
    working: row.run_state !== 'stopped' && row.state === 'running',
    updatedAt: Number(row.updated_at),
    cwd: migratedWorktreePath(String(row.worktree_path ?? row.cwd)),
    remote: row.workspace_mode === 'remote',
    explicitTree: !!row.worktree_path, helper: row.kind === 'helper',
    task: typeof row.run_title === 'string' && row.run_title.trim() ? row.run_title.trim() : undefined,
  }))
}

export function agentSeeds(db: DatabaseSync, harness: HarnessFacade | undefined, owner: string, pending: number,
  supplied: ReadonlySet<string> = new Set()): SessionSeed[] {
  const specs = harness?.store.listAgentSpecs(owner, { includeDisabled: false }) ?? []
  const chief = specs.find(isChiefSpec)
  const assistants = specs.filter(s => !isChiefSpec(s) && !s.specId.startsWith('app.'))
  const roster = new Set(assistants.map(s => s.specId))
  const activity = harness ? ownerActivity(db, owner) : []
  const approvals = (harness?.listPendingApprovals() ?? []).filter(a => a.owner === owner)
  const approvalsBySession = Map.groupBy(approvals, a => a.sessionId)
  const bySpec = Map.groupBy(activity, row => row.spec)
  const aggregate = (rows: typeof activity) => ({
    runIds: [...new Set(rows.map(s => s.runId))],
    signals: {
      needs: rows.reduce((n, row) => n + (approvalsBySession.get(row.id)?.length ?? 0), 0),
      working: rows.filter(row => row.working).length,
    },
  })
  const conversation = latestChiefMessage(db, owner)
  const chiefActivity = aggregate(activity.filter(row => row.chief || row.spec === chiefSpecId(owner)))
  const result: SessionSeed[] = [{
    kind: 'superagent', scenario: 'core', key: ['chief'], title: chief?.name ?? 'Chief', specAvatar: chief?.avatar,
    specId: chiefSpecId(owner), surface: 'builtin:chief', updatedAt: Math.max(chief?.updatedAt ?? 0, conversation.at),
    runIds: chiefActivity.runIds, signals: { needs: pending + approvals.length, working: chiefActivity.signals.working },
  }]
  for (const spec of assistants) {
    const rows = bySpec.get(spec.specId) ?? []
    result.push({
      kind: 'assistant', scenario: 'core', key: [spec.specId], specId: spec.specId, specAvatar: spec.avatar,
      supplied: supplied.has(spec.specId),
      title: spec.name, subtitle: spec.description ?? undefined, surface: 'builtin:assistant',
      updatedAt: Math.max(spec.updatedAt, rows[0]?.updatedAt ?? 0), ...aggregate(rows),
    })
  }
  const code = activity.filter(s => !s.chief && !s.spec?.startsWith('app.') && (s.root || s.explicitTree))
  const byRun = Map.groupBy(activity, row => row.runId)
  for (const trees of Map.groupBy(code, row => JSON.stringify([row.remote, row.cwd])).values()) {
    const head = trees[0]
    if (!head) continue
    const { cwd, remote } = head
    const rows = [...new Set(trees.map(s => s.runId))].flatMap(id => byRun.get(id) ?? [])
    const foreground = trees.find(s => !s.helper && typeof s.spec === 'string' && roster.has(s.spec))?.spec
    // Named for the task of its newest top-level run (rows are newest first); the folder only when none has one.
    const task = trees.find(s => s.root && s.task)?.task
    result.push({
      kind: 'worktree', scenario: 'code', key: [remote ? 'remote' : 'local', cwd], cwd,
      title: task ?? (basename(cwd) || cwd), parent: remote ? basename(cwd) : repositoryName(cwd),
      surface: 'builtin:worktree', updatedAt: rows.reduce((n, row) => Math.max(n, row.updatedAt), head.updatedAt),
      ...(typeof foreground === 'string' && { foregroundSpecId: foreground }), ...aggregate(rows),
    })
  }
  return result
}
