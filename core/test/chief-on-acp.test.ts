import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { it } from 'node:test'
import { formatRef } from '../domain.ts'
import { Store } from '../storage/store.ts'
import { TaskLines } from '../storage/task-lines.ts'
import { bootAcpDaemon, OWNER, script, type StubStep } from './acp-daemon-fixture.ts'

type Daemon = Awaited<ReturnType<typeof bootAcpDaemon>>

/** Everything the agent can call, carried or looked up. */
const lastTools = (d: Daemon) => new Set(d.log().filter(e => e.reach).at(-1)?.reach)

async function approve(d: Daemon, toolName: string, decision = 'approve_once') {
  for (let i = 0; i < 100; i++) {
    const { approvals } = (await d.api('GET', '/api/harness/approvals')).body
    const pending = approvals.find((a: { toolName: string }) => a.toolName === toolName)
    if (pending) return d.api('POST', `/api/harness/approvals/${pending.approvalId}/resolve`, { decision })
    await new Promise(resolve => setTimeout(resolve, 50))
  }
  throw new Error(`no approval for ${toolName}`)
}

it('a chief on a new install is offered the app builder, and then the actions of an app the owner approved', async t => {
  const d = await bootAcpDaemon(t)
  assert.equal((await d.ask(script({ op: 'tools' }))).status, 200)
  const before = lastTools(d)
  for (const name of ['create_draft', 'list_matters', 'list_clue_frames', 'search_events', 'query_kb', 'invoke_subagent',
    'define_agent', 'create_app', 'modify_app', 'preview_app', 'source_register_mcp', 'propose_source_declaration',
    'owner_rules', 'adjust_alerts', 'watch_name']) {
    assert.ok(before.has(name), `the chief can call ${name}`)
  }
  // The chief is read-only: it sends assistants to change files.
  for (const name of ['file_edit', 'apply_patch', 'git_commit_worktree', 'git_sync_branch', 'run_in_sandbox']) {
    assert.ok(!before.has(name), `a read-only chief must not get ${name}`)
  }
  assert.ok(!before.has('propose_app_manifest'), 'no tool that only pretends to save')

  // app-builds.test.ts covers a build the chief starts. The owner approves the finished app, not the tool call.
  const { items } = (await d.api('GET', '/api/apps/registry')).body
  const { entry, registryId } = items.find((found: { entry: { id: string } }) => found.entry.id === 'stock-desk')
  const installed = await d.api('POST', '/api/apps/registry/install', { registryId, entryId: entry.id, approvedDigest: entry.snapshotSha256 })
  assert.equal(installed.status, 201, JSON.stringify(installed.body))
  const apps = (await d.api('GET', '/api/apps/v2')).body
  assert.deepEqual(apps.items.map((a: { id: string }) => a.id), ['stock-desk'])

  await d.ask(script({ op: 'tools' }))
  const after = lastTools(d)
  assert.ok(apps.chiefTools.length > 0)
  for (const tool of apps.chiefTools) assert.ok(after.has(tool.name), `the chief can call ${tool.name}`)
})

it('a chief created by an earlier version gets the same tools, and an owner-chosen list still limits it', async t => {
  const d = await bootAcpDaemon(t)
  // The list every earlier install wrote into the spec, including two tools that no longer exist.
  await d.patchChief({ tools: ['create_draft', 'list_obligations', 'list_matters', 'get_entity_status', 'ledger_summary',
    'list_clue_frames', 'search_events', 'get_thread', 'query_kb', 'query_knowledge_base', 'manage_memory',
    'write_knowledge_page', 'list_agent_specs', 'invoke_subagent', 'harness_spawn', 'send_message', 'harness_board',
    'harness_control', 'harness_status', 'handoff_to_agent', 'wait', 'run_workflow', 'caps_list', 'define_agent',
    'delete_agent_spec', 'propose_app_manifest', 'propose_source_declaration'] })
  await d.ask(script({ op: 'tools' }))
  for (const name of ['create_app', 'modify_app', 'source_register_mcp']) assert.ok(lastTools(d).has(name))

  await d.patchChief({ tools: ['search_events', 'query_kb'] })
  await d.ask(script({ op: 'tools' }))
  assert.deepEqual([...lastTools(d)], ['query_kb', 'search_events'])
})

