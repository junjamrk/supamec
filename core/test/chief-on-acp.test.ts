import assert from 'node:assert/strict'
import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { it } from 'node:test'
import { fileURLToPath } from 'node:url'
import { bootAcpDaemon, script } from './acp-daemon-fixture.ts'

type Daemon = Awaited<ReturnType<typeof bootAcpDaemon>>

function appFiles(dir: string) {
  const files: Record<string, string> = {}
  const walk = (at: string) => {
    for (const name of readdirSync(at)) {
      const path = join(at, name)
      if (statSync(path).isDirectory()) walk(path)
      else files[relative(dir, path)] = readFileSync(path, 'utf8')
    }
  }
  walk(dir)
  return files
}

const lastTools = (d: Daemon) => new Set(d.log().filter(e => e.tools).at(-1)?.tools)

async function approveNext(d: Daemon, toolName: string) {
  for (let i = 0; i < 100; i++) {
    const { approvals } = (await d.api('GET', '/api/harness/approvals')).body
    const pending = approvals.find((a: { toolName: string }) => a.toolName === toolName)
    if (pending) return d.api('POST', `/api/harness/approvals/${pending.approvalId}/resolve`, { decision: 'approve_once' })
    await new Promise(resolve => setTimeout(resolve, 50))
  }
  throw new Error(`no approval for ${toolName}`)
}

const stockDesk = appFiles(fileURLToPath(new URL('../../apps/stock-desk', import.meta.url)))

it('a chief on a new install can build an app and then use its actions', async t => {
  const d = await bootAcpDaemon(t)
  assert.equal((await d.ask(script({ op: 'tools' }))).status, 200)
  const before = lastTools(d)
  for (const name of ['create_draft', 'list_matters', 'list_clue_frames', 'search_events', 'query_kb', 'invoke_subagent',
    'define_agent', 'create_app', 'modify_app', 'preview_app', 'source_register_mcp']) {
    assert.ok(before.has(name), `the chief can call ${name}`)
  }
  // The chief is read-only: it sends assistants to change files.
  for (const name of ['file_edit', 'apply_patch', 'git_commit_worktree', 'git_sync_branch', 'run_in_sandbox']) {
    assert.ok(!before.has(name), `a read-only chief must not get ${name}`)
  }
  assert.ok(![...before].some(name => name.startsWith('propose_')), 'no tool that only pretends to save')

  const argsFile = join(d.root, 'create-app.json')
  writeFileSync(argsFile, JSON.stringify({ id: 'stock-desk', name: 'Stock desk', prompt: 'a stock desk', files: stockDesk }))
  const asking = d.ask(script({ op: 'call', name: 'create_app', argsFile }))
  assert.equal((await approveNext(d, 'create_app')).status, 200)
  assert.equal((await asking).status, 200)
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
