import { createCore } from '/data/transport.js'
import { previewConnection } from './agent-preview.js'

const sheet = document.createElement('link')
sheet.rel = 'stylesheet'
sheet.href = new URL('./agent-access.css', import.meta.url).href
document.head.append(sheet)

// 默认服务器只展示示例，回环验收才使用本机网页已有的同源代理。
const bridge = location.hostname === '127.0.0.1' && new URLSearchParams(location.search).get('bridge') === 'local'
const client = bridge ? createCore({ base:'/core', token:null }) : previewConnection()
const sources = '/api/models/connections'
const status = '/api/runtimes/programs'
const names = { 'claude-code':'Claude Code', codex:'Codex', antigravity:'Antigravity', pi:'Pi' }
const wires = { chat:'聊天', responses:'Responses', anthropic:'Anthropic' }
const preferred = { chat:'pi', responses:'codex', anthropic:'claude-code' }
const available = p => p?.version && !['too_old','not_installed'].includes(p.state)
const messages = {
  demo: '这里只接受示例词 demo。请不要输入真实密钥。', key_rejected: '密钥未通过，请检查提供方和密钥。',
  model_unavailable: '没有可用的对话模型。请展开选项填写模型名。',
  provider_unreachable: '没有取得模型列表。请检查服务地址，或展开选项填写模型名。',
  provider_invalid: '没有收到有效试答，保留原来的连接。', provider_error: '没有完成试答，请检查接口格式、模型和密钥。',
  limit: '今天的用量已到上限。', program_install_failed: '安装未完成。请检查网络和磁盘空间后重试。',
  program_unavailable: '未找到可用的程序，请重新探测。', provider_changed: '连接已经更改，请重新探测。',
}
const esc = value => String(value ?? '').replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;')
const button = (action, text, id = '') => `<button type="button" class="ag-btn" data-action="${action}" data-id="${esc(id)}">${esc(text)}</button>`

function program(p, current) {
  const isCurrent = current?.kind === 'program' && current.id === p.id
  const label = names[p.id]
  const use = isCurrent ? '<span class="ag-good">幕僚在用</span>' : button('use','交给幕僚',p.id)
  const [hint, control] = {
    ready: ['已探测到程序', use],
    signed_out: ['可使用密钥', `<span class="ag-caption">在 ${label} 中登录</span>`],
    adapter_missing: ['已有程序，缺转接', button('install','补装转接',p.id)],
    not_installed: ['未安装', button('install','安装 '+label,p.id)],
    too_old: ['已有版本较旧', button('install','另装新版',p.id)],
    unknown: ['尚未确认登录', button('refresh','重新探测')],
  }[p.state]
  return `<div class="ag-program">
    <span class="ag-dot" data-on="${p.state === 'ready'}"></span>
    <div><strong>${label}</strong><div class="ag-caption">${hint}${p.version ? ' · '+esc(p.version):''}</div></div>
    ${control}
  </div>`
}

export function agentsPane() {
  return '<section data-twin-agents class="ag-root" aria-label="连接幕僚"><p role="status">正在读取本机程序…</p></section>'
}

