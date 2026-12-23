import assert from 'node:assert/strict'
import { setImmediate as settle } from 'node:timers/promises'
import { until, withDemo } from './demo-driver.mjs'
import { createWorkspace } from '../../clients/supamec-web/public/workspace-ui.js'
import { indexSessions, sessionRows } from '../../clients/supamec-web/public/data/session-model.js'
import { t } from '../../clients/supamec-web/public/i18n.js'

class Control extends EventTarget {
  dataset = {}
  value = ''
  defaultValue = ''
  click() { if (!this.disabled) this.dispatchEvent(new Event('click')) }
  type(text) { this.value = text; this.dispatchEvent(new Event('input')) }
  focus() { document.activeElement = this }
  setSelectionRange(start, end) { this.selectionStart = start; this.selectionEnd = end }
  setAttribute(key, value) { this[key] = value }
  getAttribute(key) { return this[key] }
  scrollIntoView() {}
}

const stage = {
  set innerHTML(html) {
    if (this.undo) this.undo.isConnected = false
    this.input = new Control()
    this.send = new Control()
    this.chips = Array.from(html.matchAll(/class="mec-omni-chip">([^<]+)/g), ([, label]) =>
      Object.assign(new Control(), { textContent: label }))
    this.buttons = Array.from(html.matchAll(/data-conv="([^"]+)"( disabled)?/g), ([, conv, disabled]) =>
      Object.assign(new Control(), { dataset: { conv }, disabled: !!disabled }))
    const draft = html.match(/data-conv-draft data-episode="([^"]+)"[^>]*>([^<]*)<\/textarea>/)
    this.editor = draft && Object.assign(new Control(), {
      dataset: { episode: draft[1] }, defaultValue: draft[2], value: draft[2],
    })
    if (html.includes('sx-undo-card')) {
      const nodes = {
        '.mono': new Control(),
        '.mec-draft-box': Object.assign(new Control(), { textContent: 'Original' }),
        '[data-conv="undo"]': this.querySelector('[data-conv="undo"]'),
      }
      Object.values(nodes).forEach((node, i) => {
        node.getBoundingClientRect = () => ({ x: 0, y: 12 * i, width: 120, height: 12 })
        node.contains = el => el === node
      })
      this.undo = Object.assign(new Control(), {
        isConnected: true, nodes, querySelector: key => nodes[key] ?? { style: {} },
      })
    } else this.undo = null
  },
  querySelectorAll(selector) { return selector === '[data-conv]' ? this.buttons : this.chips },
  querySelector(selector) {
    if (selector === '.mec-omnibar input') return this.input
    if (selector === '.mec-omnibar .send-circle') return this.send
    if (selector === '[data-conv-draft]') return this.editor
    if (selector === '.sx-undo-card') return this.undo
    return this.buttons?.find(b => selector === '[data-conv="' + b.dataset.conv + '"]')
  },
}
await withDemo([], async ({ api }) => {
  let modal
  globalThis.window = new EventTarget()
  globalThis.document = Object.assign(new EventTarget(), {
    getElementById: id => id === 'privacy-veil' ? {open:false} : null,
    hasFocus: () => true, elementFromPoint: (_, y) => Object.values(stage.undo.nodes)[Math.floor(y / 12)],
    querySelector: () => modal?.open && modal,
    body: { append() {} },
    createElement(tag) {
      assert.equal(tag, 'dialog')
      const controls = {}
      modal = Object.assign(new Control(), {
        querySelector(key) {
          if (key === '[data-ack]' && !this.innerHTML.includes('data-ack')) return null
          return controls[key] ??= new Control()
        },
        classList: { add(name) { assert.equal(name, 'sx-delivery-review') } },
        showModal() { this.open = true },
        close() { this.open = false; this.dispatchEvent(new Event('close')) },
        remove() {},
        submit() { this.querySelector('form').dispatchEvent(new Event('submit', { cancelable: true })) },
      })
      modal.querySelector('form').querySelector = key => modal.querySelector(key)
      return modal
    },
  })
  const { sessions } = await api('sessions')
  const rows = sessionRows(indexSessions(sessions), { episodes: [] }, { sessions: [] })
  const person = rows.find(s => s.kind === 'person')
  const group = rows.find(s => s.kind === 'group')
  const direct = await api('sessions/' + encodeURIComponent(person.id))
  const room = await api('sessions/' + encodeURIComponent(group.id))
  const card = {
    id: 'card', version: 1, state: 'draft', level: 'ask', text: 'Original', channel: 'needs',
    messageId: room.messages.at(-1).id, redLines: [], createdAt: 1,
  }
  const calls = []
  const errors = []
  const episodes = []
  const auto = { ...card, id: 'auto', level: 'auto_undo', undo: { phase: 'waiting', remainingMs: 60000, visibleMs: 0 } }
  const deliveries = '/core/sessions/' + encodeURIComponent(group.id) + '/deliveries'
  let current
  let answer
  let revision
  let prepared
  const ui = { data: {
    connection: { mode: 'local' }, meta: { owner: person.owner }, episodes: [], can: { sessions: true }, runtime: { sessions: [] },
    workspace: { sessionsAvailable: true, chief: {}, settings: {}, sessions: [] },
  } }
  const workspace = createWorkspace({
    ui, $: id => ({ 'stage-header': {}, 'stage-wrap': stage, 'stage-body': stage })[id],
    esc: String, avatarHtml: () => '', renderLivingAssistantAvatar: () => '', drawLivingMecCanvases() {},
    error: error => errors.push(error), renderAll() {}, async refresh() {},
    reviseDraft: (episode, instruction, input) => episodes.push([episode.id, input.text, instruction]),
    async apiGet(path) {
      assert.equal(path, '/core/sessions/' + encodeURIComponent(current.session.id))
      return structuredClone(current)
    },
    async apiPost(path, body) {
      calls.push({ path, body })
      if (path === '/core/chief/ask') {
        if (revision) return revision.promise
        answer = await api('chief/ask', 'POST', body)
        return answer
      }
      if (path === '/desk/chief/message') throw Error('Whisper must not enter main history')
      if (path === deliveries) {
        assert.equal(body.replyRevision, current.replyRevision)
        prepared = { id: 'manual', text: body.text, version: 3, state: 'draft', level: 'ask', redLines: ['commitment'] }
        return prepared
      }
      for (const draft of [card, prepared, auto]) {
        if (draft && path === deliveries + '/' + draft.id + '/decision') {
          assert.equal(body.version, draft.version)
          if (body.decision === 'visible') return draft
          if (body.decision === 'reject') return { ...draft, state: 'denied' }
          if (body.decision === 'approve') return { ...draft, state: 'confirmed', evidence: 'read_back', receipt: 'fixed:receipt' }
        }
      }
      throw Error('Unexpected request ' + path)
    },
  })
  // The private-question toggle is found by its label; other chips may follow it (prototype order).
  const whisperChip = () => stage.chips.find(chip => [t('conv_whisper'), t('conv_exit_whisper')].includes(chip.textContent))
  let eventRevision = 0
  async function open(row, delivery, changes) {
    const session = { ...row, canDeliver: true, ...changes }
    const { messages, replyRevision } = row === group ? room : direct
    current = { session, messages, replyRevision, related: [], delivery }
    ui.data.workspace.sessions = [{ ...session, eventRevision: ++eventRevision }]
    ui.route = 'view:' + row.id
    workspace.renderPage()
    await settle()
  }

  await open(person)
  stage.input.type('Public')
  whisperChip().click()
  await settle()
  await open(person)
  assert.equal(whisperChip()['aria-pressed'], 'true')
  assert.equal(stage.input.value, '')
  stage.input.type('Private')
  stage.input.setSelectionRange(2, 4)
  const refreshing = open(person)
  assert.equal(stage.input.value, 'Private')
  assert.equal(whisperChip()?.['aria-pressed'], 'true')
  await refreshing
  assert.equal(stage.input.value, 'Private')
  assert.equal(whisperChip()['aria-pressed'], 'true')
  assert.equal(whisperChip().textContent, t('conv_exit_whisper'))
  assert.equal(stage.input.placeholder, t('conv_whisper'))
  assert.equal(document.activeElement, stage.input)
  assert.deepEqual([stage.input.selectionStart, stage.input.selectionEnd], [2, 4])
  whisperChip().click()
  await settle()
  assert.equal(stage.input.value, 'Public')
  const loading = open(person)
  assert.equal(stage.input.value, 'Public')
  stage.input.type('Public continued')
  await loading
  assert.equal(stage.input.value, 'Public continued')
  workspace.renderPage()
  whisperChip().click()
  await settle()
  assert.equal(stage.input.value, 'Private')
  stage.input.dispatchEvent(Object.assign(new Event('keydown'), { key: 'Enter' }))
  await settle()
  await until(() => answer || errors.length, 'Private answer')
  await settle()
  assert.deepEqual(errors, [])
  assert.equal(calls.length, 1)
  assert.equal(calls[0].path, '/core/chief/ask')
  assert.equal(calls[0].body.question, person.name + '\nPrivate')
  assert.equal(calls[0].body.stream, person.streams[0])
  assert.ok(calls[0].body.requestId && !calls[0].body.mainConversation && !calls[0].body.sessionId)
  assert.equal(ui.route, 'view:' + person.id)
  const chief = rows.find(s => s.kind === 'superagent')
  const main = await api('sessions/' + encodeURIComponent(chief.id))
  assert.deepEqual(main.messages, [])
  answer = undefined
  await open(person)
  whisperChip().click()
  await settle()
  await open(person, undefined, { canDeliver: false })
  stage.input.type('Ask only')
  await open(person)
  assert.equal(stage.input.value, 'Ask only')
  assert.equal(whisperChip()['aria-pressed'], 'true')
  eventRevision--
  await open(person, undefined, { owner: 'different' })
  assert.equal(stage.input.value, '')
  whisperChip().click()
  await settle()
  assert.equal(stage.input.value, '')
  stage.input.type('Another private message')
  await open(group, card)
  assert.equal(stage.input.value, '')
  assert.equal(whisperChip()['aria-pressed'], 'false')
  console.log('PASS private selection, input separation, focus, owner and room changes')
  stage.editor.type('Edited')
  stage.input.type('Shorten')
  stage.send.click()
  await until(() => answer || errors.length, 'Chief revision')
  await settle()
  assert.deepEqual({ revise: calls.at(-1)?.path, errors }, { revise: '/core/chief/ask', errors: [] })
  assert.equal(calls.at(-1).body.question, t('mac_room_rewrite', { instruction: 'Shorten', draft: 'Edited' }))
  assert.equal(stage.editor.value, answer.answer.trim())
  assert.equal(stage.input.value, '')
  assert.equal(calls.length, 2)
  console.log('PASS Core revision of the edited card without a delivery request')

  const review = async () => {
    stage.querySelector('[data-conv="approve"]').click()
    await settle()
    assert.ok(modal.open)
  }
  const acknowledge = () => {
    const ack = modal.querySelector('[data-ack]')
    ack.checked = true
    ack.dispatchEvent(new Event('change'))
  }
  await open(group, card)
  assert.equal(stage.editor.value, answer.answer.trim())
  await review()
  assert.equal(prepared.text, stage.editor.value)
  assert.equal(calls.length, 3)
  await open(group, card)
  modal.querySelector('[data-reject]').click()
  await settle()
  assert.equal(calls.at(-1).path, deliveries + '/manual/decision')
  assert.equal(calls.at(-1).body.decision, 'reject')
  assert.equal(stage.editor.value, answer.answer.trim())
  stage.editor.type(card.text)
  await review()
  modal.querySelector('[data-close]').click()
  await settle()
  assert.equal(calls.length, 4)
  assert.equal(stage.editor.value, card.text)
  console.log('PASS cancelling both reviews preserves the card and discards only the temporary draft')

  revision = Promise.withResolvers()
  stage.input.type('Shorten')
  stage.send.click()
  await open(group, card)
  stage.editor.type('New edit')
  revision.resolve({ stoppedReason: 'completed', answer: 'Late result' })
  await settle()
  assert.equal(stage.editor.value, 'New edit')
  assert.equal(errors.pop(), t('session_draft_changed'))
  assert.equal(stage.input.value, 'Shorten')
  revision = Promise.withResolvers()
  stage.send.click()
  current.delivery = auto
  revision.resolve({ stoppedReason: 'completed', answer: 'Stale result' })
  await settle()
  assert.equal(errors.pop(), t('delivery_changed'))
  assert.equal(stage.editor.value, 'New edit')
  current.delivery = card
  await review()
  current.delivery = auto
  acknowledge()
  modal.submit()
  await settle()
  assert.equal(modal.querySelector('[role="alert"]').textContent, t('delivery_changed'))
  assert.equal(calls.at(-1).path, deliveries)
  modal.close()
  await settle()
  await open(group, { ...auto, messageId: 'older' })
  assert.equal(stage.editor, null)
  assert.equal(stage.input.value, '')
  assert.equal(stage.input.placeholder, t('tree_ask'))
  assert.equal(calls.at(-1).path, deliveries + '/manual/decision')
  assert.equal(calls.filter(c => c.body.decision === 'approve').length, 0)
  await open(group, auto)
  assert.equal(calls.at(-1).body.decision, 'visible')
  stage.input.type('Private during undo')
  await open(group, card)
  assert.equal(stage.input.value, 'Private during undo')
  assert.equal(whisperChip()['aria-pressed'], 'true')
  whisperChip().click()
  await settle()
  assert.equal(stage.input.value, '')
  assert.equal(stage.editor.value, card.text)
  console.log('PASS late edits, stale auto_undo, visible timer and private input during undo')

  stage.editor.type('Revised')
  await review()
  modal.submit()
  await settle()
  assert.equal(calls.at(-1).path, deliveries)
  acknowledge()
  modal.submit()
  await settle()
  assert.deepEqual(calls.slice(-2).map(c => [c.path, c.body.decision, c.body.version]), [
    [deliveries, undefined, undefined], [deliveries + '/manual/decision', 'approve', 3],
  ])
  assert.equal(calls.at(-1).body.acknowledgedRedLines, true)
  assert.equal(modal.open, false)
  assert.deepEqual(errors, [])
  console.log('PASS explicit acknowledgement, confirmed read-back and no separate rejection after approval')

  await open(group, card)
  stage.editor.type('Previous edit')
  stage.input.type('Previous instruction')
  await open(group, { ...card, version: 2 })
  assert.equal(stage.editor.value, card.text)
  assert.equal(stage.input.value, '')
  stage.editor.type('Only for this owner')
  await review()
  const beforeSwitch = calls.length
  eventRevision--
  await open(group, card, { owner: 'another owner' })
  assert.equal(modal.open, false)
  assert.equal(stage.editor.value, card.text)
  assert.equal(calls.length, beforeSwitch)
  ui.data.episodes = [{ id: 'episode', status: 'pending' }]
  await open(group, undefined, { episodeId: 'episode', draft: { text: 'From task' } })
  stage.input.type('Rephrase')
  stage.send.click()
  await settle()
  assert.deepEqual(episodes, [['episode', 'From task', 'Rephrase']])
  assert.deepEqual(errors, [])
  console.log('PASS version change, owner change during review and original task revision')
})
