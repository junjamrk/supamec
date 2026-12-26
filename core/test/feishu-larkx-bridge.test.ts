import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, describe, it } from 'node:test'
import { createLarkxBridgeClient, LarkxBridgeError } from '../../packs/feishu/connectors/feishu/larkx-client.ts'
import { PositionHistory } from '../../packs/feishu/connectors/feishu/history.ts'
import { takeFeedLease } from '../../packs/feishu/connectors/feishu/lease.ts'
import { createLazyLarkxReadConnector } from '../../packs/feishu/connectors/feishu/live.ts'
import { feishuRef, normalizeFeishuLive, normalizeFeishuRow } from '../../packs/feishu/connectors/feishu/normalize.ts'
import { formatRef } from '../domain.ts'

const hasPython = spawnSync('python3', ['--version']).status === 0
const ctx = { tenant: 't', ownerId: '42' }
const participant = (id: string) => formatRef({ platform: 'feishu', tenant: 't', kind: 'participant', nativeId: id })

// Stand-in for the user's LarkAgentX install. It records every client call so the test can
// prove the bridge never marks messages read or reacts to them.
const FAKE_LARKX: Record<string, string> = {
  'larkx/__init__.py': '',
  'larkx/proto/__init__.py': '',
  'larkx/auth.py': `
import json, os
from pathlib import Path

class AuthExpired(Exception):
    pass

class _Region:
    def __init__(self, name):
        self.name = name

class LarkAuth:
    def __init__(self, account_id=None):
        self.account_id = account_id or 'default'
        home = Path(os.environ['LARKX_HOME'])
        path = home / 'credentials.json' if self.account_id == 'default' else home / 'accounts' / self.account_id / 'credentials.json'
        data = json.loads(path.read_text()) if path.exists() else {}
        self.region = _Region(data.get('region', 'feishu'))
        self.cookies = data.get('cookies', {})
        self.user_id = data.get('user_id', '')
        self.transient_error = False

    def validate(self, fetch_profile=False):
        return (False, 'session revoked') if self.cookies.get('session') == 'expired' else (True, 'ok')

    def save(self):
        pass
`,
  'larkx/client.py': `
import asyncio, json, os
from pathlib import Path
from .auth import AuthExpired

def _log(*call):
    with open(Path(os.environ['LARKX_HOME']) / 'calls.log', 'a') as f:
        f.write(json.dumps([str(c) for c in call]) + '\\n')

def _text(pos, msg_id, content, rich, created=1765000000):
    return {'msg_id': msg_id, 'msg_type': 4, 'msg_type_name': 'TEXT', 'from_id': '55', 'chat_id': '7001', 'chat_type': 2,
            'root_id': '', 'parent_id': '', 'position': pos, 'create_time': created, 'content': content,
            'content_data': {'text': content, 'richText': rich}}

MENTION = {'elements': {'dictionary': {'1': {'tag': 5, 'property': 'Bob|66'}}}, 'plain': 'Ship it @Bob\\nthanks'}
MESSAGES = {'7001': {
    1: _text(1, '9001', 'Ship @Bob https://github.com/acme/app/pull/12', MENTION),
    2: {**_text(2, '9002', '[富文本] Plan', MENTION), 'msg_type': 2, 'msg_type_name': 'POST',
        'content_data': {'title': 'Plan', 'richText': MENTION}},
    3: {**_text(3, '9003', '[图片] imageKey=img_k1', {}, created=1765000300000), 'msg_type': 5, 'msg_type_name': 'IMAGE',
        'content_data': {'imageV2': {'imageKey': 'img_k1'}}},
}}

class LarkClient:
    def __init__(self, auth):
        if not auth.cookies:
            raise AuthExpired('no credentials')

    def feed_chats(self, since, max_pages=10):
        _log('feed_chats', since, max_pages)
        return ['7001', '7002', '7003']

    def api(self, cmd, data=None):
        _log('api', cmd)
        info = {'7001': {'type': 'GROUP', 'name': 'Release'}, '7002': {'type': 1}, '7003': {'type': 3, 'name': 'Topics'}}
        return {'chats': {cid: info[cid] for cid in data['chatIds']}}

    def last_positions(self, chat_ids):
        return {c: max(MESSAGES.get(c, {0: None})) for c in chat_ids}

    def pull_history(self, chat_id, positions):
        _log('pull_history', chat_id, list(positions))
        return [dict(MESSAGES[chat_id][p]) for p in positions if p in MESSAGES.get(chat_id, {})]

    async def connect_websocket(self, on_message, on_connected=None):
        await on_message({'chat_id': '7001', 'msg_id': '9003', 'position': 3})
        await on_message({'chat_id': '7001', 'msg_id': '9002', 'position': 2})
        await asyncio.Event().wait()

    def send(self, chat_id, *, text=None, markdown=None, mentions=None, image_key=None, file=None, root_id=None, quote_id=None):
        _log('send', chat_id, markdown, json.dumps(mentions), root_id, quote_id)
        return None if markdown == 'lost' else '9100'

    def recall(self, msg_id):
        _log('recall', msg_id)

    def mark_read(self, *args, **kwargs):
        _log('FORBIDDEN', 'mark_read')

    def add_reaction(self, *args, **kwargs):
        _log('FORBIDDEN', 'add_reaction')

    def close(self):
        pass
`,
  'larkx/proto/decoders.py': `
class _At:
    def __init__(self, content, user_id):
        self.content, self.userId = content, user_id

class P:
    class AtProperty:
        @staticmethod
        def FromString(raw):
            name, user_id = raw.split('|')
            return _At('@' + name, user_id)

def enum_to_int(value):
    return {'P2P': 1, 'GROUP': 2}.get(value, 0) if isinstance(value, str) else int(value or 0)

def extract_rich_text(rich_text):
    return rich_text.get('plain', '')

def decode_message_content(message_type, content):
    return (str(content), None)
`,
}