export async function bindAgents(root) {
  const el = root.querySelector('[data-twin-agents]')
  if (!el) return
  const $ = selector => el.querySelector(selector)
  let programs, state, presets
  try {
    const [list, saved, catalog] = await Promise.all([client.get(status), client.get(sources), client.get(sources+'/catalog')])
    programs = list.programs.filter(p => Object.hasOwn(names,p.id))
    state = saved
    presets = catalog.presets
  } catch {
    el.innerHTML = `<p role="alert">暂时无法读取本机连接。${button('refresh','重试')}</p>`
    $('button').onclick = () => bindAgents(root)
    return
  }
  if (!el.isConnected) return
  el.innerHTML = `<div class="ag-head"><h2>连接幕僚</h2>
    <span class="ag-tag">${bridge ? '本机连接' : '仅演示 · 请填 demo，不要粘贴真实密钥'}</span></div>
    <div class="ag-current" hidden></div>
    <form class="ag-panel" data-connect autocomplete="off">
      <h3>用 API 密钥</h3>
      <div class="ag-fields">
        <label>提供方<select aria-label="提供方" data-provider>${presets.map(p=>`<option value="${esc(p.id)}">${esc(p.name)}</option>`).join('')}
          <option value="custom">自定义服务</option></select></label>
        <label>API 密钥<input data-key type="password" required autocomplete="new-password" spellcheck="false"
          autocapitalize="none" placeholder="${bridge ? '粘贴密钥' : '示例词 demo'}"></label>
      </div>
      <div class="ag-fields" data-custom hidden>
        <label>服务地址<input type="url" data-url autocomplete="off" placeholder="https://…/v1"></label>
        <label>接口格式<select aria-label="接口格式" data-wire>${Object.entries(wires).map(([k,v])=>`<option value="${k}">${v}</option>`).join('')}</select></label>
      </div>
      <details><summary>模型与接口选项</summary>
        <div class="ag-fields">
          <label>模型名<input data-model placeholder="自动选择对话模型" autocomplete="off"></label>
          <label data-protocol>提供方接口<select data-endpoint></select></label>
        </div>
      </details>
      <div class="ag-submit"><div><strong data-plan></strong>
        <div class="ag-caption">试答一次，可能产生费用。密钥保存在系统钥匙串，连接后仅用于幕僚。</div></div>
        <button class="ag-btn ag-primary" type="submit" data-confirm>测试并连接</button>
      </div>
    </form>
    <div class="ag-notice" role="status" aria-live="polite"></div>
    <section class="ag-panel">
      <div class="ag-head"><h3>沿用已有订阅</h3>${button('refresh','重新探测')}</div>
      <p class="ag-caption">安装只写入 SupaMec 文件夹。先在程序自己的窗口登录，交给幕僚后会使用该订阅的额度。</p>
      <div data-programs></div>
    </section>`
  const select = $('[data-provider]'), key = $('[data-key]'), endpoint = $('[data-endpoint]')
  const url = $('[data-url]'), model = $('[data-model]'), wire = $('[data-wire]')
  const notice = $('.ag-notice')
  const mode = () => presets.find(v=>v.id===select.value)
  const get = id => programs.find(p=>p.id===id)
  const report = (message, fail=false) => {
    notice.textContent = message
    notice.dataset.error = String(fail)
  }
  const custom = () => select.value === 'custom' || mode()?.endpoints.some(p=>p.baseUrl.includes('{'))
  const address = () => custom() ? { wireApi:wire.value, baseUrl:url.value.trim() } : mode().endpoints[Number(endpoint.value)]
  const plan = () => {
    const { wireApi } = address()
    const choice = get(preferred[wireApi])
    const id = available(choice) ? choice.id : 'pi'
    const needsPi = (!model.value.trim() || id==='pi') && !available(get('pi'))
    $('[data-plan]').textContent = (needsPi ? (id==='pi' ? '安装 Pi 和转接，再' : '安装 Pi 查询模型，再') : '') + '用 '+names[id]+' 试答'
    $('[data-confirm]').textContent = needsPi ? '安装并连接' : '测试并连接'
    return {needsPi}
  }
  const setProvider = () => {
    const endpoints = mode()?.endpoints ?? []
    $('[data-custom]').hidden = !custom()
    $('[data-protocol]').hidden = !!custom() || endpoints.length < 2
    url.required = !!custom()
    if (custom()) wire.value = endpoints[0]?.wireApi ?? 'chat'
    endpoint.innerHTML = endpoints.map((p,i)=>`<option value="${i}">${wires[p.wireApi]} · ${esc(p.baseUrl)}</option>`).join('')
    const pos = endpoints.findIndex(p=>p.wireApi!=='chat' && available(get(preferred[p.wireApi])))
    endpoint.selectedIndex = Math.max(pos,0)
    key.value = ''
    model.value = ''
    plan()
  }
  select.value = presets.find(p=>p.id==='deepseek')?.id ?? presets[0]?.id ?? 'custom'
  select.onchange = setProvider
  wire.onchange = endpoint.onchange = model.oninput = plan
  setProvider()
  const paint = () => {
    const choice = state.thinking
    const chosen = state.providers.find(p=>choice?.kind==='provider' && p.id===choice.id)
    const current = $('.ag-current')
    current.hidden = !choice
    current.innerHTML = choice ? `
      <div class="ag-head"><div><span class="ag-good">幕僚在用</span> <strong>${esc(chosen?.name ?? names[choice.id])}</strong>
        ${chosen?.agent ? ' · '+names[chosen.agent]:''} <span class="ag-caption">${esc(choice.model)}</span></div>
        ${chosen ? button('test','复测',chosen.id):''}
      </div>
      <form data-ask><input required aria-label="问幕僚" autocomplete="off" placeholder="问幕僚一句，使用当前连接">
        <button class="ag-btn" type="submit">发送给幕僚</button></form><output data-answer></output>` : ''
    $('[data-programs]').innerHTML = Object.keys(names).map(id=>get(id)).filter(Boolean).map(p=>program(p,choice)).join('')
    plan()
  }
  paint()
  const install = async id => {
    report('正在安装 '+names[id]+'，完成后会重新探测…')
    const result = await client.post(status+'/install',{id})
    programs = result.programs
    paint()
  }
  const run = async fn => {
    if (el.ariaBusy === 'true') return
    el.ariaBusy = 'true'
    const busy = value => el.querySelectorAll('input,select,button').forEach(i=>{ i.disabled=value })
    busy(true)
    try { await fn() }
    catch (error) {
      report(messages[error.body?.code ?? error.body?.error ?? error.message] ?? '操作未完成，请检查本机程序和连接后重试。', true)
    } finally {
      el.ariaBusy = 'false'
      busy(false)
    }
  }
  el.onsubmit = event => {
    event.preventDefault()
    const form = event.target
    if (form.matches('[data-ask]')) {
      const input = form.querySelector('input')
      if (!input.value.trim()) return
      return run(async()=>{
        const out = $('[data-answer]')
        out.textContent = '幕僚正在回答…'
        const result = await client.post('/api/chief/ask',{question:input.value.trim(),requestId:crypto.randomUUID(),mainConversation:true})
        out.textContent = result.stoppedReason === 'completed' ? result.answer : '本次未能回答，请核对连接。'
      })
    }
    const secret = key.value.trim()
    key.value = ''
    if (!secret) return report('请粘贴密钥。',true)
    const data = { name:mode()?.name ?? '自定义服务', ...address(), ...(model.value.trim() && {model:model.value.trim()}) }
    return run(async()=>{
      if (!bridge && secret !== 'demo') throw Error('demo')
      if (plan().needsPi) await install('pi')
      if (!el.isConnected) return
      report('正在试答，还没有更换连接…')
      await client.post(sources+'/connect',{...data,secret})
      state = await client.get(sources)
      paint()
      report(bridge ? '试答通过' : '示例已连接')
      $('.ag-current').scrollIntoView({block:'nearest'})
    })
  }
  el.onclick = event => {
    const target = event.target.closest('[data-action]')
    if (!target) return
    const {action,id} = target.dataset
    run(async()=>{
      if (action==='install') {
        await install(id)
        report(names[id]+' 安装完成')
      } else if (action==='refresh') {
        report('正在探测…')
        await client.post(status,{})
        await bindAgents(root)
      } else if (action==='test') {
        const p = state.providers.find(row=>row.id===id)
        report('正在复测…')
        await client.post(sources+'/test',{id,revision:p.revision,model:state.thinking.model})
        report('复测通过')
      } else if (action==='use') {
        await client.put(sources+'/uses',{purpose:'thinking',selected:{kind:'program',id,model:''},subscriptionAcknowledged:true})
        state = await client.get(sources)
        paint()
        report('幕僚改用 '+names[id])
      }
    })
  }
}
