/*
 * Adapted from modelcontextprotocol/ext-apps 2.2.0, src/app-bridge.ts and
 * src/message-transport.ts, by Olivier Chafik and the MCP contributors.
 * Copyright (c) 2024-2025 Model Context Protocol a Series of LF Projects, LLC.
 * MIT and Apache-2.0 contributions. See the accompanying upstream LICENSE.
 * SupaMec v2 upgrades (H3, H4, H7, H8, H9): bidirectional Guest SDK injection,
 * live SSE data.subscribe push, isolated per-app storage.{get,set,list,delete},
 * OutboundGate actions.invoke (including money/paper_trade guards),
 * scoped agent.{ask,decide}, runtime permissions.request, multi-tab & hot-reload.
 *
 * NOTE: Keep exports strictly `export function` and `export class` for mac-resources.mjs.
 */
const LATEST_PROTOCOL_VERSION = '2026-01-26'
const encoder = new TextEncoder()
const record = value => value !== null && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype
const string = (value, max) => typeof value === 'string' && value.length > 0 && value.length <= max
const optString = (value, max) => value === undefined || (typeof value === 'string' && value.length <= max)
const fits = (value, bytes) => typeof value === 'string' && value.length <= bytes && encoder.encode(value).length <= bytes

export function boundedJson(value, bytes = 65_536) {
  const seen = new Set()
  let remaining = bytes
  function visit(v, depth) {
    if (--remaining < 0 || depth > 20) return false
    if (typeof v === 'string') return (remaining -= v.length) >= 0
    if (v === null || typeof v === 'boolean' || Number.isFinite(v)) return true
    if (seen.has(v) || !(record(v) || Array.isArray(v))) return false
    seen.add(v)
    if (Array.isArray(v)) {
      if (v.length > remaining) return false
      for (const item of v) if (!visit(item, depth + 1)) return false
    } else {
      for (const key in v) {
        if (!Object.hasOwn(v, key) || key === '__proto__' || key === 'constructor' || key === 'prototype') return false
        if ((remaining -= key.length) < 0 || !visit(v[key], depth + 1)) return false
      }
    }
    return true
  }
  return visit(value, 0) && fits(JSON.stringify(value), bytes)
}

function normalizeAction(raw) {
  if (!raw || typeof raw !== 'object') throw Error('Invalid action')
  const id = raw.id
  const kind = raw.kind ?? 'local_state'
  const audience = raw.audience ?? 'self'
  const defaultLevel = raw.defaultAutonomy ?? raw.defaultLevel ?? 'ask'
  const topRisk = typeof raw.risk === 'string' ? raw.risk : undefined
  const spend = raw.spendLimits && typeof raw.spendLimits === 'object' ? raw.spendLimits : null
  const monObj = raw.monetary && typeof raw.monetary === 'object' ? raw.monetary : null
  const risk = String(monObj?.risk ?? topRisk ?? (kind === 'order' ? 'paper_trade' : 'normal'))
  const tradingMode = String(monObj?.tradingMode ?? (risk === 'paper_trade' || kind === 'order' ? 'paper_simulation' : 'none'))
  const delivery = raw.delivery ?? (tradingMode === 'paper_simulation' ? 'simulation' : 'gated')
  if (![id, kind, audience, defaultLevel].every(f => string(f, 128))) throw Error('Invalid action')
  const currency = monObj?.currency ?? spend?.currency
  const maxPerAct = Number.isFinite(monObj?.maxAmountPerAction) ? monObj.maxAmountPerAction
    : Number.isFinite(spend?.maxPerAction) ? spend.maxPerAction : undefined
  const maxDay = Number.isFinite(monObj?.maxDailyAmount) ? monObj.maxDailyAmount
    : Number.isFinite(spend?.maxDaily) ? spend.maxDaily : undefined
  const monetary = {
    risk,
    involvesMoney: Boolean(monObj?.involvesMoney || raw.involvesMoney || risk === 'money'),
    tradingMode,
    ...(optString(currency, 16) && currency ? { currency } : {}),
    ...(maxPerAct !== undefined ? { maxAmountPerAction: maxPerAct } : {}),
    ...(maxDay !== undefined ? { maxDailyAmount: maxDay } : {}),
  }
  return {
    id,
    title: typeof raw.title === 'string' && raw.title.length <= 160 ? raw.title : id,
    description: typeof raw.description === 'string' && raw.description.length <= 500 ? raw.description : '',
    audience,
    defaultLevel,
    kind,
    delivery,
    monetary,
  }
}

