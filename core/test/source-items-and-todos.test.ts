import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { InboxSourceRuntime } from '../connectors/inbox-runtime.ts'
import { SourceRunner } from '../connectors/source-runner.ts'
import { VirtualClock } from '../clock.ts'
import { sessionMessages, sessionStreams } from '../sessions/streams.ts'
import { backfillLegacyLedgersToMatters } from '../storage/migrations/099-unified-matters-reviewer.ts'
import { Store } from '../storage/store.ts'
import { MailReadConnector } from '../../packs/office-sources/mail.ts'
import { GitHubReadConnector } from '../../packs/github/connector.ts'

const OWNER = 'owner'
const NOW = Date.parse('2026-12-24T10:00:00.000Z')
const iso = (ms: number) => new Date(ms).toISOString()

/** The same runner, bridge and ledger the engine builds in core/bootstrap/connectors.ts. */
async function read(store: Store, name: string, connector: GitHubReadConnector | MailReadConnector, clock: VirtualClock) {
  const runtime = new InboxSourceRuntime({ db: store.rawDb, owner: OWNER, nowMs: () => clock.now().getTime() })
  runtime.registry.ensureBuiltinRegistered(OWNER, connector.declaration, { nowMs: clock.now().getTime() })
  runtime.registry.recordHistoryConsent(OWNER, connector.declaration.id, 'approved', undefined, clock.now().getTime())
  const runner = new SourceRunner(name, connector, clock, store, () => {}, undefined, undefined, undefined, undefined, { owner: OWNER, inboxRuntime: runtime, expectedGrant: await connector.me() })
  await runner.refresh()
  return { runtime, runner }
}

function github(clock: VirtualClock, timeline: Array<Record<string, unknown>>, state: 'open' | 'closed' = 'open') {
  const updated = () => iso(Math.max(NOW - 3_600_000, ...timeline.map(e => Date.parse(String(e.created_at ?? e.submitted_at)))))
  const pr = () => ({
    number: 7, title: 'Fix login', state, html_url: 'https://github.com/acme/app/pull/7', repository_url: 'https://api.github.com/repos/acme/app',
    created_at: iso(NOW - 86_400_000), updated_at: updated(), body: 'x', user: { login: 'bob', type: 'User' }, pull_request: {},
  })
  return new GitHubReadConnector({
    clock,
    rest: {
      async get<T>(path: string) {
        if (path === '/user') return { login: 'Me', id: 1 } as T
        if (path.endsWith('/pulls/7')) return { head: { ref: 'f', sha: 'a' }, base: { ref: 'main' }, merged_at: null, merge_commit_sha: null } as T
        return pr() as T
      },
      async paginate<T>(path: string) {
        if (path === '/search/issues') return [pr()] as T[]
        return (path.endsWith('/timeline') ? timeline : []) as T[]
      },
    },
  })
}

describe('a source item becomes a to-do only when the source says the owner must act', () => {
  it('stores a newsletter and shows it in its session without opening a matter', async () => {
    const store = new Store(':memory:'), clock = new VirtualClock(NOW)
    const mail = new MailReadConnector({
      accountEmail: 'me@example.com', localOnly: false, clock,
      transport: {
        async listMessages() {
          return [{
            id: 'n1', threadId: 't1', subject: 'Weekly digest', from: 'news@example.com', to: ['me@example.com'], snippet: 'Top stories',
            receivedAtIso: iso(NOW - 60_000), unread: true, replied: false, archived: false, lifecycleStatus: 'new' as const,
          }]
        },
      },
    })
    const { runtime, runner } = await read(store, 'mail-read', mail, clock)
    assert.deepEqual(runtime.matterLedger.listMatters(OWNER), [])
    const session = sessionStreams(store, OWNER).find(s => s.source.id === 'mail.imap')
    assert.ok(session)
    assert.equal(sessionMessages(store, session).length, 1)
    await runner.stop(); store.close()
  })

  it('opens one matter for a review request aimed at the owner and closes it once they review', async () => {
    const store = new Store(':memory:'), clock = new VirtualClock(NOW)
    const timeline: Array<Record<string, unknown>> = [
      { event: 'review_requested', id: 1, actor: { login: 'bob' }, created_at: iso(NOW - 7_200_000), requested_reviewer: { login: 'carol' } },
    ]
    const { runtime, runner } = await read(store, 'github', github(clock, timeline), clock)
    assert.deepEqual(runtime.matterLedger.listMatters(OWNER), [], 'someone else was asked')

    await clock.advanceBy(600_000)
    timeline.push({ event: 'review_requested', id: 2, actor: { login: 'bob' }, created_at: iso(clock.now().getTime() - 1_000), requested_reviewer: { login: 'me' } })
    await runner.refresh()
    const open = runtime.matterLedger.listMatters(OWNER)
    assert.deepEqual(open.map(m => m.status), ['pending_owner'])

    await clock.advanceBy(600_000)
    timeline.push({ event: 'reviewed', id: 3, user: { login: 'me' }, submitted_at: iso(clock.now().getTime() - 1_000), state: 'approved', body: 'ok' })
    await runner.refresh()
    assert.equal(runtime.matterLedger.getMatter(OWNER, open[0]!.matterId)?.status, 'resolved')
    await runner.stop(); store.close()
  })

  it('keeps the to-do an upgrade carried over instead of adding a second one', async () => {
    const store = new Store(':memory:'), clock = new VirtualClock(NOW)
    const entityKey = 'ref:github/repo/entity/acme%2Fapp%23pr%3A7'
    store.openLoops.upsertLoop({
      owner: OWNER, loopId: 'v2_ob:o1', dedupeKey: 'v2_ob:o1', kind: 'obligation', direction: 'i_owe', state: 'pending_me',
      title: 'Review requested', entityKey, sourceRef: entityKey, originSource: 'obligations', originId: 'o1', nowMs: NOW,
    })
    backfillLegacyLedgersToMatters(store.rawDb, NOW)
    const { runtime, runner } = await read(store, 'github', github(clock, [
      { event: 'review_requested', id: 2, actor: { login: 'bob' }, created_at: iso(NOW - 7_200_000), requested_reviewer: { login: 'me' } },
    ]), clock)
    assert.equal(store.rawDb.prepare("SELECT COUNT(*) AS n FROM source_items WHERE source_id = 'github.user'").get()?.n, 1)
    assert.deepEqual(runtime.matterLedger.listMatters(OWNER).map(m => [m.matterId, m.status]), [['v2_ob:o1', 'pending_owner']])
    await runner.stop(); store.close()
  })
})