const lastPrompt = (d: Daemon) => d.log().filter(e => e.prompt).at(-1)!.prompt!

it('a failed turn keeps the conversation: the next question continues the same agent session', async t => {
  const d = await bootAcpDaemon(t)
  const first = await d.ask('the meeting is in room Osprey')
  const failed = await d.ask(script({ op: 'fail', message: 'quota' }))
  assert.equal(failed.body.stoppedReason, 'model_error')
  const next = await d.ask('which room?')
  assert.equal(next.body.stoppedReason, 'completed')
  assert.equal(next.body.sessionId, first.body.sessionId)
  assert.equal(d.log().filter(e => e.session === 'session/new').length, 1, 'the agent was not given an empty session')

  // The agent process dies mid-turn: the session is loaded again, not replaced.
  await d.ask(script({ op: 'exit' }))
  assert.equal((await d.ask('still which room?')).body.sessionId, first.body.sessionId)
  assert.equal(d.log().filter(e => e.session === 'session/new').length, 1)
  assert.ok(d.log().some(e => e.session === 'session/load'))
})

it('changing chief settings starts a new agent session that still knows the visible conversation', async t => {
  const d = await bootAcpDaemon(t)
  const first = await d.ask('the meeting is in room Osprey')
  await d.patchChief({ system_prompt: 'Answer briefly.' })
  const next = await d.ask('which room?')
  assert.equal(next.body.stoppedReason, 'completed')
  assert.notEqual(next.body.sessionId, first.body.sessionId)
  assert.match(lastPrompt(d), /room Osprey/u)
  assert.equal(lastPrompt(d).split('which room?').length, 2, 'the question itself is sent once')
  // Later turns rely on the agent's own session instead of repeating the history.
  await d.ask('thanks')
  assert.doesNotMatch(lastPrompt(d), /room Osprey/u)
})

it('a private exchange does not follow the owner to a chief that may not see it', async t => {
  const d = await bootAcpDaemon(t)
  const first = await d.ask('my diagnosis is Osprey')
  d.daemon.harness()!.store.updateSession(first.body.sessionId, { maxSensitivity: 'l4' }, Date.now())
  await d.patchChief({ system_prompt: 'Answer briefly.' })
  await d.ask('hello again')
  assert.doesNotMatch(lastPrompt(d), /Osprey/u)
})

it('a chief on a directly called model also keeps its conversation after a failed turn', async t => {
  const seen: string[] = []
  const d = await bootAcpDaemon(t, { chiefModel: {
    model: 'test:chief',
    async turn(request) {
      const text = JSON.stringify(request.messages)
      seen.push(text)
      if (request.messages.at(-1)?.role === 'user' && text.endsWith('FAIL"}]')) throw new Error('provider down')
      return { text: 'noted', toolCalls: [], model: 'test:chief', latencyMs: 1,
        usage: { inputTokens: 1, cachedInputTokens: 0, outputTokens: 1, totalTokens: 2 } }
    },
  } })
  await d.patchChief({ runtime_id: 'internal', model: 'test:chief' })
  const first = await d.ask('the meeting is in room Osprey')
  assert.equal(first.body.stoppedReason, 'completed', JSON.stringify(first.body))
  assert.equal((await d.ask('please FAIL')).body.stoppedReason, 'model_error')
  const next = await d.ask('which room?')
  assert.equal(next.body.sessionId, first.body.sessionId, JSON.stringify(next.body))
  assert.match(seen.at(-1)!, /room Osprey/u)
  await d.patchChief({ system_prompt: 'Answer briefly.' })
  const moved = await d.ask('and now?')
  assert.notEqual(moved.body.sessionId, first.body.sessionId)
  assert.match(seen.at(-1)!, /room Osprey/u)
})

