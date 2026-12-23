import assert from 'node:assert/strict'
import { immutableMap } from '../../core/sdk/collections.ts'
import { withDemo } from './demo-driver.mjs'
import { loadBootstrap } from '../../clients/supamec-web/public/data/bootstrap.js'
import { CoreError } from '../../clients/supamec-web/public/data/transport.js'
import { brainPage } from '../../clients/supamec-web/public/brain-ui.js'
import * as view from '../../clients/supamec-web/public/session-view.js'
import { setLanguageMode, t } from '../../clients/supamec-web/public/i18n.js'

async function snapshot() {
  const responses = new Map()
  await withDemo([], async ({ api }) => {
    await loadBootstrap({
      async get(path, query) {
        const suffix = query ? '?' + new URLSearchParams(query) : ''
        const result = await api(path.slice('/api/'.length) + suffix)
        responses.set(path, result)
        return result
      },
    }, { mode: 'local' })
  })
  return immutableMap(responses)
}

const responses = await snapshot()
const routes = {
  skills: '/api/skills', knowledge: '/api/brain/pages', learning: '/api/learning/feed',
  memory: '/api/memory', preferences: '/api/preferences',
}
for (const path of Object.values(routes)) assert(responses.has(path), path)

function load(failed = [], records = responses, mode = 'local', reads = []) {
  return loadBootstrap({
    async get(path) {
      reads.push(path)
      if (failed.includes(path)) throw new CoreError(503, { error: 'private diagnostic' })
      if (!records.has(path)) throw new CoreError(404)
      return structuredClone(records.get(path))
    },
  }, { mode })
}

function page(data, brainTab, hooks = {}) {
  const ctx = {
    ...view, ws: data.workspace, ui: { data, route: 'brain' }, state: { brainTab },
    esc: String, text: value => view.localized(value) ?? '', assistantName: String,
    documents: { folderPicker: () => '', bindPicker() {} }, omnibar: () => '',
    frame: (hud, stream) => ({ hud, stream }), run: fn => fn(), ...hooks,
  }
  const { body, bind } = brainPage(ctx)
  return { ...body, bind }
}

function controls({ stream, bind }) {
  const element = () => ({ setAttribute() {}, addEventListener(event, fn) { this[event] = fn } })
  const input = element()
  const send = element()
  const buttons = Array.from(stream.matchAll(/data-sx-brain-action="(\d+)">([^<]+)</g),
    ([, id, label]) => ({ ...element(), dataset: { sxBrainAction: id }, label }))
  bind({
    querySelectorAll: () => buttons,
    querySelector: () => ({
      querySelector: selector => selector === 'input' ? input : send,
      querySelectorAll: () => [element(), element(), element()],
    }),
  })
  return { input, send, retry: buttons.find(button => button.label === t('brain_retry')) }
}

const empty = immutableMap([
  ...responses,
  [routes.skills, { items: [], assistants: [] }],
  [routes.knowledge, { items: [], people: [] }],
  [routes.learning, { items: [], nextCursor: null }],
  [routes.memory, { items: [] }],
  [routes.preferences, { preferences: [] }],
])

async function verifyLanguage(language) {
  setLanguageMode(language)
  const good = await load([], empty)
  for (const [section, path] of Object.entries(routes)) {
    const tab = section === 'memory' || section === 'preferences' ? 'you' : section
    const baseline = page(good, tab)
    const partial = await load([path], empty)
    let refreshed
    const failed = page(partial, tab, { refresh: async () => { refreshed = await load([], empty) } })
    assert(baseline.stream.includes(t('brain_empty')))
    assert.doesNotMatch(baseline.stream, /role="alert"/)
    assert(failed.stream !== baseline.stream, path + ' 503 rendered as empty')
    assert(failed.hud !== baseline.hud, path + ' 503 counted as zero')
    assert.match(failed.stream, /role="alert"/)
    const label = { memory: 'mec_chip_memory', preferences: 'brain_preferences' }[section] ?? 'brain_' + tab
    assert(failed.stream.includes(t('brain_load_failed', { section: t(label) })))
    assert(!failed.stream.includes('private diagnostic'))
    if (section !== 'preferences') assert(!failed.stream.includes(t('brain_empty')))
    for (const other of ['you', 'knowledge', 'skills', 'learning']) {
      if (other !== tab) assert.equal(page(partial, other).stream, page(good, other).stream)
    }
    const { retry } = controls(failed)
    assert(retry)
    await retry.click()
    assert.equal(page(refreshed, tab).stream, baseline.stream)
    assert.equal(page(refreshed, tab).hud, baseline.hud)
  }
}
for (const language of ['zh', 'en']) await verifyLanguage(language)
console.log('Brain sections distinguish failed reads from empty results.')

const unavailable = await load(Object.values(routes))
for (const tab of ['you', 'skills', 'knowledge', 'learning']) {
  const { stream, hud } = page(unavailable, tab)
  assert.equal(stream.match(/role="alert"/g)?.length, tab === 'you' ? 2 : 1)
  assert(!stream.includes(t('brain_empty')))
  assert.doesNotMatch(hud, /\b0\b/)
}

const localOnly = [routes.skills, routes.knowledge, routes.learning, routes.preferences]
const reads = []
globalThis.location = { origin: 'https://paired.invalid' }
const remote = await load([], responses, 'remote', reads)
assert(reads.includes(routes.memory) && localOnly.every(path => !reads.includes(path)))
for (const tab of ['you', 'skills', 'knowledge', 'learning']) {
  assert.doesNotMatch(page(remote, tab).stream, /role="alert"/)
}

const brain = responses.get('/api/sessions').sessions.find(row => row.kind === 'brain')
assert(brain)
const other = immutableMap([
  ...empty,
  ['/api/sessions', { sessions: [{ ...brain, owner: 'another-owner' }] }],
  [routes.memory, { items: [{ owner: 'another-owner', section: 'user', key: 'identity',
    id: 'identity', status: 'active', value: 'Other identity' }] }],
  [routes.preferences, { preferences: [{ preferenceId: 'style', kind: 'style',
    statement: 'Other preference', evidence: [] }] }],
])
const [first, second, noMemory] = await Promise.all([
  load([routes.skills]), load([routes.preferences], other), load([routes.memory], other),
])
assert(first.workspace.brain.knowledge.people.length)
assert.doesNotMatch(page(first, 'you').stream, /Other identity|Other preference|role="alert"/)
assert.match(page(second, 'you').stream, /Other identity/)
assert.doesNotMatch(page(second, 'skills').stream, /role="alert"/)
assert.match(page(noMemory, 'you').stream, /Other preference/)
assert(!page(noMemory, 'you').stream.includes(t('brain_edit_identity')))
assert(!page(noMemory, 'you').stream.includes('Other identity'))

async function verifyFailedWrite(data) {
  const calls = []
  let pending
  const { input, send } = controls(page(data, 'you', {
    run: fn => { pending = fn() },
    apiPost: async path => { calls.push(path); throw new CoreError(503) },
    refresh: () => calls.push('refresh'),
  }))
  input.value = t('brain_remember_prefix') + ' example'
  send.click()
  await assert.rejects(pending)
  assert.deepEqual(calls, data === noMemory ? [] : ['/desk/me/memory'])
  assert(input.value.endsWith('example') && !send.disabled)
}
for (const data of [noMemory, second]) await verifyFailedWrite(data)
console.log('Retry, remote skips, separate owners and failed memory writes passed.')