describe('LarkAgentX bridge', { skip: !hasPython && 'python3 is not available' }, () => {
  let root = ''
  let home = ''
  let python = ''
  const clients: Array<{ close(): void }> = []
  const client = (account = 'default', interpreter = python) => {
    const created = createLarkxBridgeClient({ account, home, python: interpreter })
    clients.push(created)
    return created
  }

  before(() => {
    root = mkdtempSync(join(tmpdir(), 'mec-larkx-bridge-'))
    const site = join(root, 'site')
    for (const [path, body] of Object.entries(FAKE_LARKX)) {
      mkdirSync(join(site, path, '..'), { recursive: true })
      writeFileSync(join(site, path), body)
    }
    // Users point SupaMec at the interpreter that has LarkAgentX installed, often a venv.
    python = join(root, 'python')
    writeFileSync(python, `#!/bin/sh\nPYTHONPATH='${site}' exec python3 "$@"\n`)
    chmodSync(python, 0o755)
    home = join(root, 'larkx-home')
    mkdirSync(join(home, 'accounts', 'a1'), { recursive: true })
    writeFileSync(join(home, 'credentials.json'), JSON.stringify({ region: 'feishu', cookies: { session: 'ok' }, user_id: '42' }))
    writeFileSync(join(home, 'accounts', 'a1', 'credentials.json'), JSON.stringify({ region: 'lark', cookies: { session: 'expired' } }))
  })

  after(() => {
    for (const c of clients) c.close()
    rmSync(root, { recursive: true, force: true })
  })

  it('reads identity, directory, and position history in the normalizer row shape', async () => {
    const lark = client()
    assert.deepEqual(await lark.me(), { account: 'default', region: 'feishu', userId: '42', hasLogin: true })
    assert.deepEqual(await client('a1').me(), { account: 'a1', region: 'lark', userId: null, hasLogin: false })

    assert.deepEqual(await lark.chats({ limit: 10 }), [
      { chatId: '7001', type: 2, name: 'Release' },
      { chatId: '7002', type: 1, name: '' },
      { chatId: '7003', type: 2, name: 'Topics' },
    ])

    const tail = await lark.history('7001', { count: 1 })
    assert.equal(tail.length, 1)
    assert.equal(tail[0]!.position, 3)
    const [text, post] = await lark.history('7001', { start: 1, count: 2 }) as unknown as Record<string, unknown>[]
    assert.equal(text!.sender_id, '55')

    const textChange = normalizeFeishuRow(text, ctx)
    const spans = textChange.content?.blocks[0]?.type === 'text' ? textChange.content.blocks[0].spans : []
    assert.deepEqual(spans.find(s => s.type === 'mention'), { type: 'mention', label: 'Bob', ref: participant('66') })
    assert.ok(spans.some(s => s.type === 'link' && s.url === 'https://github.com/acme/app/pull/12'))
    assert.equal(textChange.author, participant('55'))

    const postBlocks = normalizeFeishuRow(post, ctx).content?.blocks ?? []
    assert.ok(postBlocks.some(b => b.type === 'text' && b.spans.some(s => s.type === 'mention' && s.ref === participant('66'))))

    const image = normalizeFeishuRow(tail[0], ctx)
    assert.equal(image.occurredAt, new Date(1765000300 * 1000).toISOString(), 'millisecond timestamps become seconds')
    assert.equal(image.content?.blocks[0]?.type, 'image')

    assert.equal((await lark.messages('7001', { limit: 20 })).length, 3)
    await assert.rejects(lark.history('abc', { count: 1 }), (e: unknown) => e instanceof LarkxBridgeError && e.code === 'invalid_args')
  })

  it('streams live pushes until aborted', async () => {
    const lark = client()
    const controller = new AbortController()
    const seen: unknown[] = []
    for await (const event of lark.listen({ signal: controller.signal })) {
      seen.push(event)
      if (seen.length === 2) controller.abort()
    }
    assert.deepEqual(seen, [
      { chatId: '7001', messageId: '9003', position: 3 },
      { chatId: '7001', messageId: '9002', position: 2 },
    ])
  })

  it('reports sends it cannot confirm and never marks messages read', async () => {
    const lark = client()
    assert.deepEqual(await lark.send('7001', { markdown: 'hello' }, { mentions: [{ userId: '66', name: 'Bob' }] }), { messageId: '9100' })
    await lark.reply('7001', '9001', { markdown: 'in thread' }, { inThread: true })
    await assert.rejects(lark.send('7001', { markdown: 'lost' }), (e: unknown) => e instanceof LarkxBridgeError && e.code === 'send_unconfirmed')

    const calls = readFileSync(join(home, 'calls.log'), 'utf8').trim().split('\n').map(line => JSON.parse(line) as string[])
    const sends = calls.filter(c => c[0] === 'send')
    assert.deepEqual(sends[0], ['send', '7001', 'hello', '[{"user_id": "66", "name": "Bob"}]', 'None', 'None'])
    assert.deepEqual(sends[1]?.slice(4), ['9001', 'None'])
    assert.equal(calls.some(c => c[0] === 'FORBIDDEN'), false)
  })

  it('backfills a room through the read connector', async () => {
    const connector = createLazyLarkxReadConnector({ tenant: 't', account: 'default', home, python, lease: () => () => {} })
    const owner = await connector.me()
    assert.equal(owner.owner, participant('42'))
    const room = formatRef({ platform: 'feishu', tenant: 't', kind: 'conversation', nativeId: '7001' })
    assert.ok((await connector.streams()).items.includes(room))
    const page = await connector.backfill!(room, '2025-01-01T00:00:00.000Z', '2026-12-31T00:00:00.000Z')
    assert.deepEqual(page.items.map(c => c.id.split('/').at(-1)), ['9001', '9002', '9003'])
    assert.deepEqual(page.gaps, [])

    const controller = new AbortController()
    const live: string[] = []
    for await (const change of connector.watch!(undefined, controller.signal)) {
      live.push(`${change.kind}:${change.id.split('/').at(-1)}`)
      if (live.length === 2) controller.abort()
    }
    assert.deepEqual(live, ['message.created:9003', 'message.created:9002'])
    await connector.revoke?.()
  })

  it('fails calls with a typed error when LarkAgentX is missing or the interpreter cannot start', async () => {
    const plain = spawnSync('python3', ['-c', 'import larkx'])
    if (plain.status !== 0) {
      await assert.rejects(client('default', 'python3').me(), (e: unknown) => e instanceof LarkxBridgeError && e.code === 'missing_sdk')
    }
    await assert.rejects(client('default', join(root, 'no-such-python')).me(),
      (e: unknown) => e instanceof LarkxBridgeError && e.code === 'bridge_exited')
  })
})

