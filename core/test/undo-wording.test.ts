import assert from 'node:assert/strict'
import { it } from 'node:test'

/** The undo card of the web client, with only the parts of a page it touches. */
function page() {
  const node = (textContent = '') => ({ textContent, style: {}, disabled: false, getBoundingClientRect: () => ({ x: 0, y: 0, width: 120, height: 40 }), contains: () => true })
  const parts = { '.mono': node(), '.mec-draft-box': node('这句话会自动发出'), '.sx-undo-bar > span': node(), strong: node('还能撤回') } as Record<string, ReturnType<typeof node>>
  const cancel = node()
  const card = { isConnected: true, querySelector: (selector: string) => parts[selector] ?? cancel }
  Object.defineProperty(globalThis, 'navigator', { value: { language: 'zh-CN', languages: ['zh-CN'] }, configurable: true })
  Object.assign(globalThis, {
    document: { hidden: true, hasFocus: () => true, documentElement: { dataset: {}, classList: { add() {}, remove() {} } },
      querySelector: () => null, addEventListener() {}, elementFromPoint: () => ({}) },
    window: { addEventListener() {} }, localStorage: { getItem: () => null, setItem() {} },
  })
  return { card, cancel, heading: parts.strong!, remaining: parts['.mono']! }
}

for (const [phase, open] of [['elapsed', true], ['closed', false]] as const) {
  it(open ? 'a reply that has counted down but not left can still be undone' : 'only a reply that has left says the time to undo is over', async t => {
    const { card, cancel, heading, remaining } = page()
    t.after(() => { card.isConnected = false })
    const web = new URL('../../clients/supamec-web/public/', import.meta.url).href
    const { bindVisibleCard } = await import(web + 'session-delivery.js') as { bindVisibleCard(ctx: unknown, root: unknown, session: unknown): void }
    const { t: words } = await import(web + 'i18n.js') as { t(key: string): string }
    const session = {
      id: 's1', owner: 'me', canDeliver: true, muted: false, sessionLevel: 2, replyRevision: 'r1', streams: ['st'], messages: [{ id: 'm1', mine: false }],
      delivery: { id: 'd1', version: 1, state: 'draft', channel: 'needs', level: 'auto_undo', redLines: [], messageId: 'm1' },
      undo: { phase, remainingMs: 0, visibleMs: 60_000 },
    }
    bindVisibleCard({
      ui: { route: 'view:s1', privacy: false, data: { connection: { mode: 'local' } } }, state: { room: { id: 's1', owner: 'me', session } },
      apiGet: assert.fail, apiPost: assert.fail, reloadSession() {},
    }, { querySelector: () => card }, session)
    assert.equal(remaining.textContent, '0:00')
    assert.deepEqual([cancel.disabled, heading.textContent === words('conv_undo_expired')], [!open, !open])
  })
}
