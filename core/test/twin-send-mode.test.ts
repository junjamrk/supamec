import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { it, type TestContext } from 'node:test'
import { createSuperAgentDaemon } from '../main.ts'
import { parseCoreCliArgs } from '../bootstrap/main-config.ts'

const token = 'twin-send-mode-token-123456'

async function withCore(t: TestContext, stateDir: string, flag: string, body: (call: (path: string, init?: object) => Promise<{ status: number; json: Record<string, unknown> }>) => Promise<void>) {
  const cli = parseCoreCliArgs([flag])
  const daemon = createSuperAgentDaemon({
    config: {
      owner: 'owner', stateDir, apiPort: 0, packs: { enabled: ['work'], config: {} },
      ...(cli.observeOnly !== undefined ? { observeOnly: cli.observeOnly } : {}),
      ...(cli.observeByDefault !== undefined ? { observeByDefault: cli.observeByDefault } : {}),
    } as never,
    token, hasModelCredentials: () => false,
  })
  const url = await daemon.start()
  try {
    await body(async (path, init) => {
      const response = await fetch(url + path, {
        ...(init ? { method: 'POST', body: JSON.stringify(init) } : {}),
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      })
      return { status: response.status, json: await response.json() as Record<string, unknown> }
    })
  } finally { await daemon.stop() }
}

it('keeps the in-app switch across restarts, and never lets it override an explicit --observe-only', async t => {
  const stateDir = mkdtempSync(join(tmpdir(), 'twin-send-mode-'))
  t.after(() => rmSync(stateDir, { recursive: true, force: true }))

  await withCore(t, stateDir, '--observe-default', async call => {
    assert.equal((await call('/api/outbound/mode')).json.liveWrites, false)
    assert.equal((await call('/api/outbound/mode', { mode: 'live', liveWrites: true })).json.liveWrites, true)
  })
  await withCore(t, stateDir, '--observe-default', async call => {
    assert.equal((await call('/api/outbound/mode')).json.liveWrites, true)
  })
  await withCore(t, stateDir, '--observe-only', async call => {
    assert.equal((await call('/api/outbound/mode')).json.liveWrites, false)
    assert.equal((await call('/api/outbound/mode', { mode: 'live' })).status, 409)
    assert.equal((await call('/api/outbound/mode', { maxConsecutiveFailures: 4 })).json.liveWrites, false)
    assert.equal((await call('/api/outbound/mode')).json.liveWrites, false)
  })
  await withCore(t, stateDir, '--observe-default', async call => {
    const mode = (await call('/api/outbound/mode')).json
    assert.equal(mode.liveWrites, true, 'a locked run does not erase the owner\'s choice')
    assert.equal(mode.maxConsecutiveFailures, 4)
  })
})
