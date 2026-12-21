import assert from 'node:assert/strict'
import { until, withDemo } from './demo-driver.mjs'
import { loadBootstrap } from '../../clients/supamec-web/public/data/bootstrap.js'
import { runDeskAction } from '../../clients/supamec-web/public/data/actions.js'

function element(dataset = {}, classes = '') {
  const names = new Set(classes.split(/\s+/))
  return Object.assign(new EventTarget(), {
    dataset, style: {},
    classList: {
      contains: name => names.has(name),
      add: name => names.add(name),
      remove: (...keys) => keys.forEach(key => names.delete(key)),
      toggle: (name, on) => on ? names.add(name) : names.delete(name),
    },
    querySelector: () => null,
    getBoundingClientRect: () => ({ top: 0, right: 64, bottom: 800 }),
    matches: selector => selector.split(', ').some(s => names.has(s.slice(1).split('[')[0])),
    closest(selector) { return selector === '.dock-slot[data-rt]' && dataset.rt ? this : null },
    click() { return this.onclick({ currentTarget: this, detail: 0, stopPropagation() {} }) },
    focus() { document.activeElement = this },
  })
}

function buttons(html) {
  return [...html.matchAll(/<button\b([^>]*)>/g)].map(([, tag]) => {
    const data = [...tag.matchAll(/data-([\w-]+)="([^"]*)"/g)].map(([, key, value]) =>
      [key.replace(/-(\w)/g, (_, c) => c.toUpperCase()), value])
    return element(Object.fromEntries(data), tag.match(/class="([^"]*)"/)?.[1])
  })
}

