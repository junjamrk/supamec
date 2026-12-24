import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Store } from '../storage/store.ts'
import { chiefMessages } from '../sessions/chief-messages.ts'
test('a chief message about an app build carries the preview, and a malformed preview never hides the answer', () => {
  const store = new Store(':memory:')
  const appPreview = { appId: 'a', buildId: 'b', name: 'N', description: 'D', tabs: [{ id: 'm', title: 'M', entryPath: 'ui/x' }], snapshotSha256: 's', previewUrl: '/p', approval: null }
  const put = (requestId: string, body: object) => store.harness.upsertDurableRequest({ owner: 'o', scope: 'chief_ask', requestId, status: 'completed', mainQuestion: '', nowMs: 1, responseJson: JSON.stringify(body) })
  put('1', { answer: 'one', appPreview }); put('2', { answer: 'two', appPreview: { bad: 1 } })
  const rows = chiefMessages(store.rawDb, { owner: 'o', id: 'r', title: 'c' } as never)
  assert.equal(rows.length, 2)
  assert.deepEqual(rows[0]!.appPreview, { appId: 'a', buildId: 'b', name: 'N', description: 'D', tabs: [{ id: 'm', title: 'M' }], snapshotSha256: 's', previewUrl: '/p' })
  assert.equal(rows[1]!.appPreview, undefined)
})
