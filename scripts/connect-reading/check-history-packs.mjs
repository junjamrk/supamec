// Exercise the real pack readers with injected, deterministic protocol responses.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { Socket } from 'node:net'

async function checkHistoryPacks() {
  assert.equal(process.env.MEC_NETWORK_DISABLED, '1')
  assert(process.env.HOME && process.env.MEC_STATE_DIR)
  Socket.prototype.connect = () => { throw new Error('No network in history pack checks') }
  globalThis.fetch = () => { throw new Error('Unexpected fetch') }

  const epoch = new Date(0).toISOString()
  const now = Date.parse('2026-12-20T08:00:00.000Z')
  const day = 86400000
  const end = new Date(now).toISOString()
  const old = now - 600 * day
  const origin = 'http://127.0.0.1:1'

  async function pages(read) {
    const items = [], gaps = [], seen = new Set()
    let token
    do {
      const page = await read(token)
      items.push(...page.items)
      gaps.push(...page.gaps)
      token = page.next
      if (token) {
        assert(!seen.has(token) && seen.size < 500, 'Pagination did not make progress')
        seen.add(token)
      }
    } while (token)
    return { items, gaps }
  }

  const { GitHubReadConnector, githubStreamRef } = await import('../../packs/github/connector.ts')
  const { createGitHubRest } = await import('../../packs/github/rest.ts')
  const issue = (number, ms, repo = 'fixture/history') => ({
    number, title: 'Archived issue', html_url: 'https://fixture.invalid/issues/' + number,
    repository_url: 'https://api.github.com/repos/' + repo, updated_at: new Date(ms).toISOString(),
    created_at: new Date(ms - day).toISOString(), user: { login: 'peer' },
  })
  function github(rows, incomplete = false) {
    let time = now, user = 1
    const searches = []
    const rest = createGitHubRest({
      origin, token: () => randomUUID(),
      async fetchFn(input, init) {
        assert.equal(init.redirect, 'error')
        const { pathname, searchParams: q } = new URL(input)
        if (pathname === '/user') return Response.json({ login: 'owner', id: user })
        if (pathname === '/repos/fixture/history/issues/1') return Response.json(rows[0])
        if (pathname.endsWith('/timeline')) {
          const page = Number(q.get('page') ?? 1)
          assert.equal(q.get('per_page'), '100')
          const event = { event: 'commented', id: page, created_at: new Date(old + page * 1000).toISOString(), body: 'Comment' }
          return Response.json([event], { headers: page < 54
            ? { link: '<' + origin + pathname + '?per_page=100&page=' + (page + 1) + '>; rel="next"' } : {} })
        }
        assert.equal(pathname, '/search/issues')
        const query = q.get('q')
        assert.match(query, /\binvolves:owner\b/)
        assert.match(query, /repo:fixture\/history\b/)
        const match = /updated:([^\s]+)\.\.([^\s]+)/.exec(query)
        assert(match)
        const from = Date.parse(match[1]), until = Date.parse(match[2]) + 999
        const page = Number(q.get('page')), size = Number(q.get('per_page'))
        assert.equal(size, until - from === 999 && page === 1 ? 1 : 100)
        assert(page > 0 && page <= 10)
        assert.equal(q.get('sort'), 'updated')
        assert.equal(q.get('order'), 'desc')
        searches.push({ from, until, page })
        const hits = rows.filter(row => Date.parse(row.updated_at) >= from && Date.parse(row.updated_at) <= until)
        return Response.json({ total_count: hits.length, incomplete_results: incomplete,
          items: hits.slice((page - 1) * size, page * size) })
      },
    })
    const reader = new GitHubReadConnector({ clock: { now: () => new Date(time) }, rest, repositories: ['fixture/history'] })
    return { reader, searches, switchUser() { user++; time += 61000 } }
  }

  {
    const fixtures = Array.from({ length: 2223 }, (_, i) => issue(i + 1, old - Math.floor(i / 3) * 1000))
    const { reader, searches } = github(fixtures)
    assert.equal((await reader.streams()).items.length, 0)
    assert.equal(searches[0].from, now - 90 * day)
    reader.commitPoll()
    const archive = await pages(token => reader.streams(token, true))
    assert.equal(searches[1].from, 0)
    assert.equal(archive.items.length, fixtures.length)
    assert.equal(new Set(archive.items).size, fixtures.length)
    assert.equal(archive.items.at(-1), githubStreamRef('fixture/history', fixtures.length))
    assert.deepEqual(archive.gaps, [])
    assert.equal((await reader.backfill(archive.items[0], epoch, end)).items.length, 56)
    reader.commitPoll()
    assert.equal((await reader.streams(undefined, true)).items.length, 0)
    assert.equal(searches.at(-1).from, now - 5 * 60000)
    console.log('PASS GitHub 2223 issues, time boundaries, 54 timeline pages, committed poll overlap')
  }

  {
    const fixtures = Array.from({ length: 1001 }, (_, i) => issue(i + 1, old))
    fixtures.push(issue(1002, old - 120000))
    const { reader } = github(fixtures)
    const archive = await pages(token => reader.streams(token, true))
    assert.equal(archive.items.length, 1001)
    assert.equal(archive.items.at(-1), githubStreamRef('fixture/history', 1002))
    assert.deepEqual(archive.gaps.map(gap => [gap.reason, Date.parse(gap.from), Date.parse(gap.to)]),
      [['github_search_cap', old, old + 999]])
    const atLimit = github(fixtures.slice(1))
    const complete = await pages(token => atLimit.reader.streams(token, true))
    assert.equal(complete.items.length, 1001)
    assert.deepEqual(complete.gaps, [])
    const partial = github([issue(3, old), issue(4, old, 'fixture/hidden')], true)
    const result = await partial.reader.streams(undefined, true)
    assert.deepEqual(result.items, [githubStreamRef('fixture/history', 3)])
    assert.deepEqual(result.gaps.map(gap => gap.reason), ['github_search_incomplete'])
    assert.deepEqual((await partial.reader.backfill(githubStreamRef('fixture/hidden', 4), epoch, end)).items, [])
    const changed = github(fixtures)
    const first = await changed.reader.streams(undefined, true)
    assert(first.next)
    await assert.rejects(changed.reader.streams('forged'), /continuation/)
    changed.switchUser()
    await assert.rejects(changed.reader.streams(first.next), /continuation/)
    console.log('PASS GitHub same second 1000 complete / 1001 gap, older records retained, incomplete result, repo and account scope')
  }

  {
    for (const next of [origin + '/timeline?per_page=100', origin + '/timeline?per_page=101', 'https://fixture.invalid/timeline']) {
      let calls = 0
      const rest = createGitHubRest({ origin, token: () => randomUUID(), async fetchFn() {
        assert.equal(++calls, 1)
        return Response.json([], { headers: { link: '<' + next + '>; rel="next"' } })
      } })
      await assert.rejects(rest.paginate('/timeline'), /pagination/)
      assert.equal(calls, 1)
    }
    console.log('PASS GitHub repeated, oversized and off-origin next links refused')
  }

  {
    const { createGiteaPullsConnector } = await import('../../packs/coding/gitea.ts')
    const endpoint = origin + '/api/v1/repos/fixture/code/pulls'
    const repository = 'fixture/code'
    const pulls = Array.from({ length: 133 }, (_, i) => ({
      number: i + 1, state: 'closed', title: 'Archived change', updated_at: new Date(old - i * 1000).toISOString(),
    }))
    for (const style of ['link', 'total', 'silent', 'repeated', 'incomplete', 'malformed', 'forbidden']) {
      let calls = 0
      const connector = createGiteaPullsConnector({ origin, repo: repository, async fetchImpl(input, options) {
        const url = new URL(input)
        assert.equal(url.origin + url.pathname, endpoint)
        assert.equal(options.method, 'GET')
        assert.equal(options.redirect, 'error')
        assert.equal(url.searchParams.get('state'), 'all')
        assert.equal(url.searchParams.get('limit'), '50')
        const page = Number(url.searchParams.get('page'))
        assert.equal(page, ++calls)
        assert(page <= 8)
        const rows = pulls.slice((page - 1) * 20, page * 20)
        const headers = {}
        if (style === 'link') headers.link = page * 20 < pulls.length
          ? '<' + endpoint + '?state=all&page=' + (page + 1) + '>; rel="next"' : '<' + endpoint + '?page=6>; rel="prev"'
        if (style === 'total') headers['x-total-count'] = String(pulls.length)
        if (style === 'malformed') headers.link = '<https://fixture.invalid/redirect?page=2>; rel="next"'
        if (style === 'incomplete') headers['x-total-count'] = '134'
        if (style === 'repeated') return Response.json(pulls.slice(0, 20))
        if (style === 'forbidden') return new Response(null, { status: 404 })
        return Response.json(rows, { headers })
      } })
      const [stream] = (await connector.streams()).items
      const result = await pages(token => connector.backfill(stream, epoch, end, token))
      if (['repeated', 'malformed', 'forbidden', 'incomplete'].includes(style)) {
        assert.equal(result.gaps.length, 1)
        assert.equal(calls, { repeated: 2, malformed: 1, forbidden: 1, incomplete: 8 }[style])
      } else {
        assert.deepEqual(result.gaps, [])
        assert.equal(result.items.length, pulls.length)
        assert.equal(new Set(result.items.map(row => row.id)).size, pulls.length)
        assert.equal(calls, style === 'silent' ? 8 : 7)
      }
      await assert.rejects(connector.backfill(stream, epoch, end, 'forged'), /continuation/)
    }
    console.log('PASS Gitea 133 archived pulls, 20-row server clamp, Link / total / no headers, gaps on stall and lost access')
  }

  {
    const { SlackUserConnector } = await import('../../packs/slack/connector.ts')
    const { slackReadScopes } = await import('../../packs/slack/manifest.ts')
    const sec = ms => (ms / 1000).toFixed(6)
    const thread = sec(old)
    const msg = { type: 'message', text: 'Old message', user: 'UPEER' }
    let replyCalls = 0, repeat = false
    const slack = new SlackUserConnector({
      owner: 'owner', current: () => true, now: () => now,
      installation: { teamId: 'TTEAM', userId: 'UOWNER', scopes: slackReadScopes, userToken: randomUUID() },
      config: { excludeConversations: ['CHIDDEN'] },
      api: { async call(method, args) {
        switch (method) {
          case 'auth.test': return { team_id: 'TTEAM', user_id: 'UOWNER', response_metadata: { scopes: slackReadScopes } }
          case 'users.conversations': return { channels: [
            { id: 'CROOM', is_member: true }, { id: 'CHIDDEN', is_member: true },
            { id: 'CLEFT', is_member: false }, { id: 'CARCHIVED', is_archived: true },
          ] }
          case 'conversations.history':
            assert.equal(args.oldest, '0.000000')
            assert.equal(args.channel, 'CROOM')
            if (args.cursor) return { messages: [{ ...msg, ts: sec(old - day) }] }
            return { messages: [{ ...msg, ts: thread, thread_ts: thread, reply_count: 57, latest_reply: sec(old + 57000) }],
              response_metadata: { next_cursor: 'older' } }
          case 'conversations.replies': {
            assert.equal(args.ts, thread)
            const i = Number(args.cursor ?? 1)
            replyCalls++
            return { messages: [{ ...msg, ts: sec(old + i * 1000), thread_ts: thread }],
              response_metadata: { next_cursor: repeat ? '2' : i < 57 ? String(i + 1) : '' } }
          }
          default: throw new Error('Unexpected Slack method')
        }
      } },
    })
    const directory = (await slack.streams()).items
    assert.equal(directory.length, 1)
    const archive = await pages(token => slack.backfill(directory[0], epoch, end, token))
    assert.equal(archive.items.length, 59)
    assert.equal(replyCalls, 57)
    assert.deepEqual(archive.gaps, [])
    repeat = true
    await assert.rejects(slack.backfill(directory[0], epoch, end), /incomplete/)
    assert.equal(replyCalls, 59)
    console.log('PASS Slack 57 thread pages, older room page, explicit exclusions, loop detected')
  }

  {
    const { TelegramUserConnector } = await import('../../packs/telegram/connector.ts')
    const peer = '2002'
    const messages = Array.from({ length: 230 }, (_, i) => ({
      id: 230 - i, date: old / 1000 - i, out: false, sender: peer, peer, text: 'Old message', entities: [],
    }))
    let repeat = false
    const connector = new TelegramUserConnector({
      owner: 'owner', now: () => now, isCurrent: () => true,
      installation: { userId: '1001', label: 'Owner', apiId: 12, session: randomUUID() },
      config: { excludePeers: ['3003'], includeBroadcastChannels: false },
      api: {
        async me() { return { id: '1001' } },
        async dialogs() { return [{ id: peer, kind: 'user' }, { id: '3003', kind: 'group' }, { id: '-1001234567891', kind: 'channel' }] },
        async history(id, options) {
          assert.equal(id, peer)
          if (!options.offsetId) assert.equal(options.offsetDate, now / 1000 + 1)
          return messages.filter(m => repeat || !options.offsetId || m.id < options.offsetId).slice(0, options.limit)
        },
      },
    })
    const directory = (await connector.streams()).items
    assert.equal(directory.length, 1)
    const read = token => connector.backfill(directory[0], epoch, end, token)
    const archive = await pages(read)
    assert.equal(archive.items.length, messages.length)
    assert.deepEqual(archive.gaps, [])
    repeat = true
    assert.equal((await pages(read)).gaps.length, 1)
    console.log('PASS Telegram all 230 old messages, excluded peers stay private, repeated offset reports a gap')
  }

  {
    const { createLazyLarkxReadConnector } = await import('../../packs/feishu/connectors/feishu/live.ts')
    const { officeSession } = await import('../../packs/office-sources/session.ts')
    const rows = Array.from({ length: 253 }, (_, i) => ({
      chat_id: '42', msg_id: String(1001 + i), sender_id: '12', sender_name: 'Peer', msg_type_name: 'TEXT',
      content: 'Old message', position: i + 1, create_time: old / 1000 + i,
    }))
    const reader = createLazyLarkxReadConnector({
      tenant: 'local', account: 'default', python: 'unused', home: 'unused', roomIds: ['42'], lease: () => () => {},
      client: {
        async me() { return { account: 'default', region: 'feishu', hasLogin: true, userId: '11' } },
        async chats() { return [{ chatId: '42', type: 2 }, { chatId: '43', type: 1 }] },
        async history(id, { start, count }) {
          assert.equal(id, '42')
          return start ? rows.slice(start - 1, start - 1 + count) : rows.slice(-count)
        },
        async messages(id, { limit }) { return rows.slice(-limit) },
      },
    })
    let visible = true
    const office = officeSession({ reader, active: () => visible })
    const directory = (await office.streams(undefined, true)).items
    assert.equal(directory.length, 1)
    const archive = await pages(token => office.backfill(directory[0], epoch, end, token))
    assert.equal(archive.items.length, rows.length)
    assert.deepEqual(archive.gaps, [])
    visible = false
    await assert.rejects(office.backfill(directory[0], epoch, end))
    console.log('PASS Office and Feishu position history, 253 old messages, explicit room and revocation')
  }
}

if (import.meta.main) await checkHistoryPacks()
