/*
 * Adapted from modelcontextprotocol/ext-apps 2.2.0, src/app-bridge.ts and
 * src/message-transport.ts, by Olivier Chafik and the MCP contributors.
 * Copyright (c) 2024-2025 Model Context Protocol a Series of LF Projects, LLC.
 * MIT and Apache-2.0 contributions. See the accompanying upstream LICENSE.
 * SupaMec changes: dependency-free browser transport, opaque sandbox only,
 * bounded JSON, strict initialization order, two session-scoped tools.
 */
const LATEST_PROTOCOL_VERSION = '2026-01-26'
const encoder = new TextEncoder()
const record = value => value !== null && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype
const string = (value, max) => typeof value === 'string' && value.length > 0 && value.length <= max
const fits = (value, bytes) => string(value, bytes) && encoder.encode(value).length <= bytes

// postMessage accepts graphs and binary objects. Bound the traversal before serializing.
export function boundedJson(value, bytes = 16_384) {
  const seen = new Set()
  let remaining = bytes
  function visit(v, depth) {
    if (--remaining < 0 || depth > 16) return false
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

export function projectSurface(raw, expected) {
  if (raw.resource !== expected || !/^ui:\/\/[^\s]+$/.test(expected) || !string(expected, 1024) ||
      !fits(raw.html, 512 * 1024) || !string(raw.digest, 128) ||
      !Array.isArray(raw.actions) || raw.actions.length > 64) throw Error('Invalid surface')
  const ids = new Set()
  const actions = []
  for (const { id, audience, defaultLevel, kind, delivery } of raw.actions) {
    if (![id, audience, defaultLevel, kind].every(field => string(field, 128)) || ids.has(id)) throw Error('Invalid action')
    ids.add(id)
    if (delivery === 'simulation') actions.push({ id, audience, defaultLevel, kind, delivery })
  }
  if (!boundedJson(actions)) throw Error('Invalid actions')
  return { resource: expected, html: raw.html, digest: raw.digest, actions }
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
      if (!record(message) || message.jsonrpc !== '2.0' || !string(message.method, 96) || !boundedJson(message, 32_768)) return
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
    // Opaque recipients have no serializable target origin.
    if (this.connected()) this.eventSource.postMessage({ jsonrpc: '2.0', ...message }, '*')
  }

  close() {
    window.removeEventListener('message', this.messageListener)
    this.eventSource = null
  }
}

export class AppBridge {
  constructor({ frame, active, surface, sessionId, onaction, onready }) {
    this.transport = new PostMessageTransport(frame, active)
    this.transport.onmessage = message => this.receive(message)
    this.surface = surface
    this.input = { sessionId, resource: surface.resource, actions: surface.actions }
    this.onaction = onaction
    this.onready = onready
    this.phase = 'proxy'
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
      displayMode: 'inline', locale: document.documentElement.lang === 'en' ? 'en' : 'zh-CN',
      theme: document.documentElement.dataset.colorScheme === 'dark' ? 'dark' : 'light',
      containerDimensions: { width: Math.floor(width), height: Math.floor(height) },
    }
  }

  onAppsInitialize() {
    return {
      protocolVersion: LATEST_PROTOCOL_VERSION,
      hostInfo: { name: 'SupaMec', version: '1' },
      hostCapabilities: { serverTools: {} },
      hostContext: this.hostContext(),
    }
  }

  // WKWebView is already a dedicated, non-persistent host. Its child is still opaque.
  loadEmbedded() {
    const frame = this.transport.frame
    if (this.phase !== 'proxy' || frame.getAttribute('sandbox') !== 'allow-scripts' || frame.hasAttribute('src')) {
      throw Error('Invalid embedded surface')
    }
    this.phase = 'initialize'
    frame.srcdoc = this.surface.html
  }

  sendToolInput(params) {
    this.transport.send({ method: 'ui/notifications/tool-input', params })
  }

  async receive({ id, method, params = {} }) {
    if (id === undefined) {
      if (method === 'ui/notifications/sandbox-proxy-ready' && this.phase === 'proxy') {
        this.phase = 'initialize'
        this.transport.send({ method: 'ui/notifications/sandbox-resource-ready', params: { html: this.surface.html } })
      } else if (method === 'ui/notifications/initialized' && this.phase === 'initialized') {
        this.phase = 'ready'
        this.sendToolInput({ arguments: this.input })
        this.onready()
      }
      return
    }
    const fail = (code, message) => this.transport.send({ id, error: { code, message } })
    const invalid = () => fail(-32602, 'Invalid parameters')
    const deny = () => fail(-32601, 'Method not available')
    if (method === 'ui/initialize' && this.phase === 'initialize') {
      if (!string(params.protocolVersion, 64) || !record(params.appCapabilities) ||
          !string(params.appInfo?.name, 128) || !string(params.appInfo.version, 64)) return invalid()
      this.phase = 'initialized'
      return this.transport.send({ id, result: this.onAppsInitialize() })
    }
    if (method !== 'tools/call' || this.phase !== 'ready') return deny()
    const args = params.arguments ?? {}
    if (!record(args)) return invalid()
    let value
    if (params.name === 'session.read') {
      if (Object.keys(args).length) return invalid()
      value = this.input
    } else if (params.name === 'session.action') {
      const { action, input } = args
      if (Object.keys(args).length !== 2 || !this.surface.actions.some(a => a.id === action) ||
          !record(input) || !boundedJson(input)) return invalid()
      if (this.requests.has(id) || this.busy) return fail(-32000, 'Request unavailable')
      if (this.requests.size === 128) this.requests.delete(this.requests.values().next().value)
      this.requests.add(id)
      this.busy = true
      try {
        const result = await this.onaction({ action, input, requestId: requestIdentity(), digest: this.surface.digest })
        value = { id: result.id, status: result.status }
      } catch {
        return fail(-32603, 'Action unavailable')
      } finally {
        this.busy = false
      }
    } else return deny()
    this.transport.send({ id, result: { content: [{ type: 'text', text: JSON.stringify(value) }], structuredContent: value } })
  }

  close() {
    this.phase = 'closed'
    this.resize.disconnect()
    this.appearance.disconnect()
    this.transport.close()
  }
}