function normalizeTabs(rawTabs) {
  if (!Array.isArray(rawTabs)) return []
  return rawTabs.slice(0, 16).filter(t => t && string(t.id, 64) && string(t.title, 120)).map(t => ({
    id: t.id,
    title: t.title,
    entryPath: typeof t.entryPath === 'string' ? t.entryPath : 'index.html',
    default: Boolean(t.default),
    ...(typeof t.html === 'string' && fits(t.html, 4 * 1024 * 1024) ? { html: t.html } : {}),
  }))
}

const GUEST_SDK_BOOTSTRAP = `<script>(function(){
if(window.supamec)return;
let nextId=1;const pending=new Map(),subs=new Map(),tabSubs=new Set(),latestByTopic=new Map();
let activeTab=null,bootstrapped=false;
function send(msg){parent.postMessage(Object.assign({jsonrpc:'2.0'},msg),'*')}
function callTool(name,args){
  return new Promise((resolve,reject)=>{
    const id='sdk-'+(nextId++);
    pending.set(id,{resolve,reject});
    send({id,method:'tools/call',params:{name,arguments:args||{}}});
  });
}
window.addEventListener('message',function(ev){
  const m=ev.data;if(!m||m.jsonrpc!=='2.0')return;
  if(m.id&&pending.has(m.id)){
    const p=pending.get(m.id);pending.delete(m.id);
    if(m.error)p.reject(new Error(m.error.message||'RPC error'));
    else p.resolve(m.result&&m.result.structuredContent!==undefined?m.result.structuredContent:m.result);
    return;
  }
  if(m.method==='ui/notifications/data-frame'||m.method==='app/notifications/data'){
    const p=m.params||{};const topic=p.topic||p.channel||'*';
    const val=p.data!==undefined?p.data:p.payload;
    latestByTopic.set(topic,val);
    const keys=topic==='*'?['*']:[topic,'*'];
    for(const key of keys){const set=subs.get(key);if(set)set.forEach(fn=>{try{fn(val,p)}catch{}});}
  }else if(m.method==='ui/notifications/tab-changed'||m.method==='app/notifications/tab-changed'){
    activeTab=m.params.tabId;
    tabSubs.forEach(fn=>{try{fn(activeTab)}catch{}});
  }
});
const sdk={
  version:'2.0',
  readSession:()=>callTool('session.read',{}),
  data:{
    subscribe(topic,cb){
      const key=String(topic||'*');
      if(!subs.has(key))subs.set(key,new Set());
      subs.get(key).add(cb);
      callTool('data.subscribe',{topic:key}).then(res=>{
        const val=res&&res.data!==undefined?res.data:(res?res.latest:undefined);
        if(val!==undefined){latestByTopic.set(key,val);try{cb(val,{topic:key,initial:true})}catch{}}
      }).catch(()=>{});
      return ()=>{subs.get(key)?.delete(cb)};
    },
    latest(topic){
      const key=String(topic||'*');
      return latestByTopic.has(key)?Promise.resolve(latestByTopic.get(key)):callTool('data.latest',{topic:key}).then(r=>r&&r.data!==undefined?r.data:r?.latest);
    }
  },
  storage:{
    get:(key)=>callTool('storage.get',{key:String(key)}).then(r=>r&&typeof r==='object'&&'value' in r?r.value:r),
    set:(key,value)=>callTool('storage.set',{key:String(key),value}),
    delete:(key)=>callTool('storage.delete',{key:String(key)}),
    list:(prefix)=>callTool('storage.list',prefix?{prefix:String(prefix)}:{})
  },
  actions:{
    invoke:(actionId,payload,structuredAmount)=>callTool('actions.invoke',{action:String(actionId),input:payload||{},...(structuredAmount?{structuredAmount}:{})}),
    history:()=>callTool('actions.history',{})
  },
  agent:{
    ask:(prompt)=>callTool('agent.ask',{prompt:String(prompt)}),
    decide:(rubric)=>callTool('agent.decide',{rubric})
  },
  permissions:{
    get:()=>callTool('permissions.get',{}),
    request:(requested,reason)=>callTool('permissions.request',{requested:requested||{},reason:String(reason||'')})
  },
  sources:{
    read:(sourceId,query)=>callTool('sources.read',Object.assign({sourceId:String(sourceId)},query||{}))
  },
  tabs:{
    current:()=>activeTab,
    onChange:(cb)=>{tabSubs.add(cb);return ()=>tabSubs.delete(cb)}
  }
};
window.supamec=window.SupaMecSDK=sdk;
window.addEventListener('DOMContentLoaded',function(){
  if(bootstrapped)return;bootstrapped=true;
  const initId='boot-init';
  pending.set(initId,{resolve:function(res){
    activeTab=res?.hostContext?.activeTabId||null;
    send({method:'ui/notifications/initialized',params:{}});
  },reject:function(){}});
  send({id:initId,method:'ui/initialize',params:{protocolVersion:'2026-01-26',appCapabilities:{},appInfo:{name:document.title||'SupaMecApp',version:'2.0'}}});
});
})();<\/script>`

