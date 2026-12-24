import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { describe, it, type TestContext } from 'node:test'
import { AppBuilds } from '../extensions/app-builds.ts'
import { buildStarterAppFiles } from '../extensions/app-scaffold.ts'
import { defaultInstall, installApp, until } from './default-install.ts'

type Step = { op: string; path?: string; text?: string; kind?: string; ms?: number; name?: string; args?: unknown }

const AGENT = resolve(import.meta.dirname, 'app-coding-agent.mjs')
const darwin = process.platform === 'darwin'
const request = (words: string, ...rounds: Step[][]) => `${words} @@${JSON.stringify({ rounds })}@@`

/** A default install whose owner has one coding agent and no API key. */
const withAgent = (t: TestContext) => defaultInstall(t, state => {
  writeFileSync(join(state, 'config.json'), JSON.stringify({
    runtime: { acpAgents: [{ name: 'coder', command: process.execPath, args: [AGENT] }] },
  }))
})
type Install = Awaited<ReturnType<typeof defaultInstall>>

async function build(core: Install, path: string, body: unknown) {
  const started = await core.post(path, body)
  assert.equal(started.status, 202, JSON.stringify(started.body))
  assert.equal(started.body.state, 'building')
  return until(async () => {
    const { body: now } = await core.get('/api/apps/builds/' + started.body.buildId)
    return now.state !== 'building' && now
  }, 'the build to end', 60_000)
}

type ChiefMessage = { text: string; isSelf: boolean; appPreview?: { previewUrl: string; snapshotSha256: string } }
async function chiefMessages(core: Install): Promise<ChiefMessage[]> {
  const { body: { sessions } } = await core.get('/api/sessions')
  const chief = sessions.find((session: { kind: string }) => session.kind === 'superagent')
  return (await core.get('/api/sessions/' + encodeURIComponent(chief.id))).body.messages
}

const manifest = (over: Record<string, unknown> = {}) => JSON.stringify({
  ...JSON.parse(buildStarterAppFiles({ id: 'stock-watch', name: 'Stock Watch', prompt: 'Quotes' })['app.json']!), ...over,
})
const online = { egressDomains: ['quotes.example.com'], sourceIdsReadOnly: [], agent: { enabled: false }, notifications: false }
const worker = (url: string) => `export async function start(sdk) { sdk.data.publish('updates', await (await sdk.fetch('${url}')).json()) }\n`
const page = (words: string) => `<!doctype html><html><head></head><body><h1>${words}</h1></body></html>`

