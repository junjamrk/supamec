import assert from 'node:assert/strict'
import { appendFileSync } from 'node:fs'
import { join } from 'node:path'

export const fixtureApp = 'org.example.Notes'

export function fixtureProvider(stateDir) {
  let closed = false
  return {
    async execute(appId, action) {
      assert(!closed)
      assert.equal(appId, fixtureApp)
      if (action.kind !== 'observe') {
        assert.deepEqual(action, { kind: 'click', index: 1 })
        appendFileSync(join(stateDir, 'demo-computer.jsonl'), JSON.stringify({appId, action}) + '\n')
      }
      return { appId, ...(action.kind !== 'observe' && { verification: {state:'verified',property:'fixture-receipt'} }), windowId: 'w1', title: 'Example notes', elements: [{ index: 1, role: 'AXButton', label: 'Save draft' }] }
    },
    async close() { closed = true },
  }
}