it('calls to Core tools raise no question of their own, whichever way the agent spells them', async t => {
  const d = await bootAcpDaemon(t)
  const answer = await d.ask(script(
    { op: 'call', name: 'list_matters', ask: true },
    { op: 'call', name: 'list_matters', ask: true, as: 'codex' },
  ))
  assert.deepEqual(d.log().filter(e => e.asked).map(e => e.answer).slice(0, 2), ['yes', 'yes'])
  assert.equal(answer.body.toolCalls[0].name, 'list_matters')
  assert.equal(answer.body.toolCalls[1].name, 'list_matters')
  // Another server's tool still goes to the owner.
  const other = d.ask(script({ op: 'call', name: 'list_matters', ask: true, title: 'mcp__someone-else__list_matters' }))
  await approve(d, 'acp.other', 'deny')
  await other
  assert.equal(d.log().filter(e => e.asked).at(-1)?.answer, 'no')
})

it('a Claude Code chief may act through Core: it is not put in plan mode, and it cannot change files itself', async t => {
  const d = await bootAcpDaemon(t)
  await d.patchChief({ runtime_id: 'acp:stub-claude' })
  assert.equal((await d.ask(script({ op: 'reply', text: 'hi' }))).body.stoppedReason, 'completed')
  assert.deepEqual(d.log().filter(e => e.mode).map(e => e.mode), ['default'])
  const { disallowedTools, settings } = d.log().find(e => e.session)!.meta!.claudeCode.options
  for (const tool of ['Edit', 'Write', 'NotebookEdit']) assert.ok(disallowedTools.includes(tool))
  assert.deepEqual(settings.permissions.ask, ['Bash'], 'commands ask even when the owner\'s Claude settings allow them')
})

it('the chief sees the chat the owner has selected, and only while it is selected', async t => {
  const d = await bootAcpDaemon(t, { config: { knowledge: { defaultSensitivity: 'normal' } } as never })
  const ref = (kind: 'conversation' | 'participant' | 'message', nativeId: string) => formatRef({ platform: 'feishu', tenant: 'demo', kind, nativeId })
  const [chat, me, peer, at] = [ref('conversation', 'dm_1'), ref('participant', OWNER), ref('participant', 'peer'), new Date().toISOString()]
  // The message a connected source would have stored.
  const store = new Store(d.daemon.dbPath)
  store.directory(chat, { ref: chat, kind: 'dm', title: 'Peer' }, at)
  store.ingest('larkx', { id: ref('message', 'm1'), kind: 'message.created', stream: chat, author: peer, authorKind: 'human', isSelf: false,
    occurredAt: at, content: { blocks: [{ type: 'text', spans: [{ type: 'text', text: 'Can you send the Osprey contract today?' }] }] } }, chat, true, at, me)
  store.close()
  const room = (await d.api('GET', '/api/sessions')).body.sessions.find((s: { kind: string }) => s.kind === 'person')
  const focus = { chiefFocus: { kind: 'session', targetId: room.id, title: 'Peer' } }
  assert.equal((await d.ask('what do they want?', focus)).status, 200)
  assert.match(lastPrompt(d), /Osprey contract/u)
  assert.match(lastPrompt(d), /title="Peer"/u)
  await d.ask('hello')
  assert.doesNotMatch(lastPrompt(d), /Osprey contract/u)

  assert.equal((await d.ask('make it blue', { chiefFocus: { kind: 'app', targetId: 'stock-desk', title: 'Stock desk', editAppRequested: true } })).status, 200)
  assert.match(lastPrompt(d), /target=stock-desk .*editAppRequested=true/u)
  assert.equal((await d.ask('x', { chiefFocus: { kind: 'session', targetId: 'gone' } })).status, 200, 'a vanished chat does not stop the question')
})

