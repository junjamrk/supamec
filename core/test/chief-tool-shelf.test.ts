import assert from 'node:assert/strict'
import { it } from 'node:test'
import { CHIEF_CARRIED_TOOLS } from '../harness/chief-spec.ts'
import type { ChatTurnRequest } from '../ports.ts'
import { bootAcpDaemon, OWNER, script, type StubStep } from './acp-daemon-fixture.ts'

type Daemon = Awaited<ReturnType<typeof bootAcpDaemon>>
const use = (name: string, args: unknown, extra: Partial<Extract<StubStep, { op: 'call' }>> = {}): StubStep =>
  ({ op: 'call', name: 'use_tool', args: { name, arguments: args }, ...extra })
const results = (d: Daemon) => d.log().filter(e => e.call)
const text = (entry: { result?: unknown } | undefined) => (entry?.result as { text: string }[])[0]!.text

it('the chief carries a dozen small definitions or fewer and can look up every other tool', async t => {
  const d = await bootAcpDaemon(t)
  await d.ask(script({ op: 'tools' }))
  const { definitions, reach, tools } = d.log().find(e => e.tools)!
  assert.ok(definitions!.length <= 12, tools!.join(' '))
  const size = JSON.stringify(definitions!.map(({ name, description, inputSchema }) => ({ name, description, inputSchema }))).length
  assert.ok(size < 8_000, `${size} characters`)
  // Claude Code would otherwise search for each of them before the first use.
  assert.ok(definitions!.every(tool => tool._meta?.['anthropic/alwaysLoad'] === true))
  assert.deepEqual(tools, [...CHIEF_CARRIED_TOOLS, 'find_tool', 'use_tool'].sort())
  assert.ok(reach!.length > 55, `${reach!.length} tools in reach`)

  // Each one that is described can be asked for in full.
  const names = reach!.filter(name => !tools!.includes(name))
  await d.ask(script({ op: 'call', name: 'find_tool', args: { names: [...names, 'no_such_tool'] } }))
  const found = JSON.parse(text(results(d).at(-1))) as { tools: { name: string; arguments: { type: string } }[]; unknown: string[] }
  assert.deepEqual(found.tools.map(tool => tool.name).sort(), names)
  assert.ok(found.tools.every(tool => tool.arguments.type === 'object'))
  assert.deepEqual(found.unknown, ['no_such_tool'])
})

it('a looked-up tool runs in the same turn and is shown and recorded under its own name', async t => {
  const d = await bootAcpDaemon(t)
  for (const as of [undefined, 'claude', 'codex'] as const) {
    const answer = await d.ask(script(use('owner_rules', { action: 'list' }, as ? { as } : {})))
    assert.deepEqual(results(d).at(-1)?.result, { rules: [] })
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
  assert.match(text(results(d).at(-1)), /policy_denied/u)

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
  assert.match(text(results(d).at(-1)), /owner_/u)
})

it('a chief on a model connection is given the same few tools and reaches the rest the same way', async t => {
  const seen: ChatTurnRequest[] = []
  const answers = [
    [{ callId: 'c1', name: 'find_tool', argumentsJson: '{"names":["owner_rules"]}' }],
    [{ callId: 'c2', name: 'use_tool', argumentsJson: '{"name":"owner_rules","arguments":{"action":"list"}}' }],
    [],
  ]
  const d = await bootAcpDaemon(t, { chiefModel: {
    model: 'test:chief',
    turn(request) {
      seen.push(request)
      const toolCalls = answers[seen.length - 1] ?? []
      return Promise.resolve({ text: toolCalls.length ? '' : 'no rules', toolCalls, model: 'test:chief', latencyMs: 1,
        usage: { inputTokens: 1, cachedInputTokens: 0, outputTokens: 1, totalTokens: 2 } })
    },
  } })
  await d.patchChief({ runtime_id: 'internal', model: 'test:chief' })
  const answer = await d.ask('which rules did I set?')
  assert.equal(answer.body.stoppedReason, 'completed', JSON.stringify(answer.body))
  assert.ok(seen[0]!.tools.length <= 12 && JSON.stringify(seen[0]!.tools).length < 8_000, seen[0]!.tools.map(tool => tool.name).join(' '))
  assert.match(JSON.stringify(seen[1]!.messages), /standing rules/u)
  assert.match(JSON.stringify(seen[2]!.messages), /rules\\*":\s*\[\]/u)
  assert.ok(answer.body.toolCalls.some((c: { name: string; ok: boolean }) => c.name === 'owner_rules' && c.ok), JSON.stringify(answer.body.toolCalls))
})