function injectGuestSdk(html) {
  if (typeof html !== 'string') return ''
  if (html.includes('ui/initialize') && (html.includes('window.supamec') || html.includes('app-guest-sdk'))) return html
  const headIdx = html.indexOf('<head>')
  if (headIdx >= 0) return html.slice(0, headIdx + 6) + GUEST_SDK_BOOTSTRAP + html.slice(headIdx + 6)
  return GUEST_SDK_BOOTSTRAP + html
}

export function projectSurface(raw, expected) {
  if (!raw || !/^ui:\/\/[^\s]+$/.test(expected) || !string(expected, 1024) || !string(raw.resource, 1024)) {
    throw Error('Invalid surface')
  }
  const baseExpected = 'ui://' + expected.slice(5).split('/')[0]
  const matchesResource = raw.resource === expected || raw.resource === baseExpected || raw.resource.startsWith(baseExpected + '/')
  if (!matchesResource ||
      !fits(raw.html ?? '', 4 * 1024 * 1024) || !string(raw.digest, 128) ||
      !Array.isArray(raw.actions) || raw.actions.length > 64) {
    throw Error('Invalid surface')
  }
  const ids = new Set()
  const actions = []
  for (const entry of raw.actions) {
    const normalized = normalizeAction(entry)
    if (ids.has(normalized.id)) throw Error('Duplicate action')
    ids.add(normalized.id)
    actions.push(normalized)
  }
  if (!boundedJson(actions)) throw Error('Invalid actions')
  const tabs = normalizeTabs(raw.tabs ?? raw.manifest?.tabs)
  const appId = typeof raw.appId === 'string' && raw.appId ? raw.appId : baseExpected.slice(5)
  return {
    appId,
    resource: expected,
    surfaceResource: raw.resource,
    isV2: Boolean(raw.appId || (Array.isArray(raw.tabs) && raw.tabs.length > 0) || raw.manifest),
    html: injectGuestSdk(raw.html),
    rawHtml: raw.html,
    digest: raw.digest,
    actions,
    tabs,
  }
}

function requestIdentity() {
  if (crypto.randomUUID) return crypto.randomUUID()
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), n => n.toString(16).padStart(2, '0')).join('')
}

class PostMessageTransport {
  constructor(frame, active) {
    this.frame = frame
    this.active = active
    this.eventSource = frame.contentWindow
    this.messageListener = event => {
      if (event.source !== this.eventSource || event.origin !== 'null' || event.ports.length || !this.connected()) return
      const message = event.data
      if (!record(message) || message.jsonrpc !== '2.0' || !string(message.method, 96) || !boundedJson(message, 65_536)) return
      if ('result' in message || 'error' in message || ('params' in message && !record(message.params))) return
      if ('id' in message && !Number.isSafeInteger(message.id) && !string(message.id, 128)) return
      this.onmessage(message)
    }
  }

  connected() {
    return this.frame.isConnected && this.frame.contentWindow === this.eventSource && this.active()
  }

  start() {
    window.addEventListener('message', this.messageListener)
  }

  send(message) {
    if (this.connected()) this.eventSource.postMessage({ jsonrpc: '2.0', ...message }, '*')
  }

  close() {
    window.removeEventListener('message', this.messageListener)
    this.eventSource = null
  }
}