/** Sends out an assistant that changes a file in its own worktree, and waits for it. */
async function sendWriter(t: Parameters<typeof bootAcpDaemon>[0], chiefRuntime: string) {
  const d = await bootAcpDaemon(t)
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd: d.workspace, stdio: 'ignore' })
  git('init', '-q')
  git('commit', '-q', '--allow-empty', '-m', 'start')
  await d.patchChief({ runtime_id: chiefRuntime })
  const made = await d.api('POST', '/api/harness/specs', {
    spec_id: 'writer', name: 'Writer', role: 'assistant', runtime_id: 'acp:stub', model: '',
    workspace_mode: 'worktree', workspace_permission: 'accept_edits', sandbox_tier: 'seatbelt_rw',
    system_prompt: script({ op: 'write', path: 'answer.txt', text: 'forty-two' }),
  })
  assert.equal(made.status, 200, JSON.stringify(made.body))
  const answer = await d.ask(script({ op: 'call', name: 'invoke_subagent', args: { specId: 'writer', prompt: 'write it', waitForResultMs: 20_000 } }))
  return { d, answer: answer.body }
}

it('work an assistant did is checked by a separate session before the chief calls it verified', async t => {
  const { d, answer } = await sendWriter(t, 'acp:stub')
  assert.equal(answer.stoppedReason, 'completed', JSON.stringify(answer))
  assert.equal(answer.hostFacts.childMutatingSessionIds.length, 1, 'Core saw the change although the program used its own tools')
  assert.equal(answer.hostFacts.independentVerificationPassed, true)
  assert.equal(answer.verificationBadge, 'verifier_independent')
  assert.equal(d.log().find(e => e.call === 'finish')?.isError, false)
})

it('without a verdict the answer arrives marked as not verified, and the conversation goes on', async t => {
  const { d, answer } = await sendWriter(t, 'acp:stub-silent')
  assert.equal(answer.stoppedReason, 'completed', JSON.stringify(answer))
  assert.equal(answer.validation.outcome, 'degraded')
  assert.ok(answer.validation.violations.some((v: { code: string }) => v.code === 'missing_independent_verification'))
  // Nothing more may be sent from the unverified run, so the chief moves to a new one and takes the conversation along.
  assert.equal((await d.ask(script({ op: 'reply', text: 'hi' }))).body.stoppedReason, 'completed')
  assert.match(lastPrompt(d), /conversation_history[\s\S]*invoke_subagent/u)
})

it('a matter the owner ignored still holds what waits on it, as the reply gate does', async t => {
  const d = await bootAcpDaemon(t)
  const store = new Store(d.daemon.dbPath)
  const add = store.rawDb.prepare('INSERT INTO matters(matter_id,owner,title,status,category,created_at_ms,updated_at_ms) VALUES(?,?,?,?,?,1,1)')
  for (const [id, status] of [['ignored', 'ignored'], ['done', 'resolved'], ['after-ignored', 'pending_owner'], ['after-done', 'pending_owner']] as const) {
    add.run(id, OWNER, id, status, 'work')
  }
  const lines = new TaskLines(store.rawDb, OWNER)
  lines.draw({ from: 'ignored', to: 'after-ignored', kind: 'wait' }, 1)
  lines.draw({ from: 'done', to: 'after-done', kind: 'wait' }, 1)
  store.close()
  await d.ask(script({ op: 'call', name: 'list_matters', args: { status: 'open' } }))
  const { matters } = d.log().find(e => e.call === 'list_matters')!.result as { matters: { matterId: string; canStart: boolean }[] }
  assert.deepEqual(Object.fromEntries(matters.map(m => [m.matterId, m.canStart])), { 'after-ignored': false, 'after-done': true })
})

