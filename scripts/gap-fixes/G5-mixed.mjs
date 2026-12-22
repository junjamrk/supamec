import assert from 'node:assert/strict'
import { Store } from '../../core/storage/store.ts'
import { LcmContextManager } from '../../core/harness/lcm.ts'

function main() {
  const db = new Store(':memory:')
  const store = db.harness
  try {
    const sessionId = 'mixed'
    const sizes = [201, 8, 200, 202, 100, 400, 800, 1, 5]
    const lcm = new LcmContextManager({ store, sessionId, keepRecentMessages: 2 })
    store.appendTranscriptMessage(sessionId, { role: 'user', content: '只读' }, 1)
    const changes = []
    let last = []
    for (const [idx, size] of sizes.entries()) {
      const callId = 'call' + (idx + 1)
      store.appendTranscriptMessage(sessionId, {
        role: 'assistant', content: '', toolCalls: [{ name: 'read', callId, argumentsJson: '{}' }],
      }, 2 + idx * 2)
      store.appendTranscriptMessage(sessionId, {
        role: 'tool', toolName: 'read', toolCallId: callId, content: 'x'.repeat(size),
      }, 3 + idx * 2)
      const current = lcm.assembleMessages('', store.loadTranscript(sessionId)).messages
      const changed = last.filter((m, i) => JSON.stringify(m) !== JSON.stringify(current[i]))
      if (changed.length) changes.push([idx + 1, changed.map(m => m.callId)])
      assert.equal(current.at(-1).output.length, size)
      assert(current.every(m => m.role !== 'tool' || sizes[Number(m.callId.slice(4)) - 1] > 200 || m.output === 'x'.repeat(m.output.length)))
      last = current
    }
    console.log('混合长短输出，压缩时机与每批工具', changes)
    assert.deepEqual(changes, [[5,['call1','call4']], [8,['call6','call7']]])
  } finally { db.close() }
}
main()