export class AppBridge {
  constructor({ frame, active, surface, sessionId, activeTabId = null, onaction, onrpc, onready, ontabselect, oneditrequest }) {
    this.transport = new PostMessageTransport(frame, active)
    this.transport.onmessage = message => this.receive(message)
    this.surface = surface
    this.activeTabId = activeTabId ?? surface.tabs?.find(t => t.default)?.id ?? surface.tabs?.[0]?.id ?? null
    this.input = { sessionId, appId: surface.appId, resource: surface.resource, actions: surface.actions, tabs: surface.tabs }
    this.onaction = onaction
    this.onrpc = onrpc
    this.onready = onready
    this.ontabselect = ontabselect
    this.oneditrequest = oneditrequest
    this.phase = 'proxy'
    this.guestGeneration = 0
    this.requests = new Set()
    this.transport.start()
    const changed = () => {
      if (this.phase !== 'ready' || !this.transport.connected()) return
      this.transport.send({ method: 'ui/notifications/host-context-changed', params: this.hostContext() })
    }
    this.resize = new ResizeObserver(changed)
    this.resize.observe(frame)
    this.appearance = new MutationObserver(changed)
    this.appearance.observe(document.documentElement, { attributes: true, attributeFilter: ['lang', 'data-color-scheme'] })
  }

  hostContext() {
    const { width, height } = this.transport.frame.getBoundingClientRect()
    return {
      displayMode: 'fullbleed',
      activeTabId: this.activeTabId,
      locale: document.documentElement.lang === 'en' ? 'en' : 'zh-CN',
      theme: document.documentElement.dataset.colorScheme === 'dark' ? 'dark' : 'light',
      containerDimensions: { width: Math.floor(width), height: Math.floor(height) },
    }
  }

  onAppsInitialize() {
    return {
      protocolVersion: LATEST_PROTOCOL_VERSION,
      hostInfo: { name: 'SupaMec', version: '2.0' },
      hostCapabilities: {
        serverTools: {},
        supamecSdk: { dataSubscribe: true, storage: true, gatedActions: true, scopedAgent: true, runtimePermissions: true },
      },
      hostContext: this.hostContext(),
    }
  }

  currentTabHtml() {
    const tab = this.surface.tabs?.find(t => t.id === this.activeTabId)
    return tab?.html ? injectGuestSdk(tab.html) : this.surface.html
  }

  loadEmbedded() {
    const frame = this.transport.frame
    if (this.phase !== 'proxy' || frame.getAttribute('sandbox') !== 'allow-scripts' || frame.hasAttribute('src')) {
      throw Error('Invalid embedded surface')
    }
    this.guestGeneration++
    this.requests.clear()
    this.phase = 'initialize'
    frame.srcdoc = this.currentTabHtml()
    this.transport.eventSource = frame.contentWindow
  }

  pushDataFrame(framePayload) {
    if (this.phase !== 'ready') return
    this.transport.send({ method: 'app/notifications/data', params: framePayload })
  }

  setActiveTab(tabId) {
    this.activeTabId = tabId
    const tab = this.surface.tabs?.find(t => t.id === tabId)
    if (tab?.html) {
      this.hotReloadSurface({ ...this.surface, html: injectGuestSdk(tab.html) }, tabId)
      return
    }
    if (this.phase === 'ready') {
      this.transport.send({ method: 'app/notifications/tab-changed', params: { tabId } })
    }
  }

  hotReloadSurface(nextSurface, nextTabId = this.activeTabId) {
    this.surface = nextSurface
    if (nextTabId) this.activeTabId = nextTabId
    this.input = { ...this.input, activeTabId: this.activeTabId, actions: nextSurface.actions, tabs: nextSurface.tabs }
    this.guestGeneration++
    this.requests.clear()
    this.phase = 'initialize'
    const frame = this.transport.frame
    if (frame.hasAttribute('src')) {
      this.transport.send({ method: 'ui/notifications/sandbox-resource-ready', params: { html: this.currentTabHtml(), reload: true } })
    } else {
      frame.srcdoc = this.currentTabHtml()
      this.transport.eventSource = frame.contentWindow
    }
  }

  sendToolInput(params) {
    this.transport.send({ method: 'ui/notifications/tool-input', params })
  }