const start = 1893456000
const received = { chat_id: '7001', msg_id: '9001', from_id: '55', create_time: start + 1, position: 2, msg_type_name: 'TEXT', content: 'hello' }

it('each kind of message becomes something the owner can read', () => {
  const blocks = (kind: string, data: unknown, content = '') =>
    normalizeFeishuRow({ ...received, msg_type_name: kind, content_data: data, content }, ctx).content!.blocks
  const mention = { type: 'mention', ref: participant('66'), label: '@Bob' }
  assert.deepEqual(blocks('TEXT', { text: '[OK] @_p', mentions: [{ id: { open_id: '66' }, key: '@_p', name: '@Bob' }] }),
    [{ type: 'text', spans: [{ type: 'text', text: '[OK] ' }, mention] }])
  assert.deepEqual(blocks('POST', { zh_cn: { content: [[{ tag: 'a', href: 'https://example.invalid', text: 'b' }, { tag: 'a', href: 'javascript:x', text: 'c' }]] } }),
    [{ type: 'text', spans: [{ type: 'link', label: 'b', url: 'https://example.invalid' }, { type: 'text', text: 'c' }] }])
  assert.deepEqual(blocks('FILE', { file_key: 'k', file_name: '演示表' }), [{ type: 'file', ref: feishuRef(ctx, 'entity', 'k'), name: '演示表' }])
  assert.deepEqual(blocks('MERGE_FORWARD', { messages: [{ msg_id: '9009', content: '引述' }] }), [{ type: 'quote', ref: feishuRef(ctx, 'message', '9009'), text: '引述' }])
  const secret = JSON.stringify({ elements: [{ tag: 'button', behaviors: [{ type: 'callback', value: 'CALLBACK_ONLY' }] }] })
  assert.doesNotMatch(JSON.stringify(blocks('FUTURE', {}, secret)), /CALLBACK_ONLY/u)

  const reply = normalizeFeishuRow({ ...received, root_id: '9000', parent_id: '8999' }, ctx)
  assert.deepEqual([reply.thread, reply.replyTo], [feishuRef(ctx, 'message', '9000'), feishuRef(ctx, 'message', '8999')])
  const recalled = normalizeFeishuRow({ ...received, msg_type_name: 'SYSTEM', content: '消息已撤回' }, ctx)
  assert.deepEqual([recalled.kind, recalled.target], ['message.recalled', feishuRef(ctx, 'message', '9001')])
  assert.equal(normalizeFeishuRow({ ...received, content: '消息已撤回' }, ctx).kind, 'message.created', 'someone typing those words recalls nothing')
})

