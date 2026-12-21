import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { computerActionSchema, createFreefallProvider, createMacProvider } from '../../core/computer/provider.ts'
import { createDesktopDelivery } from '../../packs/local-im/desktop.ts'
import { readDesktopReceipt, readerTarget } from '../../packs/local-im/desktop-reader.ts'

const fixture = String.raw`
import { appendFileSync } from 'node:fs'
import { createInterface } from 'node:readline'

type Element = { index: number, role: string, label: string, identifier?: string, value?: string }
type Request = {
  id: number
  method: 'getAppState' | 'click' | 'typeText' | 'pressKey' | 'scroll'
  params: { app: string, noScreenshot: true, windowId?: number, snapshotId?: string, elementIndex?: number, text?: string }
}
const bundleId = process.env.MEC_COMPUTER_APP_ID
const mode = bundleId?.split('.').at(-1)
let value = ''
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params }: Request = JSON.parse(line)
  const request = { id, method, params, bundleId, leaked: 'MEC_FIXTURE_SECRET' in process.env }
  appendFileSync(import.meta.filename + '.ndjson', JSON.stringify(request) + '\n')
  if (mode === 'hang') continue
  if (mode === 'end') process.exit(0)
  if (mode === 'bad') { process.stdout.write('not-json\n'); continue }
  if (mode === 'extra') { process.stdout.write('{}\n{}\n'); continue }
  if (mode === 'huge') { process.stdout.write('x'.repeat(4 * 1024 * 1024 + 1)); continue }
  if (mode === 'uncertain' && method !== 'getAppState') {
    process.stdout.write(JSON.stringify({ id, ok: false, error: { code: 'action_unconfirmed', message: 'private' } }) + '\n')
    continue
  }
  if (mode === 'denied') {
    process.stdout.write(JSON.stringify({ id, ok: false, error: { code: 'permission_denied', message: 'private' } }) + '\n')
    continue
  }
  const before = id === 2
  if (method === 'typeText') value = params.text ?? ''
  if (mode === 'selectionChanged') value = 'Prior words'
  const app = {
    name: 'Notes', bundleId: mode === 'wrong' || (before && mode === 'swap') ? 'org.other.app' : bundleId,
    pid: before && mode === 'restart' ? 39 : 38,
  }
  const window = {
    id: (before && mode === 'switched') || (id === 3 && mode === 'redirect') ? 20 : 19, title: 'Notes 🗒️',
    x: 0, y: 10, width: 420, height: 300, isMinimized: false, isOffscreen: false, platform: { layer: 0 },
  }
  const elements: Element[] = [
    { index: 0, role: 'AXWindow', label: window.title },
    { index: 1, role: 'AXButton', label: 'Go', identifier: before && mode === 'moved' ? 'changed' : 'go' },
    { index: 4, role: 'AXTextArea', label: 'Draft', value: before && mode === 'changed' ? 'new draft' : value },
    { index: 9, role: 'AXScrollArea', label: 'Documents' },
  ]
  if (mode === 'spoof') {
    elements.push({ index: 14, role: 'AXStaticText', label: 'field-a', value: 'owner' })
    elements.push({ index: 15, role: 'AXStaticText', label: 'field-b', value: 'room' })
  }
  if (mode === 'ownerMismatch') {
    elements.push({ index: 14, role: 'AXStaticText', identifier: 'field-a', label: 'owner', value: 'other' })
  }
  if (mode === 'ambiguousOwner') {
    for (const index of [14, 15]) elements.push({ index, role: 'AXStaticText', identifier: 'field-a', label: '', value: 'owner' })
  }
  if (mode === 'absentValue') {
    elements.push({ index: 14, role: 'AXStaticText', identifier: 'field-a', label: 'owner' })
  }
  if (mode === 'wrongRoom') {
    elements.push({ index: 14, role: 'AXStaticText', identifier: 'field-a', label: '', value: 'owner' })
    elements.push({ index: 15, role: 'AXStaticText', identifier: 'field-b', label: 'room', value: 'another' })
  }
  if (mode === 'duplicate') elements.push({ index: 1, role: 'AXButton', label: 'Other' })
  const rows = [
    '0 window Notes 🗒️',
    '\t1 button Go',
    '\t4 text entry area (settable) Draft' + (value ? ' ' + value.replace(/[\n\r\t]/gu, ' ') : ''),
    '\t9 scroll area Documents',
    ...(mode === 'spoof' ? ['\t14 text field-a, Value: owner', '\t15 text field-b, Value: room'] : []),
    ...(mode === 'injected' ? ['\t77 button Invented'] : []),
  ]
  let wire: unknown = elements
  if (mode === 'legacy' || (before && mode === 'downgrade') || (id === 3 && mode === 'lost')) wire = undefined
  if (mode === 'object') wire = { '0': elements[0] }
  if (mode === 'noRole') wire = [ { index: 0, label: 'window' }, ...elements.slice(1) ]
  if (mode === 'nullValue') wire = [ { ...elements[0], value: null }, ...elements.slice(1) ]
  if (mode === 'badIndex') wire = [ { ...elements[0], index: -1 }, ...elements.slice(1) ]
  if (mode === 'badId') wire = [ { ...elements[0], identifier: 42 }, ...elements.slice(1) ]
  if (mode === 'emptyId') wire = [{ ...elements[0], identifier: '' }, ...elements.slice(1)]
  if (mode === 'oversize') wire = [{ ...elements[0], value: '😀'.repeat(8193) }, ...elements.slice(1)]
  const snapshot = {
    id: mode === 'badid' ? 'bad' : '00000000-0000-4000-8000-' + String(mode === 'frozen' ? 1 : id).padStart(12, '0'),
    app, window, coordinateSpace: 'window',
    selection: mode === 'noRange' ? undefined : {
      location: before && mode === 'selectionChanged' ? 1 : 0, length: mode === 'longRange' ? 300 : 0,
    },
    focusedElementId: mode === 'unfocused' ? null : mode === 'missingFocus' ? 21 :
      mode === 'buttonFocus' || (before && mode === 'refocused') ? 1 : 4,
    disabledElementIndexes: mode === 'disabled' ? [1] : mode === 'badDisabled' ? [11] : [],
    treeText: ['App=' + app.bundleId + ' (pid ' + app.pid + ')', 'Window: "Notes 🗒️".', '', ...rows].join('\n'),
    elements: wire, elementCount: elements.length + (mode === 'count' ? 1 : 0),
    truncation: { truncated: mode === 'truncated', maxNodes: 1200, maxDepth: 64, maxDepthReached: false },
  }
  const name = { click: 'AXPress', typeText: 'AXReplaceSelection', pressKey: 'pressKey', scroll: 'scroll' }
  const result = {
    snapshot, screenshot: mode === 'screen' ? { data: 'pixels' } : null,
    screenshotStatus: { state: 'skipped', reason: 'no_screenshot_flag' },
    action: method === 'getAppState' ? undefined : {
      targetWindowId: 19, actionName: name[method],
      path: method === 'pressKey' || method === 'scroll' ? 'synthetic' : 'accessibility',
      verification: method === 'typeText'
        ? { state: 'verified', property: 'elementText' }
        : { state: 'unverified', reason: method === 'click' ? 'accessibility_action_unasserted' : 'synthetic_input' },
    },
  }
  const bytes = Buffer.from(JSON.stringify({ id: mode === 'stale' ? id + 1 : id, ok: true, result }) + '\n')
  const split = bytes.indexOf('🗒') + 1
  process.stdout.write(bytes.subarray(0, split))
  process.stdout.write(bytes.subarray(split))
}
`

