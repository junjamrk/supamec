/**
 * What the UI modules call: `apiGet` / `apiPost` with the UI's own paths.
 *   /desk/bootstrap   one composed read of everything the page renders (bootstrap.js)
 *   /desk/...         an owner intent, carried out by Core (actions.js)
 *   /core/<path>      a Core route used as-is: `/core/obligations/x` → `GET /api/obligations/x`
 */
import { loadBootstrap } from './bootstrap.js'
import { runDeskAction } from './actions.js'
import { createCore, detectConnection, watchCoreEvents } from './transport.js'

const corePath = path => `/api${path.slice('/core'.length)}`

export async function createDeskApi({ getData, activeExecution, confirmRedLines }) {
  const connection = await detectConnection()
  const core = createCore(connection)
  const revisions = new Map()
  let openedRun
  let invalidatedRun = false
  let runRequest = 0
  const invalidate = id => revisions.set(id, (revisions.get(id) ?? 0) + 1)

  function changed({ type, data }) {
    if (typeof window !== 'undefined' && typeof CustomEvent === 'function') {
      window.dispatchEvent?.(new CustomEvent('supamec:core-event', { detail: { type, data } }))
    }
    if (type === 'harness.event' && openedRun && data?.runId === openedRun.run.runId) invalidatedRun = true
    const id = type === 'harness.event' ? data?.sessionId :
      type === 'session.updated' || type === 'session.removed' ? data?.session?.id ?? data?.id ?? data?.sessionId : null
    if (id) invalidate(id)
  }

  async function bootstrap() {
    const next = await loadBootstrap(core, connection, openedRun)
    for (const row of [...next.workspace.sessions, ...next.runtime.sessions]) {
      if (revisions.has(row.id)) row.eventRevision = revisions.get(row.id)
    }
    return next
  }

  async function openRun(id) {
    const request = ++runRequest
    const run = await core.get('/api/harness/runs/' + encodeURIComponent(id))
    if (run.run.runId !== id) throw Error('Unexpected run')
    if (request === runRequest) {
      openedRun = run
      invalidatedRun = false
    }
    return run
  }

  function watch(onChange, onState) {
    function connectionState(live) {
      if (live) {
        // A missed event can change a transcript or a draft without changing its catalog timestamp.
        const current = getData()
        for (const row of current?.workspace?.sessions ?? []) invalidate(row.id)
        for (const row of current?.runtime?.sessions ?? []) invalidate(row.id)
        if (openedRun) invalidatedRun = true
      }
      onState?.(live)
    }
    return watchCoreEvents(core, () => {
      if (invalidatedRun && openedRun?.sessions.some(s => s.sessionId === activeExecution?.())) {
        void openRun(openedRun.run.runId).then(onChange, onChange)
      } else onChange()
    }, { onState: connectionState, onEvent: changed })
  }

  return {
    connection,
    core,
    apiGet(path) {
      if (path === '/desk/bootstrap') return bootstrap()
      if (path.startsWith('/desk/runs/')) return openRun(decodeURIComponent(path.slice('/desk/runs/'.length)))
      if (path.startsWith('/core/')) return core.get(corePath(path))
      return Promise.reject(new Error(`Unknown read: ${path}`))
    },
    apiWrite(method, path, body) {
      if (!path.startsWith('/core/')) throw Error('Expected a Core path')
      const url = corePath(path)
      switch (method.toUpperCase()) {
        case 'PUT': return core.put(url, body)
        case 'PATCH': return core.patch(url, body)
        case 'DELETE': return core.del(url)
        default: throw Error('Unsupported write method')
      }
    },
    apiPost(path, body = {}) {
      if (path.startsWith('/core/')) return core.post(corePath(path), body)
      return runDeskAction(core, getData(), path, body, { confirmRedLines })
    },
    watch,
  }
}
