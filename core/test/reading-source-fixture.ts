import type { SourceAdapter } from '../connectors/source-adapter.ts'
import { formatRef, type Change, type Conversation, type Participant, type Ref } from '../domain.ts'
import type { UserSessionConnector } from '../ports.ts'

export function readingSource(text: string, kind: 'dm' | 'group') {
  const tenant = 'demo'
  const me = formatRef({ platform: 'feishu', tenant, kind: 'participant', nativeId: '1001' })
  const peer = formatRef({ platform: 'feishu', tenant, kind: 'participant', nativeId: '2002' })
  const room = formatRef({ platform: 'feishu', tenant, kind: 'conversation', nativeId: 'oc_chat_1' })
  const msgRef = formatRef({ platform: 'feishu', tenant, kind: 'message', nativeId: 'om_1' })

  const change: Change = {
    id: msgRef,
    kind: 'message.created',
    stream: room,
    author: peer,
    authorKind: 'human',
    isSelf: false,
    occurredAt: '2026-12-05T03:00:00.000Z',
    cursor: JSON.stringify([room, 1, msgRef]),
    content: { blocks: [{ type: 'text', spans: [{ type: 'text', text }] }] },
  }
  const rows = [change]
  /** Another message, from the peer unless said otherwise. The next poll picks it up. */
  const deliver = (id: string, text: string, at: Date, author: Ref = peer) => {
    const ref = formatRef({ platform: 'feishu', tenant, kind: 'message', nativeId: id })
    rows.push({ ...change, id: ref, author, isSelf: author === me, occurredAt: at.toISOString(), cursor: JSON.stringify([room, rows.length + 1, ref]),
      content: { blocks: [{ type: 'text', spans: [{ type: 'text', text }] }] } })
    return ref
  }
  const conv: Conversation = { ref: room, kind, title: 'Test conversation', members: [me, peer] }
  const participants = new Map<Ref, Participant>([
    [me, { ref: me, displayName: 'Owner', kind: 'human' }],
    [peer, { ref: peer, displayName: 'Peer', kind: 'human' }],
  ])
  const connector: UserSessionConnector = {
    archiveAccess: 'private',
    deliveryMode: 'poll',
    async me() { return { owner: me, grantVersion: 'g1' } },
    async resolve(ref) { return ref },
    async streams() { return { items: [room], gaps: [] } },
    async conversation() { return conv },
    async participant(ref) { return participants.get(ref) ?? null },
    async probe() { return { live: 'none', history: 'range', actions: {} } },
    async status() { return { link: 'online' } },
    async *watch() {},
    async backfill(_stream, from, to) {
      return { items: rows.filter(row => row.occurredAt >= from && row.occurredAt <= to), gaps: [] }
    },
    async historyHead() { return rows.length },
    async verifyHistoryWindow() { return true },
    async confirmMessages(_owner, rows) { return new Set(rows.map(r => r.id)) },
    async write() { return { state: 'unsupported' } },
    async reconcile() { return { state: 'unknown' } },
    async revoke() {},
  }

  const account = { id: me, label: 'Owner' }
  const adapter: SourceAdapter = {
    id: 'feishu.test', connectorId: 'larkx', name: 'Test inbox', platform: 'feishu', identity: 'owner',
    capabilities: { history: true, realtime: false, send: false, media: false },
    risk: { level: 'low', note: 'Local test data' },
    connect: () => connector,
    setup: {
      connectorId: 'larkx', account: () => account,
      async submit() { return { state: 'connected', account } },
      async disconnect() {},
    },
  }
  return { adapter, room, msgRef, me, peer, deliver }
}
