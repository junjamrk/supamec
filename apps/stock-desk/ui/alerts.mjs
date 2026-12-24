import { createAppSdk } from 'supamec/sdk'
import { fmtPrice } from './format.mjs'

const sdk = createAppSdk({ appName: 'Stock Desk', appVersion: '1.0.0' })
const listEl = document.getElementById('alerts-list')
const statusEl = document.getElementById('alert-status')
const aiEl = document.getElementById('ai-output')

async function loadAlerts() {
  const alerts = (await sdk.storage.get('alerts')) || []
  if (!listEl) return
  listEl.innerHTML = alerts.length
    ? alerts.map((a) => `<li><strong>${a.symbol}</strong> 止损线 ${fmtPrice(a.stopPrice)} ${a.triggered ? '· 已触发' : '· 监控中'}</li>`).join('')
    : '<li class="muted">暂无止损线</li>'
}

document.getElementById('alert-form')?.addEventListener('submit', async (e) => {
  e.preventDefault()
  const symbol = document.getElementById('alert-symbol').value
  const stopPrice = Number(document.getElementById('stop-price').value)
  const res = await sdk.actions.invoke('set_stop_loss', { symbol, stopPrice })
  if (statusEl) statusEl.textContent = `预警设置结果: ${res.outcome}`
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