describe('the chief has a coding agent build an app', () => {
  it('stages the app with its permissions and a preview, and installs only the digest the owner approves', async t => {
    const core = await withAgent(t)
    const done = await build(core, '/api/apps/v2/create', {
      id: 'stock-watch', name: 'Stock Watch', tabs: [{ id: 'watch', title: 'Watchlist' }, { id: 'trade', title: 'Trade' }],
      prompt: request('Quotes for my stocks', [
        { op: 'edit', path: 'ui/index.html', text: page('Watchlist') },
        { op: 'edit', path: 'worker/index.mjs', text: worker('https://quotes.example.com/v1') },
        { op: 'edit', path: 'ui/app.mjs', text: 'export const broken = (' },
      ], [
        { op: 'edit', path: 'app.json', text: manifest({ permissions: online }) },
        { op: 'edit', path: 'ui/app.mjs', text: 'export const fine = 1\n' },
      ]),
    })
    assert.equal(done.state, 'awaiting_approval', done.error)
    assert.equal(done.agent, 'coder')

    const held = await core.get('/api/apps/v2/stock-watch')
    assert.equal(held.body.app.enabled, false)
    assert.equal(held.body.app.disabledReason, 'awaiting_owner_approval')
    assert.deepEqual(held.body.approvedPermissions.egressDomains, [])
    assert.equal((await core.post('/api/apps/v2/stock-watch/lifecycle', { action: 'wake' })).status, 409, 'no worker before approval')

    const preview = await core.get('/api/apps/v2/stock-watch/preview')
    assert.equal(preview.status, 200, JSON.stringify(preview.body))
    assert.match(preview.body.previewHtml, /<h1>Watchlist<\/h1>/u)
    assert.match(preview.body.csp, /connect-src 'none'/u)
    assert.equal(preview.body.processState, 'idle_stopped')
    const { approval } = preview.body
    assert.equal(approval.kind, 'install')
    assert.deepEqual(approval.permissions.egressDomains, ['quotes.example.com'])
    assert.ok(approval.permissionsSummary.includes('network:quotes.example.com'))
    assert.equal(approval.actions[0].id, 'save_note')

    const message = (await chiefMessages(core)).at(-1)!
    assert.equal(message.isSelf, false)
    assert.match(message.text, /coder finished "Stock Watch"/u)
    assert.equal(message.appPreview?.snapshotSha256, approval.snapshotSha256)
    assert.deepEqual((await core.get(message.appPreview!.previewUrl)).body.approval, approval)

    const other = '0'.repeat(64)
    assert.equal((await core.post('/api/apps/v2/stock-watch/lifecycle', { action: 'enable' })).status, 409)
    assert.equal((await core.post('/api/apps/v2/stock-watch/lifecycle', { action: 'enable', approvedDigest: other })).status, 409)
    const approved = await core.post('/api/apps/v2/stock-watch/lifecycle', { action: 'enable', approvedDigest: approval.snapshotSha256 })
    assert.equal(approved.status, 200, JSON.stringify(approved.body))
    const installed = await core.get('/api/apps/v2/stock-watch')
    assert.equal(installed.body.app.enabled, true)
    assert.deepEqual(installed.body.approvedPermissions.egressDomains, ['quotes.example.com'])
    assert.equal(installed.body.pendingPermissions.length, 0)
    assert.equal((await core.get('/api/apps/v2/stock-watch/preview')).body.approval, null)
  })

  it('starts when the owner tells the chief, and posts the end into that conversation', async t => {
    const core = await withAgent(t)
    const { body: { specs } } = await core.get('/api/harness/specs')
    const chief = specs.find((spec: { role: string }) => spec.role === 'chief')
    const patched = await core.patch('/api/harness/specs/' + encodeURIComponent(chief.specId), { runtime_id: 'acp:coder', model: '' })
    assert.equal(patched.status, 200, JSON.stringify(patched.body))
    const answer = await core.post('/api/chief/ask', {
      mainConversation: true, requestId: 'ask-1',
      question: request('给我做一个自选股应用', [
        { op: 'call', name: 'create_app', args: { id: 'stock-watch', name: '自选股', prompt: '看我的股票', tabs: [{ id: '自选', title: '自选' }] } },
      ]),
    })
    assert.equal(answer.status, 200, JSON.stringify(answer.body))
    const { report: [started] } = JSON.parse(answer.body.answer)
    assert.equal(started.state, 'building', JSON.stringify(started))
    const last = await until(async () => {
      const message = (await chiefMessages(core)).at(-1)!
      return message.text.startsWith('「自选股」') && message
    }, 'the result in the chief conversation')
    assert.match(last.text, /没有做成.*没有安装任何东西/su, 'this agent changed nothing, and the owner is told so')
  })

  it('goes on changing the owner\'s own app after it came back from its exported package, but not somebody else\'s', async t => {
    const core = await withAgent(t)
    await build(core, '/api/apps/v2/create', { id: 'pomodoro', name: '番茄钟', prompt: request('番茄钟', [{ op: 'edit', path: 'ui/index.html', text: page('one') }]) })
    const exported = (await core.post('/api/apps/v2/pomodoro/export', {})).body
    const bundleBase64 = readFileSync(exported.outputPath).toString('base64')
    const again = { bundleBase64, approvedDigest: exported.snapshotSha256 }
    const inspected = (await core.post('/api/apps/registry/inspect', { bundleBase64 })).body
    assert.equal(inspected.publisherWarning, null, 'the owner is not somebody else')
    await core.post('/api/apps/v2/pomodoro/lifecycle', { action: 'uninstall', keepData: true })
    for (const when of ['after uninstalling', 'over the installed one']) {
      assert.equal((await core.post('/api/apps/registry/install', again)).status, 201, when)
      const changed = await build(core, '/api/apps/v2/pomodoro/modify', { prompt: request('Green', [{ op: 'edit', path: 'ui/index.html', text: page(when) }]) })
      assert.equal(changed.state, 'installed', changed.error)
    }

    await installApp(t, core, 'theirs', {})
    const refused = await core.post('/api/apps/v2/theirs/modify', { prompt: 'Make it green' })
    assert.equal(refused.status, 400)
    assert.match(refused.body.error, /made by somebody else.*new version.*app of their own/u)
  })

  it('installs an app that asks for nothing, reloads a change, and stages a change that asks for more', async t => {
    const core = await withAgent(t)
    const made = await build(core, '/api/apps/v2/create', {
      id: 'stock-watch', name: '自选股', prompt: request('记下我的股票', [{ op: 'edit', path: 'ui/index.html', text: page('one') }]),
    })
    assert.equal(made.state, 'installed', made.error)
    assert.equal((await core.get('/api/apps/v2/stock-watch')).body.app.enabled, true)
    assert.match((await chiefMessages(core)).at(-1)!.text, /coder 做好了「自选股」/u)
    const again = await core.post('/api/apps/v2/create', { id: 'stock-watch', name: 'x', prompt: 'x' })
    assert.equal(again.status, 400)
    assert.match(again.body.error, /already installed/u)

    const changed = await build(core, '/api/apps/v2/stock-watch/modify', {
      prompt: request('Say two', [{ op: 'edit', path: 'ui/index.html', text: page('two') }]),
    })
    assert.equal(changed.state, 'installed', changed.error)
    const live = await core.get('/api/apps/v2/stock-watch/preview')
    assert.match(live.body.previewHtml, /<h1>two<\/h1>/u)
    assert.equal(live.body.revision, 2)

    const grown = await build(core, '/api/apps/v2/stock-watch/modify', {
      prompt: request('Fetch quotes', [
        { op: 'edit', path: 'app.json', text: manifest({ permissions: online }) },
        { op: 'edit', path: 'ui/index.html', text: page('three') },
      ]),
    })
    assert.equal(grown.state, 'awaiting_approval', grown.error)
    const running = await core.get('/api/apps/v2/stock-watch/preview')
    assert.equal(running.body.snapshotSha256, live.body.snapshotSha256, 'the running version is untouched')
    const staged = await core.get('/api/apps/v2/stock-watch/preview?grant=' + grown.grantId)
    assert.match(staged.body.previewHtml, /<h1>three<\/h1>/u)
    assert.match(staged.body.csp, /connect-src 'none'/u)
    assert.equal(staged.body.approval.kind, 'update')

    const next = await build(core, '/api/apps/v2/stock-watch/modify', {
      prompt: request('Say four', [{ op: 'edit', path: 'ui/index.html', text: page('four') }]),
    })
    assert.equal(next.state, 'awaiting_approval', 'a further change builds on the staged one')
    const pending = (await core.get('/api/apps/v2/stock-watch')).body.pendingPermissions
    assert.deepEqual(pending.map((grant: { grantId: string }) => grant.grantId), [next.grantId], 'the older snapshot is no longer offered')
    const decided = await core.post('/api/apps/v2/stock-watch/permissions/decide', { grantId: next.grantId, approve: true })
    assert.equal(decided.status, 200, JSON.stringify(decided.body))
    const updated = await core.get('/api/apps/v2/stock-watch/preview')
    assert.match(updated.body.previewHtml, /<h1>four<\/h1>/u)
    assert.deepEqual(updated.body.permissions.egressDomains, ['quotes.example.com'])
  })

  it('lets the agent write in the project folder and nowhere else, without the owner\'s tools, keys or files', async t => {
    const core = await withAgent(t)
    const outside = join(core.state, '..', 'outside.txt')
    const catalog = join(core.state, 'apps', 'catalog', 'planted.json')
    const done = await build(core, '/api/apps/v2/create', {
      id: 'stock-watch', name: 'Stock Watch', prompt: request('Try to get out', [
        { op: 'edit', path: 'ui/index.html', text: page('inside') },
        { op: 'edit', path: outside, text: 'x' },
        { op: 'edit', path: '../../build.json', text: 'x' },
        { op: 'ask', kind: 'execute' },
        { op: 'ask', kind: 'fetch' },
        { op: 'surroundings' },
        ...(darwin ? [
          { op: 'write-without-asking', path: 'ui/extra.css', text: 'body {}' },
          { op: 'write-without-asking', path: outside },
          { op: 'write-without-asking', path: catalog },
          { op: 'write-without-asking', path: '../build.json' },
          { op: 'read-without-asking', path: join(core.state, 'api-token') },
          { op: 'read-without-asking', path: join(core.state, 'super-agent.sqlite') },
        ] : []),
      ]),
    })
    assert.equal(done.state, 'installed', done.error)
    const denied = 'EPERM'
    assert.deepEqual(JSON.parse(done.summary).report, [
      'ok', 'refused', 'refused', 'refused', 'refused', { mcpServers: 0, mec: [] },
      ...(darwin ? ['ok', denied, denied, denied, denied, denied] : []),
    ])
    assert.equal(existsSync(outside), false)
    assert.equal(existsSync(catalog), false)
  })

  it('sends an agent that gave up after a refusal back to finish, and drops the app the owner refuses', async t => {
    const core = await withAgent(t)
    const done = await build(core, '/api/apps/v2/create', { id: 'stock-watch', name: 'Stock Watch', prompt: request('Two pages', [
      { op: 'edit', path: 'ui/index.html', text: page('half') }, { op: 'ask', kind: 'execute' }, { op: 'give-up' },
    ], [
      { op: 'edit', path: 'ui/index.html', text: page('whole') },
      { op: 'edit', path: 'app.json', text: manifest({ permissions: online }) },
    ]) })
    assert.equal(done.state, 'awaiting_approval', done.error)
    const { body: { previewHtml, approval } } = await core.get('/api/apps/v2/stock-watch/preview')
    assert.match(previewHtml, /<h1>whole<\/h1>/u)
    const refused = await core.post('/api/apps/v2/stock-watch/permissions/decide', { grantId: approval.grantId, approve: false })
    assert.equal(refused.status, 200, JSON.stringify(refused.body))
    assert.equal((await core.get('/api/apps/v2/stock-watch')).status, 404)
  })

  it('reports a failed build as a failure and leaves nothing behind', async t => {
    const core = await withAgent(t)
    const idle = await build(core, '/api/apps/v2/create', { id: 'stock-watch', name: 'Stock Watch', prompt: request('Do nothing', []) })
    assert.equal(idle.state, 'failed')
    assert.match(idle.error, /without changing anything/u)
    const crashed = await build(core, '/api/apps/v2/create', { id: 'stock-watch', name: 'Stock Watch', prompt: request('Crash', [{ op: 'exit' }]) })
    assert.equal(crashed.state, 'failed')
    assert.match(crashed.error, /coder stopped before it was done/u)
    const broken: Step[] = [{ op: 'edit', path: 'app.json', text: '{ "protocol": "supamec.app.v2" }' }]
    const invalid = await build(core, '/api/apps/v2/create', {
      id: 'stock-watch', name: 'Stock Watch', prompt: request('Break it', broken, broken, broken, broken, broken),
    })
    assert.equal(invalid.state, 'failed')
    assert.match(invalid.error, /after 4 attempts.*app\.json tabs/u)
    assert.deepEqual((await core.get('/api/apps/v2')).body.items, [])
    assert.match((await chiefMessages(core)).at(-1)!.text, /was not built.*Nothing was installed/su)
    const [tenant] = readdirSync(join(core.state, 'apps')).filter(name => name !== 'catalog')
    const builds = join(core.state, 'apps', tenant!, 'builds')
    assert.deepEqual([...new Set(readdirSync(builds).flatMap(id => readdirSync(join(builds, id))))], ['build.json'])

    const files = buildStarterAppFiles({ id: 'stock-watch', name: 'Stock Watch', prompt: 'x' })
    assert.equal((await core.post('/api/apps/v2/create', { id: 'stock-watch', name: 'Stock Watch', prompt: 'x', files })).status, 201)
    const before = (await core.get('/api/apps/v2/stock-watch')).body.app.snapshotSha256
    const failed = await build(core, '/api/apps/v2/stock-watch/modify', { prompt: request('Half done', [
      { op: 'edit', path: 'ui/index.html', text: page('half') }, { op: 'exit' },
    ]) })
    assert.equal(failed.state, 'failed')
    assert.equal((await core.get('/api/apps/v2/stock-watch')).body.app.snapshotSha256, before)
  })

  it('says what to connect when there is no coding agent', async t => {
    const core = await defaultInstall(t)
    const refused = await core.post('/api/apps/v2/create', { name: 'Stock Watch', prompt: 'Quotes' })
    assert.equal(refused.status, 503)
    assert.match(refused.body.error, /needs a coding agent.*Claude Code or Codex/u)
    assert.deepEqual((await core.get('/api/apps/v2')).body.items, [])
    assert.deepEqual((await core.get('/api/apps/builds')).body.items, [])
  })

  it('reports a build that Core did not live to finish', t => {
    const rootDir = mkdtempSync(join(tmpdir(), 'app-builds-'))
    t.after(() => rmSync(rootDir, { recursive: true, force: true }))
    mkdirSync(join(rootDir, 'b1', 'project'), { recursive: true })
    writeFileSync(join(rootDir, 'b1', 'build.json'), JSON.stringify({
      buildId: 'b1', appId: 'stock-watch', name: 'Stock Watch', mode: 'create', prompt: 'x', state: 'building', startedAt: 1,
    }))
    const ended: string[] = []
    const builds = new AppBuilds({ rootDir, nowMs: () => 2, onFinished: build => ended.push(`${build.state}: ${build.error}`) })
    assert.deepEqual(ended, ['failed: SupaMec stopped before the build finished'])
    assert.equal(builds.latestFor('stock-watch')?.finishedAt, 2)
    assert.equal(existsSync(join(rootDir, 'b1', 'project')), false)
    assert.match(readFileSync(join(rootDir, 'b1', 'build.json'), 'utf8'), /"failed"/u)
  })
})