  async receive({ id, method, params = {} }) {
    if (id === undefined) {
      if (method === 'ui/notifications/sandbox-proxy-ready' && this.phase === 'proxy') {
        this.phase = 'initialize'
        this.transport.send({ method: 'ui/notifications/sandbox-resource-ready', params: { html: this.currentTabHtml() } })
      } else if (method === 'ui/notifications/initialized' && (this.phase === 'initialized' || this.phase === 'initialize')) {
        this.phase = 'ready'
        this.sendToolInput({ arguments: this.input })
        this.onready?.()
      } else if ((method === 'app/ui.select-tab' || method === 'ui/select_tab') && string(params.tabId, 64)) {
        const handled = await this.ontabselect?.(params.tabId)
        if (!handled) this.setActiveTab(params.tabId)
      } else if (method === 'app/ui.request-edit' || method === 'ui/request_edit') {
        this.oneditrequest?.(typeof params.note === 'string' ? params.note.slice(0, 500) : '')
      }
      return
    }
    const callGen = this.guestGeneration
    const fail = (code, message) => {
      if (callGen === this.guestGeneration) this.transport.send({ id, error: { code, message } })
    }
    const invalid = () => fail(-32602, 'Invalid parameters')
    const deny = () => fail(-32601, 'Method not available')

    if (method === 'ui/initialize' && (this.phase === 'initialize' || this.phase === 'ready')) {
      if (!string(params.protocolVersion, 64) || !record(params.appCapabilities) ||
          !string(params.appInfo?.name, 128) || !string(params.appInfo.version, 64)) return invalid()
      this.guestGeneration++
      this.requests.clear()
      this.phase = 'initialized'
      return this.transport.send({ id, result: this.onAppsInitialize() })
    }
    if (this.phase !== 'ready') return deny()

    const isMcpToolCall = method === 'tools/call'
    const toolName = isMcpToolCall ? params.name
      : method === 'ui/select_tab' ? 'ui.select-tab'
      : method === 'ui/request_edit' ? 'ui.request-edit'
      : method.startsWith('sdk/') ? method.slice(4)
      : method.startsWith('app/') ? method.slice(4) : null
    const args = isMcpToolCall ? (params.arguments ?? {}) : params
    if (!toolName || !record(args) || !boundedJson(args)) return invalid()
    if (toolName === 'ui.select-tab' && string(args.tabId, 64)) {
      const handled = await this.ontabselect?.(args.tabId)
      if (!handled) this.setActiveTab(args.tabId)
      if (callGen === this.guestGeneration) this.transport.send({ id, result: { ok: true } })
      return
    }
    if (toolName === 'ui.request-edit') {
      this.oneditrequest?.(typeof args.note === 'string' ? args.note.slice(0, 500) : '')
      if (callGen === this.guestGeneration) this.transport.send({ id, result: { ok: true } })
      return
    }

    let value
    try {
      if (toolName === 'session.read') {
        value = this.input
      } else if (toolName === 'session.action' || toolName === 'actions.invoke') {
        const actionId = args.action ?? args.actionId
        const input = args.input ?? args.args ?? {}
        const decl = this.surface.actions.find(a => a.id === actionId)
        if (!decl || !record(input) || !boundedJson(input)) return invalid()
        if (this.requests.has(id)) return fail(-32000, 'Duplicate request')
        if (this.requests.size >= 128) this.requests.delete(this.requests.values().next().value)
        this.requests.add(id)
        const result = await this.onaction({
          action: actionId,
          declaration: decl,
          input,
          ...(record(args.structuredAmount) ? { structuredAmount: args.structuredAmount } : {}),
          requestId: requestIdentity(),
          digest: this.surface.digest,
        })
        value = result
      } else if (
        ['data.subscribe', 'data.unsubscribe', 'data.latest', 'storage.get', 'storage.set', 'storage.delete', 'storage.list',
         'actions.history', 'agent.ask', 'agent.decide', 'permissions.get', 'permissions.request', 'sources.read'].includes(toolName)
      ) {
        if (!this.onrpc) return deny()
        value = await this.onrpc(toolName, args)
      } else {
        return deny()
      }
    } catch (err) {
      return fail(-32603, err?.message || 'Host operation failed')
    }
    if (callGen !== this.guestGeneration || this.phase !== 'ready') return
    this.transport.send({
      id,
      result: isMcpToolCall
        ? { content: [{ type: 'text', text: JSON.stringify(value ?? null) }], structuredContent: value ?? null }
        : (value ?? null),
    })
  }

  close() {
    this.guestGeneration++
    this.phase = 'closed'
    this.resize.disconnect()
    this.appearance.disconnect()
    this.transport.close()
  }
}
