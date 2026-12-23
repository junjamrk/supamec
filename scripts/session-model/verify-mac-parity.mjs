// Capture the Mac surface for each of the 33 step-2 web pages, on the same Core answers the web captures used.
// The parity Core (parity-core.mjs) answers every read it recorded. Anything else (Mac-only reads, writes) goes to a
// disposable real demo Core, and is listed in requests.json so the comparison can say which parts did not come from
// the shared record. The walk itself is the `parity` scenario in NativeSessionCheck.swift.
// node scripts/session-model/verify-mac-parity.mjs <check binary> <output dir> [zh|en] [light|dark] [wide|compact] [--switch --against=<dir>]
//   --switch            launch in the other language and switch to [zh|en] through the app's own control while it runs
//   --against=<dir>     compare each page's accessible text (texts.json) with a fresh launch's walk in <dir>
import { immutableMap } from '../../core/sdk/collections.ts'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { nativeProgram } from './native-program.mjs'
import { once } from 'node:events'
import { mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { join, resolve } from 'node:path'
import { withDemo } from './demo-driver.mjs'
import { parityResponses } from './parity-core.mjs'
import { setLanguageMode, t } from '../../clients/supamec-web/public/i18n.js'

const positional = process.argv.slice(2).filter(arg => !arg.startsWith('--'))
const [executable, directory, language = 'zh', appearance = 'light', layout = 'wide'] = positional
const switching = process.argv.includes('--switch')
const against = process.argv.find(arg => arg.startsWith('--against='))?.slice('--against='.length)
assert(['zh', 'en'].includes(language) && ['light', 'dark'].includes(appearance) && ['wide', 'compact'].includes(layout))
const program = realpathSync(executable)
mkdirSync(directory, { recursive: true })
const output = realpathSync(directory)
assert(!readdirSync(output).some(file => file.endsWith('.png') || file === 'texts.json'), 'Use a new capture directory')
const resources = realpathSync(resolve(import.meta.dirname, '../../clients/supamec-mac/.build/debug'))
const port = Number(process.env.MAC_PARITY_PORT ?? 5440)
assert(port >= 5440 && port <= 5459, 'Mac parity ports are 5440–5459')
// Core now derives an avatar for every session (core/sessions/avatar.ts); the shared record has them only for people
// and groups, so fill the rest with Core's own derivation, as a real Core would answer.
const { sessionAvatar } = await import('../../core/sessions/avatar.ts')
const responses = parityResponses(language)
const specAvatar = immutableMap((responses['/api/harness/specs']?.specs ?? []).map(spec => [spec.specId, spec.avatar]))
const withAvatar = record => record && !record.avatar
  ? { ...record, avatar: sessionAvatar({ id: record.id, kind: record.kind, title: record.title, key: [record.id], avatar: specAvatar.get(record.specId) }) }
  : record
for (const [key, body] of Object.entries(responses)) {
  if (key === '/api/sessions') body.sessions = body.sessions.map(withAvatar)
  else if (/^\/api\/sessions\/[^/]+$/u.test(key) && body?.session) body.session = withAvatar(body.session)
}
const recorded = immutableMap(Object.entries(responses))
const PAGES = [
  'chief', 'setup-chief', 'assistant-codex', 'setup-codex', 'assistant-claude', 'setup-claude', 'assistant-opencode',
  'setup-opencode', 'brain-you', 'brain-knowledge', 'brain-skills', 'brain-cli', 'brain-learning', 'oc_demo_lin',
  'oc_demo_zhou', 'sl_chen', 'tg_zhao', 'oc_demo_group', 'gh', 'trade', 'code', 'code-diff', 'tasks', 'canvas-project',
  'canvas-person', 'canvas-stage', 'settings-market', 'settings-sources', 'settings-assistants', 'settings-models',
  'settings-eager', 'settings-more', 'collapsed',
]

await withDemo([], async host => {
  const requests = []
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1')
    if (url.pathname === '/api/events') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store' })
      res.write(': connected\n\n')
      return
    }
    const key = url.pathname + url.search
    const body = req.method === 'GET' ? recorded.get(key) ?? recorded.get(url.pathname) : undefined
    if (body !== undefined) {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
      return res.end(JSON.stringify(body))
    }
    try {
      const payload = ['GET', 'HEAD'].includes(req.method) ? undefined : Buffer.concat(await Array.fromAsync(req))
      const headers = Object.fromEntries(Object.entries(req.headers).filter(([name]) => !['host', 'connection', 'content-length'].includes(name)))
      const response = await fetch(host.core + key, { method: req.method, headers, body: payload, redirect: 'manual' })
      requests.push({ method: req.method, path: key, status: response.status })
      res.writeHead(response.status, Object.fromEntries([...response.headers].filter(([name]) => !['content-encoding', 'content-length', 'transfer-encoding', 'connection'].includes(name))))
      res.end(Buffer.from(await response.arrayBuffer()))
    } catch (error) {
      requests.push({ method: req.method, path: key, status: 502, error: String(error) })
      res.writeHead(502).end()
    }
  })
  server.listen(port, '127.0.0.1')
  await once(server, 'listening')
  const home = join(host.root, 'mac')
  mkdirSync(home)
  // A launch argument would outrank the preference the language control writes, so a switching run seeds it instead.
  const options = switching ? [] : ['-desktop.language', language]
  if (appearance === 'dark') options.push('-supamec.workbench.colorTheme', 'supamec-dakar-night')
  const child = spawn(nativeProgram(program, home), options, {
    cwd: home, stdio: ['ignore', 'inherit', 'inherit'],
    env: {
      HOME: home, TMPDIR: home, CFFIXED_USER_HOME: home, PATH: '/usr/bin:/bin',
      MEC_NETWORK_DISABLED: '1', MEC_STATE_DIR: host.stateDir, PACKAGE_RESOURCE_BUNDLE_PATH: resources,
      CHECK_CORE: 'http://127.0.0.1:' + port, CHECK_OUTPUT: output, CHECK_RUN: 'parity',
      CHECK_SIZE: layout === 'compact' ? '960x600' : '1440x960', CHECK_APPEARANCE: appearance,
      ...(switching && { CHECK_INITIAL_LANGUAGE: language === 'en' ? 'zh' : 'en', CHECK_SWITCH: language }),
    },
  })
  const timer = setTimeout(() => child.kill('SIGKILL'), 150_000)
  try {
    const [status] = await once(child, 'close')
    const seen = new Set(readdirSync(output).filter(name => name.endsWith('.png')).map(name => name.slice(0, -4)))
    const missing = PAGES.filter(name => !seen.has(name))
    writeFileSync(join(output, 'requests.json'), JSON.stringify({ forwarded: requests, missing }, null, 1))
    const failed = requests.filter(r => r.status >= 400)
    console.log('Forwarded', requests.length, 'requests to the demo Core;', failed.length, 'failed:', [...new Set(failed.map(r => r.method + ' ' + r.path.split('?')[0] + ' ' + r.status))].join(', ') || 'none')
    console.log('Pages captured', PAGES.length - missing.length, 'of', PAGES.length, missing.length ? 'missing ' + missing.join(', ') : '')
    assert.equal(status, 0)
    const read = dir => JSON.parse(readFileSync(join(dir, 'texts.json'), 'utf8'))
    const live = read(output)
    for (const name of PAGES) assert(live[name]?.length, 'No accessible content for ' + name)
    const priority = (page, lang) => {
      setLanguageMode(lang)
      for (const key of ['prio_01', 'desk_title_grouped', 'desk_draft_close', 'btn_view_context', 'btn_expand_inline']) {
        const expected = t(key, { n: 2 })
        assert.notEqual(expected, key)
        assert(live[page].some(text => text.includes(expected)), page + ' missing ' + expected)
      }
      const draft = live[page].find(text => text.endsWith(t('desk_draft_close')))
      const tasks = responses['/api/ledger'].pending_me.filter(item => item.category === 'request')
      assert(draft && tasks.filter(item => draft.includes(item.conclusion)).length === 2, 'Grouped draft changed Core text')
      console.log('PASS', page, lang, t('prio_01'), draft)
    }
    if (switching) priority('switch-before', language === 'en' ? 'zh' : 'en')
    priority('chief', language)
    assert(!live.chief.includes(t('macNeedsModel')), 'A ready recorded provider was shown as disconnected')
    const frames = JSON.parse(readFileSync(join(output, 'frames.json'), 'utf8'))
    const width = layout === 'compact' ? 960 : 1440
    for (const name of PAGES.filter(key => key.startsWith('canvas-'))) {
      const slots = frames[name].filter(item => item.id.startsWith('desk.drop.'))
      assert.equal(new Set(slots.map(item => item.id)).size, 6, name)
      for (const { id, bounds: [[x, y], [w, h]] } of slots) {
        assert(x >= 0 && y >= 0 && w > 0 && h > 0 && x + w <= width, name + ' clipped ' + id)
      }
    }
    console.log('PASS all six drop targets fit on every canvas axis')
    const runs = responses['/api/harness/runs'].runs
    assert.equal(runs.filter(row => row.state === 'blocked').length, 1)
    assert(!runs.some(row => row.state === 'running'))
    for (const axis of ['stage', 'person', 'project']) {
      assert(!live['canvas-' + axis].includes(t('desk_stage_working')), 'Blocked approval marked as running on ' + axis)
    }
    assert(live.tasks.includes(t('desk_strategy_ready', { n: 1 })), 'Expected the completed draft first')
    assert(live.tasks.includes(t('desk_strategy_batch', { n: 3 })), 'Missing the three-item pre-check')
    console.log('PASS the blocked run is paused and the queue offers the ready draft and three pre-checks')
    for (const page of ['assistant-codex', 'assistant-claude']) {
      assert(live[page].some(text => text.includes(t('rtui_turn_count', { n: 1 }))), 'Missing turn count on ' + page)
    }
    for (const name of ['brain-cli', 'brain-skills']) {
      for (const program of ['Claude Code', 'Codex']) {
        assert(live[name].some(text => text.includes(program) && text.includes('skills')), name + ' missing access scope for ' + program)
      }
    }
    assert(live['settings-market'].includes('v4.0.0'), 'Missing the GitHub pack version')
    console.log('PASS skill access labels include the program and the market includes the pack version')
    if (against) {
      // Only one field varies in this fixed record: the rotating status inside the pinned Mec card.
      // Accept exactly its three localized messages. Keep times, numbers, task titles and duplicate labels.
      const title = responses['/api/harness/runs'].runs.find(run => run.runId === 'run_mr17').title
      const lines = [t('pulse_filter', { n: 1 }), t('pulse_subagent', { title }), t('pulse_memory', { n: 2 })]
      const normalize = text => {
        if (!text.startsWith('Mec, ')) return text
        for (const line of lines) text = text.replace(', ' + line + ', ', ', {pulse}, ')
        return text
      }
      const fresh = read(against)
      const differences = {}
      for (const name of PAGES) {
        const counts = new Map()
        for (const [source, sign] of [[live, 1], [fresh, -1]]) {
          for (const text of source[name].map(normalize)) counts.set(text, (counts.get(text) ?? 0) + sign)
        }
        const diff = [...counts].filter(([, delta]) => delta !== 0)
        if (diff.length) differences[name] = diff.map(([text, delta]) => ({ text, delta }))
      }
      writeFileSync(join(output, 'switch-diff.json'), JSON.stringify(differences, null, 1))
      console.log('Pages whose text differs from a fresh launch:', Object.keys(differences).length ? Object.keys(differences).join(', ') : 'none')
      assert.deepEqual(differences, {})
    }
    assert.deepEqual(missing, [])
  } finally {
    clearTimeout(timer)
    if (child.exitCode === null) child.kill('SIGTERM')
    server.closeAllConnections()
    server.close()
  }
})
