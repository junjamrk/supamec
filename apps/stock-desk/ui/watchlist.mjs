import { createAppSdk } from 'supamec/sdk'
import { fmtPct, fmtPrice, sparklinePath } from './format.mjs'

const sdk = createAppSdk({ appName: 'Stock Desk', appVersion: '1.0.0' })
const grid = document.getElementById('quotes-grid')
const meta = document.getElementById('feed-meta')

document.getElementById('jump-trading')?.addEventListener('click', () => {
  sdk.ui.selectTab('trading')
})

function renderQuotes(payload) {
  const quotes = Array.isArray(payload?.quotes) ? payload.quotes : []
  if (meta) {
    meta.textContent = `演示数据 · 最新推送 ${new Date(payload?.updatedAt || Date.now()).toLocaleTimeString()} · ${quotes.length} 只标的`
  }
  if (!grid) return
  grid.innerHTML = quotes
    .map((q) => {
      const cls = q.changePct >= 0 ? 'up' : 'down'
      const stroke = q.changePct >= 0 ? '#14B8A6' : '#E04F33'
      return `<article class="card">
        <div class="row">
          <span class="symbol">${q.symbol}</span>
          <span class="${cls}">${fmtPct(q.changePct)}</span>
        </div>
        <div class="price">${fmtPrice(q.price)}</div>
        <div class="muted">${q.name} · 最高 ${fmtPrice(q.high)} / 最低 ${fmtPrice(q.low)}</div>
        <svg class="spark" viewBox="0 0 220 42" preserveAspectRatio="none">
          <path d="${sparklinePath(q.history)}" fill="none" stroke="${stroke}" stroke-width="2.2" stroke-linecap="round"/>
        </svg>
      </article>`
    })
    .join('')
}

sdk.ready().then(async () => {
  const latest = await sdk.data.latest('quotes')
  if (latest?.payload) renderQuotes(latest.payload)
})

sdk.data.subscribe('quotes', (frame) => {
  renderQuotes(frame.payload)
})
