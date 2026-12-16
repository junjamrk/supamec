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

export async function createDeskApi({ getData, confirmRedLines }) {
  const connection = await detectConnection()
  const core = createCore(connection)
  return {
    connection,
    core,
    apiGet(path) {
      if (path === '/desk/bootstrap') return loadBootstrap(core, connection)
      if (path.startsWith('/core/')) return core.get(corePath(path))
      return Promise.reject(new Error(`Unknown read: ${path}`))
    },
    apiPost(path, body = {}) {
      if (path.startsWith('/core/')) return core.post(corePath(path), body)
      return runDeskAction(core, getData(), path, body, { confirmRedLines })
    },
    watch: (onChange, onState) => watchCoreEvents(core, onChange, { onState }),
  }
}

/** Red-line hits from Core's outbound gate, shown for an explicit second confirmation. */
export function confirmRedLinesWithDialog(hits, en) {
  const lines = hits.map(h => `• ${h.code}: ${h.reason}`).join('\n')
  return Promise.resolve(window.confirm(en
    ? `This reply trips outbound red lines:\n\n${lines}\n\nSend anyway?`
    : `这条回复触发了外发红线：\n\n${lines}\n\n仍要发送吗？`))
}