const observe = { kind: 'observe' }
const click = { kind: 'click', index: 1 }
const type = { kind: 'type', text: 'quoted "draft" 🗒️\n\tline two' }
const press = { kind: 'press', key: 'tab' }
const scroll = { kind: 'scroll', direction: 'down', amount: 2 }
const actions = [observe, click, type, press, scroll]
const app = 'org.fixture.notes'
const root = mkdtempSync(join(tmpdir(), 'computer-'))
const executable = join(root, 'fixture.mts')
const trace = executable + '.ndjson'
const requests = () => readFileSync(trace, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
const controller = new AbortController()

async function verifyNative() {
  assert.throws(() => createMacProvider({ executable: 'relative' }))
  const provider = createMacProvider({ executable })
  try {
    for (const input of [
      { kind: 'click', index: -1 }, { kind: 'click', index: 0.2 }, { kind: 'click', index: 2 ** 54 },
      { kind: 'type', text: '\uD800' }, { kind: 'type', text: '🗒'.repeat(8193) }, { kind: 'type', text: '\0' },
      { kind: 'press', key: 'cmd+q' }, { ...observe, restoreWindow: true }, { kind: 'task', text: 'send' },
      { ...scroll, amount: 0 }, { ...scroll, amount: 1e9 }, { ...scroll, direction: 'left' },
    ]) {
      assert.equal(computerActionSchema.safeParse(input).success, false)
      await assert.rejects(provider.execute(app, input))
    }
    for (const id of ['Notes', 'pid:1', '*', 'org.example.app\n', 'org.*', '']) {
      await assert.rejects(provider.execute(id, observe))
    }
    await assert.rejects(provider.execute(app, click))
    await assert.rejects(provider.execute(app, observe, AbortSignal.abort()))
    assert.deepEqual(requests(), [])
    assert.equal(computerActionSchema.safeParse({ ...type, text: '😀'.repeat(8192) }).success, true)
    assert.equal(computerActionSchema.safeParse({ ...scroll, amount: 0.5 }).success, true)
    const state = await provider.execute(app, observe)
    assert.deepEqual(state, {
      appId: app, windowId: '19', title: 'Notes 🗒️',
      elements: [
        { index: 0, role: 'AXWindow', label: 'Notes 🗒️' },
        { index: 1, role: 'AXButton', label: 'Go', identifier: 'go' },
        { index: 4, role: 'AXTextArea', label: 'Draft', value: '' },
        { index: 9, role: 'AXScrollArea', label: 'Documents' },
      ],
    })
    state.elements.length = 0
    const clicked = await provider.execute(app, click)
    assert.equal(clicked.verification.state, 'unverified')
    const typed = await provider.execute(app, type)
    assert.equal(typed.elements[2].value, type.text)
    assert.deepEqual(typed.verification, {state:'verified',property:'elementText'})
    await provider.execute(app, press)
    await provider.execute(app, scroll)
    const seen = requests()
    assert.ok(seen.every((r, i) => r.id === i + 1 && r.bundleId === app && !r.leaked))
    const common = { app, noScreenshot: true }
    assert.deepEqual(seen.filter(r => r.method === 'getAppState').map(r => r.params), Array(5).fill(common))
    const pinned = id => ({ ...common, windowId: 19, snapshotId: '00000000-0000-4000-8000-' + String(id).padStart(12, '0') })
    assert.deepEqual(seen.filter(r => r.method !== 'getAppState').map(r => [r.method, r.params]), [
      ['click', { ...pinned(2), elementIndex: 1 }],
      ['typeText', { ...pinned(4), elementIndex: 4, text: type.text }],
      ['pressKey', { ...pinned(6), key: 'tab' }],
      ['scroll', { ...pinned(8), pages: 2, direction: 'down' }],
    ])
    await assert.rejects(provider.execute('org.fixture.other', press))
    assert.equal(requests().length, seen.length)

    for (const mode of [
      'bad', 'extra', 'stale', 'screen', 'wrong', 'badid', 'count', 'duplicate', 'denied', 'truncated', 'end', 'huge',
      'legacy', 'object', 'noRole', 'nullValue', 'badIndex', 'badId', 'emptyId', 'oversize', 'missingFocus', 'badDisabled',
    ]) {
      await assert.rejects(provider.execute('org.fixture.' + mode, observe), error => !error.message.includes('private'))
    }
    for (const [mode, input] of [
      ['selectionChanged',type], ['noRange',type], ['longRange',type],
      ['moved', click], ['switched', click], ['restart', click], ['refocused', type], ['swap', press],
      ['disabled', click], ['unfocused', type], ['frozen', click], ['changed', type], ['buttonFocus', type],
      ['downgrade', click], ['injected', { kind: 'click', index: 77 }],
      ['escaped', { ...type, text: '"'.repeat(32_768) }], ['missing', { ...click, index: 77 }],
    ]) {
      const id = 'org.fixture.' + mode
      await provider.execute(id, observe)
      await assert.rejects(provider.execute(id, input))
      assert.ok(requests().filter(r => r.bundleId === id).every(r => r.method === 'getAppState'))
    }
    for (const id of ['org.fixture.redirect', 'org.fixture.lost']) {
      await provider.execute(id, observe)
      await assert.rejects(provider.execute(id, click))
      await assert.rejects(provider.execute(id, click))
      assert.equal(requests().filter(r => r.bundleId === id && r.method === 'click').length, 1)
    }

    const uncertain = 'org.fixture.uncertain'
    await provider.execute(uncertain, observe)
    await assert.rejects(provider.execute(uncertain, click), { code: 'action_unconfirmed' })
    await assert.rejects(provider.execute(uncertain, click))
    assert.equal(requests().filter(r => r.bundleId === uncertain && r.method === 'click').length, 1)

    const pending = provider.execute('org.fixture.hang', observe, controller.signal)
    await assert.rejects(provider.execute(app, observe))
    for (let i = 0; i < 200 && requests().at(-1)?.bundleId !== 'org.fixture.hang'; ++i) await delay(10)
    assert.equal(requests().at(-1)?.bundleId, 'org.fixture.hang')
    controller.abort()
    await assert.rejects(pending, { name: 'AbortError' })
    assert.equal((await provider.execute(app, observe)).appId, app)
    const closing = assert.rejects(provider.execute('org.fixture.hang', observe))
    await provider.close()
    await closing
  } finally { await provider.close() }
  await provider.close()
  await assert.rejects(provider.execute(app, observe))
  const absent = createMacProvider({ executable: join(root, 'absent') })
  await assert.rejects(absent.execute(app, observe))
  await absent.close()
}

async function verifyFreefall() {
  const calls = []
  const provider = createFreefallProvider(async (...args) => { calls.push(args) })
  assert.equal(provider.available, false)
  for (const action of actions) await assert.rejects(provider.execute(app, action), /single-app/)
  await assert.rejects(provider.execute(app, observe, AbortSignal.abort()), { name: 'AbortError' })
  await provider.close()
  await assert.rejects(provider.execute(app, observe))
  assert.deepEqual(calls, [])
}

const scope = { tenant: 'personal', accountId: 'owner', grantId: 'reader-1' }
const target = { kind: 'dm', roomId: 'room', peerId: 'peer' }
const directory = {
  contacts: [{ id: 'owner', kind: 'human', name: 'Owner' }, { id: 'peer', kind: 'human', name: 'Peer' }],
  rooms: [target],
}
const delivery = {
  target, text: 'A draft', idempotencyKey: 'key', replyTo: 'parent', grantVersion: 'grant', binding: 'a'.repeat(64),
}
const signal = new AbortController().signal

async function verifyDesktopDenials() {
  const provider = createMacProvider({ executable })
  const source = 'wechat.desktop'
  const session = { source, op: 'session' }
  const resolve = { source, op: 'resolve', target, scope }
  const write = { source, op: 'write', scope, delivery }
  const receipt = { source, op: 'receipt', scope, idempotencyKey: 'key', grantVersion: 'grant' }
  const start = requests().length
  const calls = []
  const binding = {
    appId: app,
    fields: {
      accountId: 'field-a', roomId: 'field-b', replyTo: 'field-c', editor: 'field-d', send: 'field-e',
      messageId: 'field-f', messageText: 'field-g',
    },
    async session() {
      calls.push('session')
      return scope
    },
    async read(command) {
      calls.push(command.op)
      if (command.op === 'directory') return directory
      if (command.op === 'head') return { roomId: 'room', position: null }
      throw new Error('Unsupported fixture read')
    },
    journal: {
      get() { return null },
      putIfAbsent() {
        calls.push('claim')
        return false
      },
    },
  }
  try {
    const use = (id, allowed = () => true) => createDesktopDelivery(provider, allowed, { [source]: { ...binding, appId: id } })
    const unconfigured = createDesktopDelivery(provider, () => true)
    for (const request of [session, resolve, write, receipt]) {
      await assert.rejects(unconfigured(request, signal))
      await assert.rejects(use(app, () => false)(request, signal))
    }
    await assert.rejects(use(app)(session, AbortSignal.abort()), { name: 'AbortError' })
    await assert.rejects(use(app)({ ...session, source: 'wecom.desktop' }, signal))
    assert.deepEqual(calls, [])
    assert.equal(requests().length, start)
    await assert.rejects(use(app)(session, signal))
    for (const mode of ['spoof', 'ambiguousOwner', 'ownerMismatch', 'absentValue']) {
      await assert.rejects(use('org.fixture.' + mode)(session, signal))
    }
    const partial = use('org.fixture.spoof')
    await assert.rejects(partial({ ...write, scope: { ...scope, grantId: 'revoked' } }, signal))
    for (const request of [resolve, write, receipt]) await assert.rejects(partial(request, signal))
    assert.ok(!calls.includes('directory'))
    const wrongRoom = use('org.fixture.wrongRoom')
    assert.equal((await wrongRoom(resolve, signal)).result, null)
    await assert.rejects(wrongRoom(write, signal))
    assert.ok(calls.includes('directory'))
    assert.ok(!calls.includes('claim'))
    assert.ok(requests().slice(start).every(request => request.method === 'getAppState'))
  } finally { await provider.close() }
}

async function verifyReader() {
  const submission = { delivery, messageId: '18446744073709551615', position: 11 }
  const row = {
    id: submission.messageId, position: 11, text: 'A draft', sender: 'owner', room: 'room',
    kind: 'dm', replyTo: 'parent', timestamp: 1730000000000,
  }
  assert.deepEqual(await readerTarget(async () => directory, scope, 'room', signal), target)
  const group = { kind: 'group', roomId: 'room', title: 'Group', memberIds: ['peer'] }
  assert.deepEqual(await readerTarget(async () => ({ ...directory, rooms: [group] }), scope, 'room', signal),
    { kind: 'group', roomId: 'room' })
  await assert.rejects(readerTarget(async () => directory, scope, 'room', AbortSignal.abort()), { name: 'AbortError' })
  for (const value of [
    { ...directory, rooms: [{ ...group, memberIds: ['peer', 'peer'] }] },
    { ...directory, rooms: [{ ...group, memberIds: ['owner'] }] },
    { ...directory, rooms: [{ ...group, memberIds: ['unknown'] }] },
    { ...directory, contacts: directory.contacts.slice(1) },
    { ...directory, rooms: [target, target] },
    { ...directory, rooms: [{ ...target, peerId: 'stranger' }] },
    { ...directory, rooms: [{ ...target, roomId: 'other' }] },
  ]) assert.equal(await readerTarget(async () => value, scope, 'room', signal), null)
  const page = { roomId: 'room', rows: [row] }
  const read = async (command, passedSignal) => {
    assert.deepEqual(command, { op: 'window', roomId: 'room', first: 11, last: 11, scope })
    assert.equal(passedSignal, signal)
    return page
  }
  assert.deepEqual(await readDesktopReceipt(read, scope, target, submission, signal), {
    ...delivery, sender: 'owner', messageId: row.id, version: '11',
  })
  for (const change of [
    { sender: 'peer' }, { text: 'wrong' }, { replyTo: 'other' }, { replyTo: undefined },
    { room: 'other' }, { kind: 'group' }, { id: 'previous' }, { position: 12 },
    { media: [{ type: 'file', id: 'file', name: 'extra.txt' }] },
  ]) {
    const changed = async () => ({ roomId: 'room', rows: [{ ...row, ...change }] })
    assert.equal(await readDesktopReceipt(changed, scope, target, submission, signal), null)
  }
  for (const value of [{ ...page, roomId: 'other' }, { ...page, rows: [] }, { ...page, rows: [row, row] }]) {
    assert.equal(await readDesktopReceipt(async () => value, scope, target, submission, signal), null)
  }
  assert.equal(await readDesktopReceipt(read, scope, { ...target, peerId: 'other' }, submission, signal), null)
}

try {
  process.env.MEC_FIXTURE_SECRET = 'fixture-only'
  writeFileSync(executable, '#!' + process.execPath + '\n' + fixture, { mode: 0o700 })
  writeFileSync(trace, '')
  await verifyNative()
  await verifyFreefall()
  await verifyDesktopDenials()
  await verifyReader()
  console.log('Verified structured AX stdio, unscoped MCP refusal, desktop denials and independent reader checks.')
} finally {
  rmSync(root, { recursive: true, force: true })
}
