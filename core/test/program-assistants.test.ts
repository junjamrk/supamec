import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { it } from 'node:test'
import { fileURLToPath } from 'node:url'
import { UsageLedger } from '../model/usage.ts'
import { RuntimeRegistry, type RuntimeEvent } from '../runtime/adapter.ts'
import { ProgramAssistants } from '../runtime/program-assistants.ts'
import type { ProgramStatus } from '../runtime/programs.ts'
import { Store } from '../storage/store.ts'
import { script } from './acp-daemon-fixture.ts'

it('work in progress survives the agent disappearing from the Mac, new work is refused, and its use is counted', { timeout: 20_000 }, async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'program-assistants-'))), store = new Store(':memory:'), owner = 'me'
  t.after(() => { store.close(); rmSync(root, { recursive: true, force: true }) })
  store.context.services.usage = new UsageLedger({ db: store.rawDb, owner, now: Date.now })
  const runtime = new RuntimeRegistry(), assistants = new ProgramAssistants({ store, owner, runtime, now: Date.now })
  const agent = { id: 'acp:codex', command: process.execPath, args: [fileURLToPath(new URL('./acp-stub-agent.mjs', import.meta.url))], env: { STUB_LOG: join(root, 'log') } }
  const there: ProgramStatus = { id: 'codex', label: 'Codex', homepage: 'https://example.invalid/', state: 'ready', checkedAt: 1, canRead: true }
  const gone: ProgramStatus = { ...there, state: 'adapter_missing', canRead: false }
  assistants.reconcile([there], [agent])
  const adapter = runtime.require(agent.id)
  const start = (sessionId: string) => adapter.start({
    sessionId, runId: 'run', cwd: root, prompt: script({ op: 'reply', text: 'Read it.' }), sandboxTier: 'seatbelt_ro', workspacePermission: 'read_only',
  })
  const answer = async (events: AsyncIterator<RuntimeEvent>) => {
    for (let text = ''; ;) {
      const { done, value } = await events.next()
      assert.ok(!done && value.type !== 'error', JSON.stringify(value))
      if (value.type === 'delta') text += value.text
      if (value.type === 'completed') return text
    }
  }

  const starting = start('working')
  assistants.reconcile([gone], [])
  await assert.rejects(start('late'), /missing_dependency/u)
  const handle = await starting
  // Also after a failed check, or the agent process would keep the run waiting.
  t.after(() => adapter.dispose(handle).catch(() => {}))
  const events = adapter.events(handle)[Symbol.asyncIterator]()
  assert.equal(await answer(events), 'Read it.')

  const file = join(root, 'notes.txt')
  writeFileSync(file, 'before')
  // The harness finds the runtime by its id for every message.
  await runtime.require(agent.id).steer(handle, { message: script({ op: 'native', kind: 'edit', paths: [file] }, { op: 'reply', text: 'Tried.' }) })
  assert.equal(await answer(events), 'Tried.')
  const asked = readFileSync(join(root, 'log'), 'utf8').trim().split('\n').map(line => JSON.parse(line)).find(entry => entry.asked)
  assert.notEqual(asked.answer, 'yes', 'an assistant that only reads may not edit')

  await adapter.dispose(handle)
  assert.equal(runtime.get(agent.id), undefined)
  const used = store.rawDb.prepare("SELECT program, outcome FROM model_usage WHERE session='working'").all().map(row => ({ ...row }))
  assert.deepEqual(used, [{ program: 'codex', outcome: 'ok' }, { program: 'codex', outcome: 'ok' }])
})
