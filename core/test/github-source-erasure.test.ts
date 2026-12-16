import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { describe, it } from 'node:test'
import { VirtualClock } from '../clock.ts'
import { migrate } from '../storage/migrate.ts'
import { MIGRATIONS } from '../storage/migrations/index.ts'
import { eraseSourceEvents } from '../storage/source-erasure.ts'
import { GitHubReadConnector } from '../../packs/github/connector.ts'
import type { GitHubRest } from '../../packs/github/rest.ts'

const DAY = 86_400_000

function fakeRest(routes: Record<string, unknown>): GitHubRest & { calls: string[] } {
  const calls: string[] = []
  const lookup = (path: string) => {
    calls.push(path)
    if (!(path in routes)) throw new Error(`unexpected ${path}`)
    return routes[path]
  }
  return {
    calls,
    async get<T>(path: string) { return lookup(path) as T },
    async paginate<T>(path: string, _q?: unknown, opts?: { itemsKey?: string }) {
      const body = lookup(path) as Record<string, unknown> | unknown[]
      return (opts?.itemsKey ? (body as Record<string, unknown>)[opts.itemsKey] : body) as T[]
    },
  }
}

describe('GitHub read connector', () => {
  const now = Date.parse('2026-12-01T00:00:00Z')
  const pr = {
    number: 7, title: 'Fix login', state: 'open', html_url: 'https://github.com/acme/app/pull/7',
    repository_url: 'https://api.github.com/repos/acme/app', updated_at: new Date(now - DAY).toISOString(),
    created_at: new Date(now - 3 * DAY).toISOString(), body: 'Closes OPS-4', user: { login: 'alice', type: 'User' },
    pull_request: { merged_at: null },
  }
  const rest = fakeRest({
    '/user': { login: 'me', id: 1 },
    '/search/issues': { items: [pr] },
    '/repos/acme/app/issues/7': pr,
    '/repos/acme/app/issues/7/timeline': [
      { event: 'commented', id: 11, actor: { login: 'me' }, created_at: new Date(now - 2 * DAY).toISOString(),
        updated_at: new Date(now - 2 * DAY).toISOString(), body: 'Will look today' },
      { event: 'reviewed', id: 12, user: { login: 'bob' }, submitted_at: new Date(now - DAY).toISOString(), state: 'approved', body: '' },
      { event: 'committed', sha: 'abc1234def', committer: { date: new Date(now - 2 * DAY).toISOString() } },
    ],
    '/repos/acme/app/pulls/7': { head: { ref: 'fix-login', sha: 'abc1234def' }, base: { ref: 'main' }, merged_at: null, merge_commit_sha: null },
    '/repos/acme/app/pulls/7/comments': [
      { id: 21, user: { login: 'bob' }, body: 'nit', path: 'src/a.ts', line: 3, created_at: new Date(now - DAY).toISOString(),
        updated_at: new Date(now - DAY).toISOString(), html_url: 'x' },
      { id: 22, in_reply_to_id: 21, user: { login: 'me' }, body: 'done', path: 'src/a.ts', line: 3,
        created_at: new Date(now - DAY + 1000).toISOString(), updated_at: new Date(now - DAY + 1000).toISOString(), html_url: 'x' },
    ],
  })

  it('lists involved items over 90 days and threads every row under the opening post', async () => {
    const connector = new GitHubReadConnector({ rest, clock: new VirtualClock(now) })
    const member = await connector.me()
    assert.match(member.owner, /participant\/me$/u)
    const streams = await connector.streams()
    assert.equal(streams.items.length, 1)
    const page = await connector.backfill(streams.items[0]!, new Date(now - 90 * DAY).toISOString(), new Date(now).toISOString())
    const opened = page.items.find(r => r.id.endsWith('%2Fopened'))!
    const messages = page.items.filter(r => r.kind === 'message.created' && r !== opened)
    assert.ok(messages.length >= 3)
    assert.ok(messages.every(m => m.thread === opened.id))
    assert.equal(page.items.find(r => r.id.endsWith('comment%2F11'))?.isSelf, true)
    const reply = page.items.find(r => r.id.endsWith('review-comment%2F22'))!
    assert.match(String(reply.replyTo), /review-comment%2F21$/u)
    const state = page.items.find(r => r.kind === 'source.observed' && r.id.includes('commit%2Fabc1234def'))!
    const art = connector.projectPerception(state)
    assert.equal(art?.kind, 'artifact')
    assert.ok(art?.kind === 'artifact' && art.explicitRefs?.includes('acme/app#7') && art.explicitRefs.includes(opened.id))
    assert.equal(art?.kind === 'artifact' && art.audienceScope, 'repo:acme/app')
  })

  it('never writes', async () => {
    const connector = new GitHubReadConnector({ rest, clock: new VirtualClock(now) })
    assert.deepEqual(await connector.write(), { state: 'unsupported' })
  })
})

describe('source erasure', () => {
  it('forgets events only the erased connector delivered, with derived rows and empty situations', () => {
    const db = new DatabaseSync(':memory:')
    migrate(db, MIGRATIONS)
    const at = new Date(0).toISOString()
    const event = (id: string) => db.prepare('INSERT INTO events VALUES (?,?,?,?,?,?,?)').run(id, 's', 'message.created', '{}', `text ${id}`, at, at)
    event('e1'); event('e2')
    db.prepare('INSERT INTO message_receipts VALUES (?,?,?,?)').run('e1', 'slack', 'me', 0)
    db.prepare('INSERT INTO message_receipts VALUES (?,?,?,?)').run('e2', 'slack', 'me', 0)
    db.prepare('INSERT INTO message_receipts VALUES (?,?,?,?)').run('e2', 'mail', 'me', 0)
    db.prepare('INSERT INTO situations(situation_id, owner, title, first_seen_at, last_activity_at) VALUES (?,?,?,?,?)').run('sit1', 'owner', 't', 0, 0)
    db.prepare(`INSERT INTO situation_episodes(episode_id, owner, situation_id, source_kind, stream_id, audience_scope, start_ts, end_ts,
      event_refs_json, clean_digest, disentangle_mode, created_at) VALUES ('ep1','owner','sit1','im_subthread','s','group:s',0,0,'["e1"]','x','hard_anchor',0)`).run()
    const loops: string[] = []
    const report = eraseSourceEvents(db, 'slack', { owner: 'owner', loops: { eraseBySourceRefs: (_o, refs) => { loops.push(...refs); return refs.length } } })
    assert.equal(report.events, 1)
    assert.equal(report.episodes, 1)
    assert.equal(report.situations, 1)
    assert.deepEqual(loops, ['e1'])
    assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM events`).get()!.n, 1)
    assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM events_fts WHERE events_fts MATCH '"text e1"'`).get()!.n, 0)
  })
})
