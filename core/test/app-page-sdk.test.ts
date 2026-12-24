import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { createAppSdk } from '../../clients/web-sdk/src/app-guest-sdk.ts'
import { defaultInstall, installApp, until } from './default-install.ts'

function fileSource(id: string) {
  return {
    id, platform: 'file', name: id, version: '1.0.0', origin: 'generic', transport: 'local_file',
    configFields: [{ key: 'filePath', label: 'Path', kind: 'file_path', required: true, secret: false }],
    itemSchema: { idField: 'id', statusField: 'status', refField: 'ref', titleField: 'title', occurredAtField: 'occurredAt' },
    risk: { level: 'low', readOnly: true, allowedDomains: [], identityMode: 'owner', note: 'A local file.' },
    trusted: false, localOnly: false,
  }
}

test('a page reads the items of a source the owner approved for it, and any other source is refused', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'app-source-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const core = await defaultInstall(t)
  const occurredAt = new Date(Date.now() - 60_000).toISOString()
  for (const id of ['generic.orders', 'generic.payroll']) {
    const filePath = join(dir, id + '.jsonl')
    writeFileSync(filePath, ['a', 'b'].map(n => JSON.stringify({ id: `${id}-${n}`, status: 'new', ref: 'f:' + n, title: `${id} ${n}`, occurredAt })).join('\n') + '\n')
    const added = await core.post('/api/sources/declarative', { declaration: fileSource(id), config: { filePath }, enabled: true })
    assert.equal(added.status, 200, JSON.stringify(added.body))
    assert.equal((await core.post(`/api/sources/${id}/history-consent`, { decision: 'approved' })).status, 200)
  }
  await installApp(t, core, 'ledger', { permissions: { sourceIdsReadOnly: ['generic.orders'] } })

  const read = (query: string, app = 'ledger') => core.get(`/api/apps/v2/${app}/sources/read?${query}`)
  const items = await until(async () => {
    const reply = await read('sourceId=generic.orders')
    assert.equal(reply.status, 200, JSON.stringify(reply.body))
    return reply.body.items.length > 0 && reply.body.items
  }, 'the source to be read')
  const titles = new Set(items.map((item: any) => item.title ?? item.payload.title))
  assert.deepEqual([...titles].sort(), ['generic.orders a', 'generic.orders b'])
  assert.equal((await read('sourceId=generic.orders&limit=1')).body.items.length, 1)

  const refused = await read('sourceId=generic.payroll')
  assert.equal(refused.status, 403)
  assert.match(refused.body.error, /generic\.payroll/)
  assert.equal((await read('')).status, 400)
  assert.equal((await read('sourceId=generic.orders', 'nobody')).status, 404)
  await core.post('/api/apps/v2/ledger/lifecycle', { action: 'disable' })
  assert.equal((await read('sourceId=generic.orders')).status, 403)
})

test('an action that waits for the owner is not reported to the page as timed out', async t => {
  const listeners = new Set<(event: MessageEvent) => void>()
  const page = globalThis as { addEventListener?: unknown; removeEventListener?: unknown }
  const { addEventListener, removeEventListener } = page
  page.addEventListener = (_type: string, listener: (event: MessageEvent) => void) => listeners.add(listener)
  page.removeEventListener = (_type: string, listener: (event: MessageEvent) => void) => listeners.delete(listener)
  t.after(() => Object.assign(page, { addEventListener, removeEventListener }))
  const answers: Record<string, unknown> = { 'ui/initialize': {}, 'app/actions.invoke': { outcome: 'executed', simulatedPaperExecution: true } }
  const host = {
    async postMessage(message: { id?: number; method: string }) {
      if (message.id === undefined || !(message.method in answers)) return
      if (message.method === 'app/actions.invoke') await sleep(120)
      for (const listener of listeners) {
        listener({ source: host, data: { jsonrpc: '2.0', id: message.id, result: answers[message.method] } } as unknown as MessageEvent)
      }
    },
  }
  const sdk = createAppSdk({ targetWindow: host as unknown as Window, rpcTimeoutMs: 40 })
  await sdk.ready()
  assert.equal((await sdk.actions.invoke('order')).outcome, 'executed')
  await assert.rejects(sdk.storage.get('unanswered'), /timed out/)
  sdk.dispose()
})
