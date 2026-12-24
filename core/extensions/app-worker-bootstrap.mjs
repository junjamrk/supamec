// Isolated per-app out-of-process worker bootstrap.
// Communicates with SupaMec Core strictly via bounded NDJSON JSON-RPC 2.0 on stdin/stdout.
// Launched inside OS Seatbelt / bubblewrap with --no-addons and bounded memory.

import { pathToFileURL } from 'node:url'
import { resolve, isAbsolute } from 'node:path'

const MAX_LINE_BYTES = 128 * 1024
const MAX_PENDING_RPCS = 64

function startWorkerBootstrap() {
let nextRequestId = 1
const pending = new Map()
const topicSubscribers = new Map()
let workerMod = null
let workerSdk = null
let activeAppId = ''
let approvedPermissions = {
  egressDomains: [],
  sourceIdsReadOnly: [],
  accountBindings: [],
  scopedFilesystemPaths: [],
  agent: { enabled: false },
  notifications: false,
}
const latestTopics = new Map()

function sendMessage(msg) {
  const line = JSON.stringify({ jsonrpc: '2.0', ...msg })
  if (Buffer.byteLength(line, 'utf8') > MAX_LINE_BYTES) {
    throw new Error('Outgoing IPC frame exceeds maximum size')
  }
  process.stdout.write(line + '\n')
}

function callCore(method, params, timeoutMs = 30_000) {
  if (pending.size >= MAX_PENDING_RPCS) {
    return Promise.reject(new Error('Too many concurrent host RPC calls'))
  }
  const id = `w_${nextRequestId++}`
  return new Promise((resolvePromise, rejectPromise) => {
    const timer = setTimeout(() => {
      pending.delete(id)
      rejectPromise(new Error(`Core RPC timeout: ${method}`))
    }, timeoutMs)
    timer.unref?.()
    pending.set(id, {
      resolve(val) { clearTimeout(timer); resolvePromise(val) },
      reject(err) { clearTimeout(timer); rejectPromise(err) },
    })
    try {
      sendMessage({ id, method, params })
    } catch (err) {
      clearTimeout(timer)
      pending.delete(id)
      rejectPromise(err)
    }
  })
}

function isDomainApproved(hostname) {
  const host = String(hostname || '').trim().toLowerCase().replace(/\.$/, '')
  for (const raw of approvedPermissions.egressDomains || []) {
    const pattern = String(raw || '').trim().toLowerCase().replace(/\.$/, '')
    if (!pattern) continue
    if (pattern === host) return true
    if (pattern.startsWith('*.')) {
      const suffix = pattern.slice(2)
      if (host === suffix || (host.endsWith('.' + suffix) && host.length > suffix.length + 1)) return true
    }
  }
  return false
}

function createWorkerSdk(initParams) {
  activeAppId = String(initParams.appId || '')
  approvedPermissions = initParams.permissions || approvedPermissions
  return Object.freeze({
    appId: activeAppId,
    version: String(initParams.version || '0.0.0'),
    get permissions() { return structuredClone(approvedPermissions) },
    data: Object.freeze({
      publish(topic, payload, opts) {
        const cleanTopic = String(topic || 'default')
        latestTopics.set(cleanTopic, payload)
        sendMessage({
          method: 'data.push',
          params: {
            topic: cleanTopic,
            payload,
            ...(opts?.emitToCoreInbox ? { emitToCoreInbox: opts.emitToCoreInbox } : {}),
          },
        })
      },
      subscribe(topic, cb) {
        const cleanTopic = String(topic || '*')
        let set = topicSubscribers.get(cleanTopic)
        const isFirst = !set || set.size === 0
        if (!set) { set = new Set(); topicSubscribers.set(cleanTopic, set) }
        set.add(cb)
        if (isFirst) void callCore('data.subscribe', { topic: cleanTopic }).catch((err) => { process.stderr.write(`[worker-sdk] subscribe(${cleanTopic}) failed: ${err?.message || err}\n`) })
        return () => {
          set.delete(cb)
          if (set.size === 0) {
            topicSubscribers.delete(cleanTopic)
            void callCore('data.unsubscribe', { topic: cleanTopic }).catch((err) => { process.stderr.write(`[worker-sdk] unsubscribe(${cleanTopic}) failed: ${err?.message || err}\n`) })
          }
        }
      },
      latest(topic) {
        return topic ? latestTopics.get(topic) : Object.fromEntries(latestTopics.entries())
      },
    }),
    emitChange(change) {
      sendMessage({
        method: 'data.push',
        params: {
          topic: change.topic || change.channel || 'events',
          payload: change.stateDelta ?? { summary: change.summary, eventName: change.eventName },
          emitToCoreInbox: {
            eventName: String(change.eventName || 'state_change'),
            summary: String(change.summary || ''),
            ...(change.status ? { status: change.status } : {}),
            ...(change.ref ? { ref: change.ref } : {}),
            ...(change.stateDelta ? { stateDelta: change.stateDelta } : {}),
          },
        },
      })
    },
    storage: Object.freeze({
      get(key) { return callCore('storage.op', { op: 'get', key }) },
      set(key, value) { return callCore('storage.op', { op: 'set', key, value }) },
      delete(key) { return callCore('storage.op', { op: 'delete', key }) },
      list(prefix) { return callCore('storage.op', { op: 'list', ...(prefix ? { prefix } : {}) }) },
    }),
    sources: Object.freeze({
      read(sourceId, opts) { return callCore('sources.read', { sourceId, ...(opts || {}) }) },
    }),
    actions: Object.freeze({
      invoke(actionId, args = {}, opts = {}) {
        return callCore('actions.invoke', {
          actionId,
          caller: 'worker',
          args,
          ...(opts.structuredAmount ? { structuredAmount: opts.structuredAmount } : {}),
        })
      },
    }),
    agent: Object.freeze({
      ask(prompt) { return callCore('agent.invoke', { mode: 'ask', prompt }) },
      decide(rubric) { return callCore('agent.invoke', { mode: 'decide', rubric }) },
    }),
    permissions: Object.freeze({
      current() { return structuredClone(approvedPermissions) },
      request(requested, reason) { return callCore('permissions.request', { requested, reason }) },
    }),
    notify(title, body) { return callCore('notifications.send', { title, body }) },
    fetch(url, init) { return appFetch(url, init) },
  })
}

/**
 * Reads go through the proxy, which accepts only GET and HEAD to the approved domains.
 * Anything else is sent by Core, once per approved action, with the grant that action was given.
 * These checks only give a clear error early; the proxy and Core enforce the rule.
 */
async function appFetch(url, init, writeGrant) {
  const request = new Request(url, init)
  const parsed = new URL(request.url)
  if (!['https:', 'http:'].includes(parsed.protocol) || !isDomainApproved(parsed.hostname)) {
    throw new Error(`Egress denied for host '${parsed.hostname}' (not declared in approved permissions.egressDomains)`)
  }
  if (request.method === 'GET' || request.method === 'HEAD') return globalThis.fetch(request)
  if (!writeGrant) {
    throw new Error(`${request.method} is only possible inside onAction, once, with the sdk passed to it, for an approved action that writes outside the app`)
  }
  const body = Buffer.from(await request.arrayBuffer())
  const answer = await callCore('net.write', {
    grant: writeGrant, url: request.url, method: request.method,
    headers: Object.fromEntries(request.headers), bodyBase64: body.toString('base64'),
  }, 40_000)
  const empty = [204, 205, 304].includes(answer.status)
  const headers = new Headers(answer.headers)
  headers.delete('content-encoding')
  headers.delete('content-length')
  headers.delete('transfer-encoding')
  return new Response(empty ? null : Buffer.from(answer.bodyBase64, 'base64'), { status: answer.status, headers })
}

function sdkForAction(writeGrant) {
  return writeGrant ? Object.freeze({ ...workerSdk, fetch: (url, init) => appFetch(url, init, writeGrant) }) : workerSdk
}

async function handleRequest(msg) {
  const { id, method, params = {} } = msg
  const respond = (result) => { if (id !== undefined) sendMessage({ id, result }) }
  const fail = (code, message) => { if (id !== undefined) sendMessage({ id, error: { code, message: String(message) } }) }

  try {
    if (method === 'lifecycle/init') {
      workerSdk = createWorkerSdk(params)
      const entryAbs = String(params.entryPath || '')
      if (!entryAbs || !isAbsolute(entryAbs)) return fail(-32602, 'Absolute worker entryPath required')
      const mod = await import(pathToFileURL(resolve(entryAbs)).href)
      workerMod = mod.default && typeof mod.default === 'object' ? mod.default : mod
      if (typeof workerMod.start === 'function') await workerMod.start(workerSdk)
      return respond({ ok: true, appId: activeAppId, pid: process.pid })
    }

    if (method === 'lifecycle/permissions_updated') {
      if (params.permissions) approvedPermissions = params.permissions
      if (typeof workerMod?.onPermissionsUpdated === 'function') await workerMod.onPermissionsUpdated(approvedPermissions, workerSdk)
      return respond({ ok: true })
    }

    if (method === 'lifecycle/ping') {
      return respond({ ok: true, pid: process.pid, uptimeMs: Math.round(process.uptime() * 1000) })
    }

    if (method === 'lifecycle/shutdown') {
      try {
        if (typeof workerMod?.stop === 'function') await workerMod.stop(workerSdk)
      } finally {
        respond({ ok: true })
        setImmediate(() => process.exit(0))
      }
      return
    }

    if (method === 'data.frame') {
      const topic = String(params.topic || 'default')
      latestTopics.set(topic, params.payload)
      const exact = topicSubscribers.get(topic)
      const wild = topicSubscribers.get('*')
      if (exact) for (const cb of [...exact]) try { cb(params) } catch (err) { process.stderr.write(`[worker-sdk] subscriber(${topic}) threw: ${err?.message || err}\n`) }
      if (wild) for (const cb of [...wild]) try { cb(params) } catch (err) { process.stderr.write(`[worker-sdk] subscriber(*) threw: ${err?.message || err}\n`) }
      return
    }

    if (!workerMod || !workerSdk) return fail(-32002, 'Worker not initialized')

    if (method === 'worker/action') {
      const handler = workerMod.onAction || workerMod.actions?.[params.actionId]
      if (typeof handler !== 'function') return respond({ handled: false, actionId: params.actionId })
      const data = await handler(params.actionId, params.args ?? {}, sdkForAction(params.writeGrant), params.meta ?? {})
      return respond({ handled: true, data })
    }

    if (method === 'worker/poll') {
      if (typeof workerMod.onPoll !== 'function') return respond({ items: [] })
      const result = await workerMod.onPoll(params.sourceId, workerSdk)
      return respond(result ?? { items: [] })
    }

    if (method === 'worker/event') {
      if (typeof workerMod.onEvent === 'function') {
        const result = await workerMod.onEvent(params.event, workerSdk)
        return respond({ handled: true, result })
      }
      return respond({ handled: false })
    }

    if (method === 'worker/data-latest') {
      const topic = params.topic || params.channel
      return respond({ data: topic ? (latestTopics.get(topic) ?? null) : Object.fromEntries(latestTopics.entries()) })
    }

    return fail(-32601, `Unknown worker method: ${method}`)
  } catch (err) {
    return fail(-32000, err instanceof Error ? err.message : String(err))
  }
}

let buffer = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => {
  buffer += chunk
  if (Buffer.byteLength(buffer, 'utf8') > MAX_LINE_BYTES * 4) {
    process.stderr.write('Incoming IPC buffer limit exceeded\n')
    process.exit(1)
  }
  let idx
  while ((idx = buffer.indexOf('\n')) !== -1) {
    const line = buffer.slice(0, idx).trim()
    buffer = buffer.slice(idx + 1)
    if (!line || Buffer.byteLength(line, 'utf8') > MAX_LINE_BYTES) continue
    let msg
    try { msg = JSON.parse(line) } catch { continue }
    if (!msg || msg.jsonrpc !== '2.0') continue
    if (typeof msg.method === 'string') {
      void handleRequest(msg)
    } else if (msg.id !== undefined && pending.has(msg.id)) {
      const waiter = pending.get(msg.id)
      pending.delete(msg.id)
      if (msg.error) waiter.reject(new Error(msg.error.message || 'Core RPC error'))
      else waiter.resolve(msg.result)
    }
  }
})

process.stdin.on('end', () => { process.exit(0) })
process.on('uncaughtException', (err) => { process.stderr.write(`[app-worker uncaughtException] ${err?.stack || err}\n`); process.exit(1) })
process.on('unhandledRejection', (err) => { process.stderr.write(`[app-worker unhandledRejection] ${err instanceof Error ? err.stack : String(err)}\n`); process.exit(1) })
}

startWorkerBootstrap()
