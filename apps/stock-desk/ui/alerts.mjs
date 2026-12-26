import { createAppSdk } from 'supamec/sdk'
import { fmtPrice } from './format.mjs'

const sdk = createAppSdk({ appName: 'Stock Desk', appVersion: '1.0.0' })
const listEl = document.getElementById('alerts-list')
const statusEl = document.getElementById('alert-status')
const aiEl = document.getElementById('ai-output')

/** The host checks once a minute, also while the app is closed. Two missed checks mean nobody is watching. */
const WATCH_GAP_MS = 150_000

async function loadAlerts() {
  if (!listEl) return
  const alerts = (await sdk.storage.get('alerts')) || []
  const checkedAt = Number((await sdk.storage.get('stop_loss_watch'))?.checkedAt || 0)
  const watching = Date.now() - checkedAt < WATCH_GAP_MS
  const time = new Date(checkedAt).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })
  const waiting = watching ? `监控中，关掉应用也会每分钟检查（上次 ${time}）` : '现在没有在监控'
  listEl.innerHTML = alerts.length
    ? alerts.map((a) => `<li><strong>${a.symbol}</strong> 止损线 ${fmtPrice(a.stopPrice)} · ${a.triggered ? '已触发' : waiting}</li>`).join('')
    : '<li class="muted">暂无止损线</li>'
}

const SAVED = {
  executed: '已保存，开始监控。',
  scheduled_auto_undo: '已提交。1 分钟内可以在「动作审批与记录」里撤回，之后开始监控。',
  pending_owner_approval: '等你批准后开始监控。',
}

document.getElementById('alert-form')?.addEventListener('submit', async (e) => {
  e.preventDefault()
  const symbol = document.getElementById('alert-symbol').value
  const stopPrice = Number(document.getElementById('stop-price').value)
  const res = await sdk.actions.invoke('set_stop_loss', { symbol, stopPrice })
  if (statusEl) statusEl.textContent = SAVED[res.outcome] || `没有保存：${res.reason || '请再试一次'}`
  await loadAlerts()
})

document.getElementById('ask-brief')?.addEventListener('click', async () => {
  if (aiEl) aiEl.textContent = '正在调用授权 Agent 分析当前行情与持仓...'
  try {
    const latest = await sdk.data.latest('quotes')
    const book = await sdk.storage.get('paper_book')
    const prompt = `总结当前模拟持仓与行情风险：\n行情=${JSON.stringify(latest?.payload?.quotes || [])}\n持仓=${JSON.stringify(book || {})}`
    const res = await sdk.agent.ask(prompt)
    if (aiEl) aiEl.textContent = `${res.text || '无回复'}\n\n[tokens: ${res.consumedTokens}]`
  } catch (err) {
    if (aiEl) aiEl.textContent = 'Agent 调用受限: ' + (err?.message || String(err))
  }
})

sdk.ready().then(() => loadAlerts())
sdk.data.subscribe('alerts', () => { void loadAlerts() })
setInterval(() => { void loadAlerts() }, 30_000)
