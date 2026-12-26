import { createAppSdk } from 'supamec/sdk'
import { fmtPrice } from './format.mjs'

const sdk = createAppSdk({ appName: 'Stock Desk', appVersion: '1.0.0' })
const statusEl = document.getElementById('order-status')
const cashBadge = document.getElementById('cash-badge')
const tbody = document.getElementById('positions-body')

const OUTCOMES = { executed: '已成交', denied: '没有成交', pending_owner_approval: '等你批准', unknown: '结果不确定，请核对持仓' }

function outcomeText(res) {
  return `${OUTCOMES[res.outcome] || res.outcome}（${res.simulatedPaperExecution ? '模拟盘' : '实盘'}）${res.reason ? '：' + res.reason : ''}`
}

function renderBook(book) {
  if (!book) return
  if (cashBadge) cashBadge.textContent = `模拟现金 ${fmtPrice(book.cash ?? 100000)}`
  const positions = Object.entries(book.positions || {}).filter(([, p]) => p && p.quantity > 0)
  if (!tbody) return
  if (positions.length === 0) {
    tbody.innerHTML = '<tr><td colspan="4" class="muted">暂无持仓</td></tr>'
    return
  }
  tbody.innerHTML = positions
    .map(
      ([sym, p]) =>
        `<tr><td><strong>${sym}</strong></td><td>${p.quantity}</td><td>${fmtPrice(p.avgPrice)}</td><td><button class="btn" data-close="${sym}">一键平仓</button></td></tr>`,
    )
    .join('')
  tbody.querySelectorAll('[data-close]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const symbol = btn.getAttribute('data-close')
      const pos = book.positions?.[symbol]
      const quantity = Math.max(1, Math.trunc(Number(pos?.quantity || 1)))
      const limitPrice = Number(pos?.avgPrice || 100)
      const amount = Math.round(quantity * limitPrice * 100) / 100
      const res = await sdk.actions.invoke(
        'close_position',
        { symbol, quantity, limitPrice },
        { structuredAmount: { currency: 'USD', amount } },
      )
      if (statusEl) statusEl.textContent = `平仓 ${symbol}：${outcomeText(res)}`
    })
  })
}

async function refreshBook() {
  const book = await sdk.storage.get('paper_book')
  if (book) renderBook(book)
}

async function submitOrder(actionId) {
  const symbol = document.getElementById('symbol').value
  const side = document.getElementById('side').value
  const quantity = Number(document.getElementById('quantity').value)
  const limitPrice = Number(document.getElementById('limitPrice').value)
  const amount = Math.round(quantity * limitPrice * 100) / 100
  if (statusEl) statusEl.textContent = '已提交，等你批准…'
  try {
    const res = await sdk.actions.invoke(
      actionId,
      { symbol, side, quantity, limitPrice },
      { structuredAmount: { currency: 'USD', amount } },
    )
    if (statusEl) {
      if (res.data?.mode === 'broker_handoff_pending' || res.data?.executedAtBroker === false) {
        statusEl.textContent = '已批准，但没有成交：没有接入券商，请到券商那里自己下单。'
      } else {
        statusEl.textContent = outcomeText(res)
      }
    }
    await refreshBook()
  } catch (err) {
    if (statusEl) statusEl.textContent = '下单失败: ' + (err?.message || String(err))
  }
}

document.getElementById('order-form')?.addEventListener('submit', (e) => {
  e.preventDefault()
  void submitOrder('place_paper_order')
})
document.getElementById('btn-live')?.addEventListener('click', () => {
  void submitOrder('place_live_order')
})
document.getElementById('refresh-book')?.addEventListener('click', () => {
  void refreshBook()
})

sdk.ready().then(() => refreshBook())
sdk.data.subscribe('portfolio', (frame) => renderBook(frame.payload))
