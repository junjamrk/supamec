// All source responses are fixed in memory. Only Core and the loopback reader open sockets.
import assert from 'node:assert/strict'
import { setTimeout as pause } from 'node:timers/promises'
import { isolate } from './core.mjs'
import { startFixture } from './fixture-server.mjs'

async function checkArtifacts() {
  const judged = []
  const ticket = 'ORB-427'
  let unsafe = false
  const server = await startFixture({
    respond(body) {
      const payload = body.messages.findLast(m => m.role === 'user').content
      if (payload === 'OK') return 'OK'
      const input = JSON.parse(payload)
      unsafe ||= ['NEVER_READ', 'headBranch', 'headSha', 'mergeCommitSha'].some(s => JSON.stringify(input).includes(s))
      if (input.questions) {
        return { items: input.items.map(({ id, evidence }) => {
          const subject = JSON.parse(evidence)
          const { text } = subject
          const match = ['A', 'B'].find(label => subject[label]?.includes(ticket))
          judged.push({ id, text, match })
          return { id, answers: {
            needs_owner: false, commitment: false, worth_knowing: true,
            urgency: 'normal', same_matter: match ?? 'none', answered: false, should_speak: false,
          } }
        }) }
      }
      assert(input.evidence.messages)
      return { findings: input.evidence.messages.map(({ id, text }) => ({
        kind: 'change', id, summary: (text.includes(ticket) ? ticket + ' ' : '') + 'Review update',
        quote: text.split('\n')[0], related: null,
      })) }
    },
  })
  const core = await isolate({ allow: [server.url] })
  const { api, rows } = core
  const { createGitHubSource } = await import('../../packs/github/source.ts')
  const { createCodingPack } = await import('../../packs/coding/index.ts')
  const { githubPack } = await import('../../packs/github/index.ts')
  const now = Date.now()
  const ago = seconds => new Date(now - 1000 * seconds).toISOString()
  const review = {
    number: 3, title: 'Delivery review', state: 'open', html_url: 'https://fixture.invalid/lab/reviews/issues/3',
    repository_url: 'https://api.github.com/repos/lab/reviews', updated_at: ago(30),
    created_at: ago(90), body: 'Review moved to Friday', user: { login: 'reviewer' },
  }
  const timeline = [
    { event: 'commented', id: 4, actor: { login: 'reviewer' }, created_at: ago(80), body: ticket + ' Packing moved to Thursday' },
    { event: 'commented', id: 5, actor: { login: 'reviewer' }, created_at: ago(70), updated_at: ago(60), body: 'Updated packing list' },
    { event: 'assigned', id: 6, actor: { login: 'reviewer' }, assignee: { login: 'owner' }, created_at: ago(30) },
  ]
  const rest = {
    async get(path) {
      if (path === '/user') return { login: 'owner', id: 1 }
      assert.equal(path, '/repos/lab/reviews/issues/3')
      return review
    },
    async paginate(path) {
      if (path === '/search/issues') return [review]
      assert.equal(path, '/repos/lab/reviews/issues/3/timeline')
      return timeline
    },
  }
  let visible = true
  const coding = createCodingPack({ gitea: {
    origin: 'http://127.0.0.1:1', repo: 'lab/builds', pollIntervalMs: 30000,
    async fetchImpl(url, options) {
      const page = new URL(url)
      assert.equal(page.origin + page.pathname, 'http://127.0.0.1:1/api/v1/repos/lab/builds/pulls')
      assert.equal(page.searchParams.get('state'), 'all')
      assert.equal(page.searchParams.get('limit'), '50')
      assert(['1', '2'].includes(page.searchParams.get('page')))
      assert.equal(options.method, 'GET')
      return Response.json(visible && page.searchParams.get('page') === '1' ? [{
        number: 8, title: ticket + ' Build review', state: 'open', updated_at: ago(55), user: { login: 'reviewer' },
        head: { ref: 'NEVER_READ', sha: 'NEVER_READ' }, base: { ref: 'NEVER_READ' },
      }] : [])
    },
  } })
  const start = () => core.start({
    profile: 'full', connectors: undefined, packs: [githubPack, coding],
    sourceAdapters: [createGitHubSource(rest)],
    config: { proactivity: { briefingEnabled: false }, chatIntake: { idleFlushMs: 50, digestMs: 200 } },
  })
  const work = () => rows('SELECT source, event, revision, session, rules, lane, direct, judge_wait, judged_at, digest_wait, digest_at, graph_wait, projected_at FROM reading_items')
  const active = () => work().filter(row => !row.rules)
  async function wait(test, label) {
    for (let i = 0; i < 160; i++) {
      if (await test()) return
      await pause(50)
    }
    console.log('Fixture state:', {
      events: rows('SELECT kind,count(*) AS count FROM events GROUP BY kind'),
      queue: rows('SELECT source,rules,judge_wait,digest_wait,graph_wait,count(*) AS count FROM reading_items GROUP BY 1,2,3,4,5'),
      judged: judged.length, requests: server.calls.length,
    })
    assert.fail(label)
  }
  try {
    await start()
    assert.equal((await api('sources/github.user/install', 'POST', { step: 'connect' })).result.state, 'connected')
    await wait(() => active().length === 6 && active().every(row => row.judge_wait === 'no_reading_source'), 'all six current rows queued')
    assert.equal(active().filter(row => row.source === 'github-read').length, 5)
    assert.equal(active().filter(row => row.source === 'gitea-forge').length, 1)
    assert.equal(active().filter(row => row.revision).length, 1)
    assert.equal(server.calls.length, 0)
    console.log('PASS real GitHub installation and coding pack. Five current GitHub revisions and one Gitea state await a reader.')
    visible = false
    const { id, revision } = await api('models/connections', 'POST', {
      name: 'Artifact fixture', baseUrl: server.url, wireApi: 'chat', models: ['fixture-a'],
    })
    const assign = () => api('models/connections/uses', 'PUT', {
      purpose: 'reading', selected: { kind: 'provider', id, model: 'fixture-a' },
    })
    await assign()
    await wait(() => active().find(row => row.source === 'gitea-forge')?.judge_wait === 'permission', 'removed revision held')
    await wait(() => active().filter(row => row.source === 'github-read').every(row => row.judged_at), 'GitHub judgments')
    assert.equal(judged.length, 5)
    assert.equal(judged.filter(row => row.text === 'Updated packing list').length, 1)
    assert(!judged.some(row => row.text.includes('Build review')))
    console.log('PASS withheld Gitea revision did not reach the judge. Latest GitHub edit read once.')
    await wait(() => active().filter(row => row.source === 'github-read').every(row => row.digest_at && row.projected_at), 'GitHub graph')
    await core.stop()
    await start()
    await api('sources/github.user/install', 'POST', { step: 'connect' })
    await wait(() => active().find(row => row.source === 'gitea-forge')?.judge_wait === 'permission', 'permission checked after restart')
    assert.equal(judged.length, 5)
    visible = true
    await api('models/connections/test', 'POST', { id, revision, model: 'fixture-a' })
    await wait(() => active().every(row => row.digest_at && row.projected_at), 'all projected and digested')
    assert(!unsafe)
    assert.equal(judged.length, 6)
    // Wire IDs are deliberately local to a single request.
    assert.equal(new Set(judged.map(item => item.text)).size, 6)
    assert.equal(new Set(active().map(item => item.event)).size, 6)
    assert.equal(active().filter(row => row.direct).length, 0)
    assert.equal(rows('SELECT COUNT(*) AS count FROM reading_items WHERE draft IS NOT NULL')[0].count, 0)
    assert.equal(rows("SELECT COUNT(*) AS count FROM reading_findings WHERE kind='change'")[0].count, 6)
    const calls = rows("SELECT source,stage,count(*) AS count FROM model_usage WHERE origin='reading' GROUP BY 1,2")
    assert.equal(calls.reduce((n, row) => n + row.count, 0), server.calls.length - 1)
    assert.equal(rows("SELECT count(*) AS n FROM model_usage WHERE origin='owner' AND purpose='provider_test'")[0].n, 1)
    for (const source of ['github-read', 'gitea-forge']) {
      for (const stage of ['judge', 'digest']) assert(calls.some(row => row.source === source && row.stage === stage))
    }
    console.log('PASS projected fields only, six distinct judgments, six findings, no draft, metered by stage.', JSON.stringify(calls))
    const previous = active().find(row => row.event.includes('comment%2F4'))
    const next = active().find(row => row.source === 'gitea-forge')
    assert(previous && next)
    assert.equal(judged.filter(row => row.match).length, 1)
    assert(judged.some(row => row.text.includes('Build review') && row.match))
    const links = rows("SELECT event,target FROM reading_findings WHERE kind='link'")
    assert.equal(links.length, 1)
    assert.equal(links[0].event, next.event)
    assert.equal(links[0].target, previous.event)
    const merged = (await api('clues')).clues.find(clue =>
      clue.streams.some(s => s.startsWith('ref:github/')) && clue.streams.some(s => s.endsWith('/lab/builds/pulls/8')))
    assert(merged, 'both sources visible in the same clue')
    const detail = (await api('clues/' + merged.id)).clue
    for (const kind of ['artifact', 'episode']) {
      assert(detail.evidence.some(row => row.kind === kind && row.digest.includes(ticket)))
    }
    console.log('PASS one candidate-backed match. The clue API shows the earlier GitHub comment and later Gitea artifact together.')
    const count = server.calls.length
    await assign()
    await pause(350)
    assert.equal(server.calls.length, count)
    await api('sources/github.user/disconnect', 'POST', {})
    await wait(() => active().every(row => row.source === 'gitea-forge'), 'installation retired')
    assert.equal(active().length, 1)
    assert.equal(rows("SELECT count(*) AS n FROM reading_findings WHERE kind='link'")[0].n, 0)
    assert.equal(rows('SELECT count(*) AS n FROM reading_items WHERE candidates LIKE ?', '%' + previous.event + '%')[0].n, 0)
    assert.equal(rows("SELECT count(*) AS n FROM events WHERE kind='message.edited'")[0].n, 0)
    assert.equal(rows('SELECT count(*) AS n FROM model_usage')[0].n, count)
    assert(!(await api('clues')).clues.some(clue => clue.streams.some(s => s.startsWith('ref:github/'))))
    assert.equal(rows("SELECT count(*) AS n FROM situations WHERE synthesized_context LIKE '%Packing moved to Thursday%'")[0].n, 0)
    assert.equal(rows("SELECT count(*) AS n FROM artifacts_index WHERE artifact_key LIKE '%/lab/reviews/%'")[0].n, 0)
    console.log('PASS reassigning the reader causes no extra calls. Disconnecting the account removes its receipts and leaves Gitea intact.')
  } finally {
    await core.stop()
    await server.close()
  }
}

if (import.meta.main) await checkArtifacts()