it('a live message is taken from the server, never from the local copy with the same id', async () => {
  const read = async (server: unknown[]) => {
    async function* events() { yield { chatId: '7001', messageId: '9001', position: 2 } }
    const reader = { async history() { return server }, async messages() { return [{ ...received, content: 'local copy' }] } }
    const texts: unknown[] = []
    for await (const change of normalizeFeishuLive(events(), reader, ctx, true)) texts.push(change.content?.blocks[0])
    return texts
  }
  assert.deepEqual(await read([received]), [{ type: 'text', spans: [{ type: 'text', text: 'hello' }] }])
  await assert.rejects(read([]))
  await assert.rejects(read([received, { ...received, content: 'another answer' }]))
})

it('contradicting or broken rows are left out and reported, their neighbours are kept', async () => {
  const at = (seconds: number) => new Date(seconds * 1000).toISOString()
  const row = (position: number) => ({ ...received, msg_id: String(9000 + position), position, create_time: start + position })
  const history = new PositionHistory({ history: async (_chat, range) => range.start === undefined ? [row(4)]
    : [row(4), row(2), { ...row(3), create_time: null }, row(1), { ...row(2), content: 'different' }, row(4)] }, ctx)
  const page = await history.read('7001', at(start), at(start + 10), 'grant')
  assert.deepEqual(page.items.map(item => item.occurredAt), [at(start + 1), at(start + 4)])
  assert.equal(page.gaps.length, 1)
})

it('only one Core listens to an account, and a crash frees it', async t => {
  const identity = 'fixture/' + randomUUID()
  const lease = new URL('../../packs/feishu/connectors/feishu/lease.ts', import.meta.url).href
  const child = spawn(process.execPath, ['--input-type=module', '-e',
    "const { takeFeedLease } = await import(process.argv[1]); takeFeedLease(process.argv[2]); process.on('message', () => {}); process.send('ready')", lease, identity],
  { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] })
  t.after(() => { child.kill('SIGKILL') })
  const exited = once(child, 'exit')
  assert.equal((await Promise.race([once(child, 'message'), exited]))[0], 'ready')
  assert.throws(() => takeFeedLease(identity))
  child.kill('SIGKILL')
  await exited
  takeFeedLease(identity)()
})
