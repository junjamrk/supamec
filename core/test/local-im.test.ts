import assert from 'node:assert/strict'
import { it } from 'node:test'
import { createLocalSources } from '../../packs/local-im/index.ts'
import { VirtualClock } from '../clock.ts'
import { formatRef } from '../domain.ts'
import { InMemoryTestVault } from '../security/vault.ts'

type Request = { source: string; op: string; scope?: object; target?: object; idempotencyKey?: string; delivery?: { idempotencyKey: string; target: object } }

/** What the reader of the chat app and the part that operates its window report. */
function chatApp() {
  const scope = { tenant: 'personal', accountId: 'self', grantId: 'grant' }
  const written: object[] = [], receipts = new Map<string, object>()
  const rooms = [{ kind: 'dm', roomId: 'ada', peerId: 'ada' }, { kind: 'dm', roomId: 'lin', peerId: 'lin' }]
  const app = {
    written, rooms,
    /** The chat window that really opens for a target, which may not be the one asked for. */
    opens: (target: object): object => target,
    async answer({ source, op, scope: asked, target, idempotencyKey, delivery }: Request) {
      let result: unknown
      if (op === 'session') result = scope
      if (op === 'directory') result = { contacts: ['self', 'ada', 'lin'].map(id => ({ id, name: id, kind: 'human' })), rooms }
      if (op === 'resolve') result = app.opens(target!)
      if (op === 'write') {
        written.push(delivery!.target)
        receipts.set(delivery!.idempotencyKey, { ...delivery, sender: 'self', messageId: 'sent-' + written.length, version: 'v1' })
        result = { accepted: true, messageId: 'sent-' + written.length }
      }
      if (op === 'receipt') result = receipts.get(idempotencyKey!) ?? null
      return structuredClone({ source, op, result, ...(asked ? { scope } : {}) })
    },
  }
  return app
}

it('a reply through the desktop chat app goes to the person it was written for, or nowhere', async () => {
  const app = chatApp()
  const sources = createLocalSources({
    fetch: async (_url, init) => Response.json(await app.answer(JSON.parse(String(init?.body)) as Request)),
    computerUse: async request => await app.answer(request as Request) as never,
  })
  const source = (id: string) => sources.find(row => row.id === id)!
  const ctx = { owner: 'owner', clock: new VirtualClock('2026-12-17T13:00:00.000Z'), vault: new InMemoryTestVault(), live: true, writeEnabled: true }
  await source('wechat.reader').setup.submit({ step: 'gateway', port: '45123', token: 'fixture_only_no_credentials_12345' }, ctx)
  await source('wechat.desktop').setup.submit({ step: 'desktop', accountId: 'self' }, ctx)
  const connector = await source('wechat.desktop').connect(ctx)
  const { grantVersion } = await connector.me()
  const room = (account: string, id: string) => formatRef({ platform: 'wechat', tenant: 'personal', kind: 'conversation', nativeId: JSON.stringify([account, id]) })
  let keys = 0
  const send = async (target = room('self', 'ada'), op: object = { kind: 'send', text: 'See you at six.' }) =>
    (await connector.write(target, op as never, 'key-' + ++keys, grantVersion)).state

  const target = room('self', 'ada')
  const op = { kind: 'send' as const, text: 'See you at six.' }
  assert.equal((await connector.write(target, op, 'late', grantVersion, undefined, () => false)).state, 'denied')
  assert.equal(await send(), 'confirmed')
  const resumed = await source('wechat.desktop').connect(ctx)
  assert.equal((await resumed.reconcile('key-1', { target, op, grant: grantVersion, at: ctx.clock.now().getTime() })).state, 'confirmed')
  assert.deepEqual(app.written, [{ kind: 'dm', roomId: 'ada', peerId: 'ada' }])

  app.opens = target => ({ ...target, peerId: 'lin' })
  assert.equal(await send(), 'denied', 'another person\'s window opened')
  app.opens = target => target
  assert.equal(await send(room('someone-else', 'ada')), 'denied', 'a conversation of another account')
  const elsewhere = formatRef({ platform: 'wechat', tenant: 'personal', kind: 'message', nativeId: JSON.stringify(['self', 'lin', 'm1']) })
  assert.equal(await send(undefined, { kind: 'reply', text: 'Yes.', target: elsewhere }), 'denied', 'an answer to a message in another conversation')
  app.rooms[0]!.peerId = 'lin'
  assert.equal(await send(), 'denied', 'the conversation now belongs to someone else')
  assert.equal(app.written.length, 1)
})
