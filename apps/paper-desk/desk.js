// Both series are fictional. Prices are integer hundredths until the host boundary.
const markets = {
  COVE: [7630,7755,7720,7800,8060,7922,7885,7980,7842,7920,7590,7500,7825,7899,7900,
    8130,8260,8200,8080,8040,8135,8100,8230,8455,8315,8530,8575,8390,8310,8425],
  NOVA: [4850,4900,4840,4760,4710,4920,5100,4860,4920,4590,4680,4520,4190,4320,4375,
    4440,4500,4390,4480,4635,4700,4510,4570,4245,4185,4340,4495,4310,4260,4175],
}
const field = id => document.getElementById(id)
const copy = JSON.parse(field('strings').textContent)
let messages, formatter
let side = 'buy'
let request = 1
let phase = 'connecting'
const rpc = (method, params, id) => parent.postMessage({ jsonrpc: '2.0', method, params, ...(id && { id }) }, '*')

function market() {
  const series = markets[field('symbol').value]
  const last = series[series.length - 1]
  const delta = (last / series[0] - 1) * 100
  const low = Math.min(...series)
  const high = Math.max(...series)
  const y = p => (93 - (p - low) * 84 / (high - low)).toFixed(2)
  const line = 'M' + series.map((p, i) => (4 + i * 440 / (series.length - 1)).toFixed(2) + ' ' + y(p)).join(' L')
  field('area').setAttribute('d', line + ' L444 102 L4 102 Z')
  field('trend').setAttribute('d', line)
  field('last').setAttribute('cy', y(last))
  field('price').textContent = field('limit').value = (last / 100).toFixed(2)
  field('delta').textContent = (delta > 0 ? '+' : '') + delta.toFixed(2) + '%'
  field('min').textContent = (low / 100).toFixed(2)
  field('max').textContent = (high / 100).toFixed(2)
  document.documentElement.style.setProperty('--up', delta < 0 ? '#ffb69e' : '#bef699')
  update()
}

function update() {
  const editing = phase === 'editing'
  const valid = field('quantity').validity.valid && field('limit').validity.valid
  const cents = Math.round(field('limit').valueAsNumber * 100) * field('quantity').valueAsNumber
  field('amount').textContent = valid ? formatter.format(cents / 100) : '—'
  field('submit').disabled = !editing || !valid
  field('status').textContent = messages[!editing ? phase === 'sending' ? 'sending' : 'start' : valid ? 'ready' : 'change']
}

function editing(enabled) {
  for (const id of ['buy', 'sell', 'symbol', 'quantity', 'limit']) field(id).disabled = !enabled
  update()
}

function layout({ theme, containerDimensions: size }) {
  const root = document.documentElement
  if (theme) root.classList.toggle('dark', theme === 'dark')
  if (size?.width > 0 && size.height > 0) {
    root.style.setProperty('--width', size.width + 'px')
    root.style.setProperty('--height', size.height + 'px')
  }
}

function connect(context) {
  const lang = context.locale?.startsWith('en') ? 'en' : 'zh'
  document.documentElement.lang = lang
  layout(context)
  formatter = new Intl.NumberFormat(lang, { minimumFractionDigits: 2, maximumFractionDigits: 2 })
  messages = copy[lang]
  for (const el of document.querySelectorAll('[data-copy]')) el.textContent = messages[el.dataset.copy]
  for (const name of Object.keys(markets)) field('symbol').add(new Option(name, name))
  document.querySelector('main').hidden = false
  market()
  editing(false)
}

for (const id of ['buy', 'sell']) field(id).onclick = () => {
  side = id
  field('buy').setAttribute('aria-pressed', String(id === 'buy'))
  field('sell').setAttribute('aria-pressed', String(id === 'sell'))
  update()
}
field('symbol').onchange = market
field('limit').oninput = field('quantity').oninput = update
field('submit').onclick = () => {
  if (phase !== 'editing' || field('submit').disabled) return
  const input = { symbol: field('symbol').value, side, quantity: field('quantity').valueAsNumber, limitPrice: field('limit').valueAsNumber }
  phase = 'sending'
  editing(false)
  rpc('tools/call', { name: 'session.action', arguments: { action: 'limit-order', input } }, ++request)
}

window.addEventListener('message', event => {
  const m = event.data
  if (event.source !== parent || event.origin !== 'null' || m?.jsonrpc !== '2.0') return
  if (m.method === 'ui/notifications/host-context-changed') return layout(m.params)
  if (phase === 'connecting' && m.id === 1 && m.result?.hostContext) {
    phase = 'initializing'
    connect(m.result.hostContext)
    rpc('ui/notifications/initialized', {})
  } else if (phase === 'initializing' && m.method === 'ui/notifications/tool-input') {
    const action = m.params?.arguments?.actions?.find(row => row.id === 'limit-order')
    if (action?.kind !== 'order' || action?.delivery !== 'simulation') {
      field('status').textContent = messages.blocked
      return
    }
    phase = 'editing'
    editing(true)
  } else if (phase === 'sending' && m.id === request) {
    phase = 'editing'
    editing(true)
    field('status').textContent = m.result?.structuredContent?.status === 'pending' ? messages.pending : messages.blocked
  }
})
rpc('ui/initialize', { protocolVersion: '2026-01-26', appInfo: { name: 'Paper Desk', version: '1.0.0' }, appCapabilities: {} }, request)