it('keeps a source the chief was asked to connect until the owner is back, with no window open', async t => {
  const d = await bootAcpDaemon(t)
  const at = performance.now()
  const answer = await d.ask(script({ op: 'call', name: 'source_register_mcp', args: {
    sourceId: 'tickets', name: 'Tickets', platform: 'tickets', serverId: 'tickets', toolName: 'list_tickets',
    endpoint: { kind: 'stdio', command: 'node', args: ['tickets-server.mjs'] },
    itemMapping: { id: { path: 'id' }, ref: { path: 'ref' }, status: { path: 'status' } },
  } }))
  assert.equal(answer.status, 200)
  assert.ok(performance.now() - at < 20_000, 'nobody has to be there to press a button')
  const { registered } = (await d.api('GET', '/api/sources/declarations')).body
  const tickets = registered.find((row: { id: string }) => row.id === 'tickets')
  assert.deepEqual([tickets?.proposed, tickets?.enabled], [true, false], 'it waits in Settings and is not connected')
})

const use = (name: string, args: unknown, extra: Partial<Extract<StubStep, { op: 'call' }>> = {}): StubStep =>
  ({ op: 'call', name: 'use_tool', args: { name, arguments: args }, ...extra })
const called = (d: Awaited<ReturnType<typeof bootAcpDaemon>>) => d.log().filter(e => e.call)
const textOf = (entry: { result?: unknown } | undefined) => (entry?.result as { text: string }[])[0]!.text

it('a looked-up tool runs in the same turn and is shown and recorded under its own name', async t => {
  const d = await bootAcpDaemon(t)
  for (const as of [undefined, 'claude', 'codex'] as const) {
    const answer = await d.ask(script(use('owner_rules', { action: 'list' }, as ? { as } : {})))
    assert.deepEqual(called(d).at(-1)?.result, { rules: [] })
    assert.deepEqual(answer.body.toolCalls.map((c: { name: string; args: unknown; ok: boolean }) => [c.name, c.args, c.ok]),
      [['owner_rules', { action: 'list' }, true]], as)
  }
  // Wrong arguments come back with the definition, so the next call can be right.
  await d.ask(script(use('owner_rules', { action: 'dance' })))
  assert.match(d.log().filter(e => e.failed).at(-1)!.failed!, /Invalid arguments for tool owner_rules.*Definition: \{"name":"owner_rules"/su)
})

it('a looked-up tool meets the same checks as a carried one', async t => {
  const d = await bootAcpDaemon(t)
  // A read-only chief gets no tool that changes files, by any name.
  await d.ask(script(use('file_edit', { path: 'a', oldText: 'a', newText: 'b' })))
  assert.match(d.log().filter(e => e.failed).at(-1)!.failed!, /Unknown tool: file_edit/u)

  const gate = d.daemon.harness()!.policyGate!
  gate.upsertToolRule({ owner: OWNER, scopeLevel: 'tool', targetPattern: 'delete_agent_spec', effect: 'deny' })
  await d.ask(script(use('delete_agent_spec', { specId: 'x' })))
  assert.match(textOf(called(d).at(-1)), /policy_denied/u)

  gate.upsertToolRule({ owner: OWNER, scopeLevel: 'tool', targetPattern: 'define_agent', effect: 'require_approval' })
  const asked = d.ask(script(use('define_agent', { name: 'Clerk', role: 'assistant', runtimeId: 'internal' })))
  let pending: { approvalId: string; toolName: string; args: Record<string, unknown> } | undefined
  for (let i = 0; i < 100 && !pending; i++) {
    pending = (await d.api('GET', '/api/harness/approvals')).body.approvals[0]
    if (!pending) await new Promise(resolve => setTimeout(resolve, 50))
  }
  assert.equal(pending?.toolName, 'define_agent')
  assert.equal(pending?.args.name, 'Clerk', 'the owner sees the real arguments')
  await d.api('POST', `/api/harness/approvals/${pending!.approvalId}/resolve`, { decision: 'deny' })
  await asked
  assert.match(textOf(called(d).at(-1)), /owner_/u)
})
