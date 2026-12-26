import assert from 'node:assert/strict'
import { it } from 'node:test'
import { createSensitivityPolicy } from '../main.ts'

it('a model run by someone else reads only what is known to be ordinary, and nobody reads what is not theirs', () => {
  const policy = (firstParty: boolean) => createSensitivityPolicy({
    owner: 'me', gateway: { firstParty },
    knowledge: { allowedRoots: [], defaultSensitivity: 'unknown', streamSensitivity: { 'ref:a/t/conversation/open': 'normal', 'ref:a/t/conversation/secret': 'l4' } },
  })
  const reads = (firstParty: boolean, room: string, readers = ['me']) => policy(firstParty).canReadClaim({
    id: 'c', revision: 1, supersedes: null, owner: 'me', project: 'P', subject: 's', readers, validFrom: 0, validTo: null, recordedAt: 0,
    status: 'accepted', authority: 'owner', value: 'v', source: { kind: 'message', ref: `ref:a/t/conversation/${room}`, version: '1', anchor: 'a' },
  })
  assert.deepEqual(['open', 'secret', 'never-classified'].map(room => reads(false, room)), [true, false, false])
  assert.deepEqual(['open', 'secret', 'never-classified'].map(room => reads(true, room)), [true, true, true])
  assert.equal(reads(true, 'open', ['someone-else']), false)
})
