import assert from 'node:assert/strict'
import { it } from 'node:test'
import { SystemClock } from '../clock.ts'
import { isTargetStable, type Snapshot } from '../computer/protocol.ts'
import type { ComputerProvider } from '../computer/provider.ts'
import { ComputerService } from '../computer/service.ts'
import { OutboundGate } from '../outbound/gate.ts'
import { UnifiedPolicyGate } from '../policy/gate.ts'
import { Store } from '../storage/store.ts'
import { bootAcpDaemon, OWNER as ACP_OWNER } from './acp-daemon-fixture.ts'

const OWNER = 'owner'
const NOTES = 'com.apple.Notes'
const button = { index: 0, role: 'AXButton', label: 'Send', frame: { x: 10, y: 20, width: 80, height: 24 } }

/** Stands in for the helper that touches the Mac's windows. */
function mac() {
  const done: string[] = []
  const provider: ComputerProvider = {
    async execute(appId, action) {
      done.push(action.kind)
      return { appId, windowId: '42', title: 'Notes', elements: [button],
        ...(action.kind === 'observe' ? {} : { verification: { state: 'verified', property: 'clicked' } }) }
    },
    async close() {},
  }
  return { done, provider }
}

it('only the apps the owner allowed can be seen, and a click waits for the owner', async t => {
  const { done, provider } = mac()
  const { api, daemon } = await bootAcpDaemon(t, { computerFactory: () => provider, config: { observeOnly: false } as never })
  await api('PUT', '/api/computer', { provider: 'mac' })
  await api('PUT', '/api/computer', { appId: NOTES, allowed: true })
  const tool = daemon.toolRegistry()!.get('computer_use')!
  const ask = async (appId: string, action: object, observationId?: string) => await tool.execute({ appId, action, ...(observationId && { observationId }) },
    { owner: ACP_OWNER, runId: 'r', sessionId: 's', maxSensitivity: 'normal', taintTags: [] } as never) as { observationId: string; state: string }
  await assert.rejects(ask('com.apple.TextEdit', { kind: 'observe' }))
  assert.deepEqual(done, [])
  const { observationId } = await ask(NOTES, { kind: 'observe' })
  assert.equal((await ask(NOTES, { kind: 'click', index: 0 }, observationId)).state, 'pending')
  assert.deepEqual(done, ['observe'], 'nothing is clicked while the owner has not answered')
  const [asked] = (await api('GET', '/api/computer')).body.pending
  await api('POST', '/api/computer/decisions', { id: asked.id, version: asked.version, decision: 'approve', acknowledgedRedLines: true })
  assert.deepEqual(done, ['observe', 'click'])
})

it('an agent that has read something untrusted or private cannot look at the screen', async t => {
  const { done, provider } = mac()
  const store = new Store(':memory:')
  t.after(() => store.close())
  const gate = new OutboundGate({ store: store.outbound, clock: new SystemClock(), breaker: store.breaker,
    connector: { write: async () => ({ state: 'unknown' }), reconcile: async () => ({ state: 'unknown' }) } })
  const service = new ComputerService({ owner: OWNER, db: store.rawDb, now: Date.now, gate, policy: new UnifiedPolicyGate(store.rawDb),
    mac: () => provider, writeEnabled: true, desktopApps: [], changed() {} })
  t.after(() => service.close())
  service.configure({ provider: 'mac' })
  service.configure({ appId: NOTES, allowed: true })
  const look = async (...taintTags: string[]) => service.tool().execute({ appId: NOTES, action: { kind: 'observe' } } as never,
    { owner: OWNER, runId: 'r', sessionId: 's', maxSensitivity: 'normal', taintTags } as never)
  await assert.rejects(look('third_party_untrusted'))
  await assert.rejects(look('l4'))
  assert.deepEqual(done, [])
  await look()
  assert.deepEqual(done, ['observe'])
})

it('a click is not made when the window now shows another conversation or recipient', () => {
  const shown = (id: string, { heading = 'Alice', title = 'Chat', clock = '12:00', x = 10, to = '' } = {}): Snapshot => {
    const elements: Snapshot['view']['elements'] = [
      { ...button, frame: { ...button.frame, x } }, { index: 1, role: 'AXHeading', label: heading },
      { index: 2, role: 'AXStaticText', label: clock }, { index: 3, role: 'AXTextField', label: 'To', value: to },
    ]
    return { snapshotId: id, verification: undefined, view: {
      app: { name: 'Chat', bundleId: NOTES, pid: 1 }, coordinateSpace: 'window', treeText: clock,
      window: { id: 42, title, x: 0, y: 0, width: 800, height: 600, isMinimized: false, isOffscreen: false, platform: { layer: 0 } },
      elements, elementCount: elements.length, focusedElementId: 0, disabledElementIndexes: [], truncation: { truncated: false, maxDepthReached: false },
    } }
  }
  const stillRight = (now: Parameters<typeof shown>[1]) => isTargetStable({ kind: 'click', index: 0 }, shown('before'), shown('now', now))
  assert.equal(stillRight({ clock: '12:01' }), true, 'a clock that moved on does not matter')
  assert.equal(stillRight({ heading: 'Bob' }), false)
  assert.equal(stillRight({ title: 'Bob' }), false)
  assert.equal(stillRight({ to: 'Mallory' }), false)
  assert.equal(stillRight({ x: 300 }), false, 'the button is somewhere else')
})