await withDemo([], async ({ api, workspace, rows }) => {
  const writes = []
  const core = {
    get: (path, query) => api(path.slice(5) + (query ? '?' + new URLSearchParams(query) : '')),
    post(path, body) {
      writes.push(path)
      assert.match(path, /^\/api\/harness\/runs(?:\/[^/]+\/agents)?$/)
      return api(path.slice(5), 'POST', body)
    },
  }
  const read = () => loadBootstrap(core, { mode: 'local' })
  const ui = { route: 'desk', data: await read() }
  const program = ui.data.runtime.runtimes.find(r => r.auth === 'ok').program
  for (let n = 4; n <= 7; n++) {
    const name = 'dock-' + n
    await api('harness/specs', 'POST', {
      specId: name, name, role: name, runtimeId: program, defaultCwd: workspace, toolsDeny: ['*'],
    })
  }
  ui.data = await read()
  const all = ui.data.runtime.runtimes
  assert.equal(all.length, 7)
  const ep = ui.data.episodes.find(e => e.status === 'pending')
  assert.ok(ep?.primaryId)
  const card = element({ ep: ep.id }, 'q-card')
  card.setPointerCapture = () => {}
  const ids = new Map()
  const $ = id => ids.get(id)
  for (const id of ['runtime-dock', 'dock-groups', 'dock-edge-strip', 'dock-overflow-pop',
    'dispatch-title', 'dispatch-body', 'modal-dispatch', 'dp-prompt', 'dp-cwd', 'dp-go', 'dp-cancel']) {
    ids.set(id, element())
  }
  const groups = $('dock-groups')
  const modal = $('modal-dispatch')
  modal.classList.add('hidden')
  let dialogs = 0
  let body
  Object.defineProperty($('dispatch-body'), 'innerHTML', {
    set(html) { dialogs++; body = html },
  })
  const rail = $('runtime-dock')
  rail.scrollTop = 0
  let dock = []
  Object.defineProperty(groups, 'innerHTML', { set(html) { dock = buttons(html) } })
  const slots = () => dock.filter(b => b.dataset.rt && !b.classList.contains('hidden'))
  const more = () => dock.find(b => b.dataset.moreHost === 'local' && !b.classList.contains('hidden'))
  groups.querySelectorAll = selector => selector === '[data-more-host]' ? dock.filter(b => b.dataset.moreHost)
    : selector === '.dock-slot[data-host="local"].hidden' ? dock.filter(b => b.dataset.host === 'local' && b.classList.contains('hidden'))
    : selector === '.dock-slot[data-rt]' ? dock.filter(b => b.dataset.rt) : []
  const pop = $('dock-overflow-pop')
  let menu
  pop.querySelectorAll = () => (menu = buttons(pop.innerHTML))
  pop.querySelector = () => menu[0]
  globalThis.window = Object.assign(new EventTarget(), { innerHeight: 800 })
  globalThis.document = Object.assign(new EventTarget(), {
    querySelectorAll: groups.querySelectorAll,
    querySelector: selector => selector === '[data-more-host="local"]' ? more()
      : dock.find(b => selector === '.dock-slot[data-shortcut="' + b.dataset.shortcut + '"]'),
    elementFromPoint: (x, y) => x === 30 ? slots()[(y + rail.scrollTop) / 50 - 1] : null,
  })
  const { createRuntimeController } = await import('../../clients/supamec-web/public/runtime-ui.js')
  const ctrl = createRuntimeController({
    $, ui, esc: String, renderAll() {}, refresh: async () => { ui.data = await read() },
    apiPost: (path, body) => runDeskAction(core, ui.data, path, body),
  })
  ctrl.bindQueueDragEvents({ querySelectorAll: selector => selector === '.q-card[data-ep]' ? [card] : [] })
  function pointer(type, index, target, pointerId = 7) {
    const event = Object.assign(new Event(type), {
      button: 0, isPrimary: true, pointerId, clientX: index ? 30 : 250, clientY: index * 50,
    })
    if (target) Object.defineProperty(event, 'target', { value: target })
    const receiver = type === 'pointerdown' ? card : document
    receiver.dispatchEvent(event)
  }
  for (const count of [1, 2, 3, 4, 5, 6, 7]) {
    ui.data.runtime.runtimes = all.slice(0, count)
    ctrl.renderDock()
    assert.equal(slots().length, count > 5 ? 4 : count)
    assert.equal(Boolean(more()), count > 5)
    pointer('pointerdown', 0)
    pointer('pointermove', 0)
    assert.equal(slots().length, count > 5 ? 4 : count)
    pointer('pointermove', count)
    if (count >= 4) console.log('visible=' + count + ' drag-targets=' + slots().length)
    assert.ok(!more())
    assert.deepEqual(slots().map(b => b.dataset.rt), all.slice(0, count).map(r => r.id))
    assert.ok(slots().at(-1).classList.contains('drop-target'))
    pointer('pointercancel', count)
    assert.equal(slots().length, count > 5 ? 4 : count)
    assert.ok(modal.classList.contains('hidden'))
  }
  all[1].hidden = true
  ctrl.renderDock()
  pointer('pointerdown', 0)
  pointer('pointermove', 6)
  assert.deepEqual(slots().map(b => b.dataset.rt), all.filter(r => !r.hidden).map(r => r.id))
  pointer('pointercancel', 6)
  all[1].hidden = false
  ctrl.renderDock()
  more().click()
  assert.deepEqual(menu.map(b => b.dataset.ovRt), all.slice(4).map(r => r.id))
  assert.equal(document.activeElement, menu[0])
  menu[1].click()
  assert.equal(ui.route, 'runtime:' + all[5].id)
  ctrl.focusSlotByNumber(7)
  assert.equal(ui.route, 'runtime:' + all[6].id)
  ui.route = 'desk'
  for (const exit of ['pointerup', 'lostpointercapture', 'blur', 'Escape']) {
    pointer('pointerdown', 0)
    pointer('pointermove', 7)
    pointer('pointerup', 7, card, 8)
    assert.equal(slots().length, 7)
    if (exit === 'blur') window.dispatchEvent(new Event('blur'))
    else if (exit === 'Escape') document.dispatchEvent(Object.assign(new Event('keydown'), { key: exit }))
    else pointer(exit, 0)
    pointer('pointerup', 7)
    assert.ok(modal.classList.contains('hidden'))
    assert.equal(slots().length, 4)
    assert.ok(!card.classList.contains('q-dragging'))
  }
  const node = element({ nodeId: ep.id }, 'canvas-node')
  for (const exit of ['pointerup', 'lostpointercapture', 'pointercancel']) {
    pointer('gotpointercapture', 0, node)
    assert.deepEqual(slots().map(b => b.dataset.rt), all.map(r => r.id))
    pointer(exit, 7)
    assert.ok(modal.classList.contains('hidden'))
    assert.equal(slots().length, 4)
  }
  pointer('pointerdown', 0)
  pointer('pointermove', 5)
  assert.ok(slots()[4].classList.contains('drop-target'))
  rail.scrollTop = 100
  pointer('pointerup', 5)
  pointer('pointerup', 5)
  assert.equal(slots().length, 4)
  assert.ok(!modal.classList.contains('hidden'))
  assert.equal(dialogs, 1)
  assert.ok($('dispatch-title').textContent.includes(all[6].name))
  assert.ok(body.includes(ep.title))
  assert.deepEqual(writes, [])
  $('dp-prompt').value = ep.title
  $('dp-cwd').value = workspace
  await $('dp-go').click()
  assert.match(ui.route, /^session:/)
  const sessions = await until(async () => {
    const { sessions } = await api('harness/runs')
    return sessions.some(s => s.state === 'waiting' && s.turns === 1) && sessions
  }, 'local agent completion')
  assert.deepEqual(sessions.map(s => s.agentSpecId), [all[6].id])
  assert.equal(ui.route, 'session:' + sessions[0].sessionId)
  assert.match(sessions[0].summary, /Fixture completed:/)
  assert.deepEqual(writes, ['/api/harness/runs', '/api/harness/runs/' + sessions[0].runId + '/agents'])
  const runs = rows('SELECT origin_ref, origin_stream FROM runs')
  assert.equal(runs.length, 1)
  assert.equal(runs[0].origin_ref, ep.primaryId)
  assert.equal(runs[0].origin_stream, ep.originStream ?? ep.members[0].streams[0])
  assert.equal(rows("SELECT 1 FROM harness_events WHERE kind = 'runtime.completed'").length, 1)
  const outbound = rows('SELECT 1 FROM personal_outbound_intents UNION ALL SELECT 1 FROM outbound_intents')
  assert.equal(outbound.length, 0)
  console.log('spec=' + sessions[0].agentSpecId + ' dialogs=' + dialogs + ' runs=' + runs.length +
    ' sessions=' + sessions.length + ' outbound=' + outbound.length)
})
