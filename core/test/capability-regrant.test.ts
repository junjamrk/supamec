import assert from 'node:assert/strict'
import { describe, it, type TestContext } from 'node:test'
import { Capabilities } from '../capabilities.ts'
import { contractDigest, evidenceContract, grantDigest, type BusinessGrant } from '../capability-evidence.ts'
import { VirtualClock } from '../clock.ts'
import type { Capability } from '../ports.ts'
import { Store } from '../storage/store.ts'

const at = '2030-01-02T00:00:00.000Z', entityKey = 'ref:work/team/approval/1'
const contract = evidenceContract.parse({
  version: 'v1', title: { zh: '审批', en: 'Approval' }, entityType: 'approval',
  fields: [{ key: 'state', label: { zh: '状态', en: 'State' }, kind: 'text' }],
})
const subject = { owner: 'me', project: 'P', entityKey, entityType: 'approval' }
const observation = (status: 'ok' | 'error') => ({
  status, entityKey, entityType: 'approval', observedAt: at, source: { capability: 'approval', command: 'get', args: [] },
  freshness: { maxAgeSec: 60, swrSec: 30, sieSec: 0 }, evidenceVersion: 'v1',
  fields: { state: 'open' }, ...(status === 'error' && { error: { kind: 'unavailable', message: 'x' } }),
})

/** 真的来源核对，只有登录代次和来源的回答由测试决定。 */
function lab(t: TestContext, status: 'ok' | 'error' = 'ok') {
  const store = new Store(':memory:')
  t.after(() => { store.close() })
  let grant: BusinessGrant = { principal: 'me', generation: 'signed-in-1' }
  const approval = {
    descriptor: { name: 'approval', entityTypes: ['approval'], queries: [], evidence: [contract] },
    async authorizeEvidence() { return grant },
    async getAuthorized() { return { observation: observation(status), grant } },
  } as unknown as Capability
  const caps = new Capabilities([], new VirtualClock(Date.parse(at)), store, () => {}, [approval])
  const receipt = { contract: contractDigest('approval', contract), grant: grantDigest(grant) }
  const check = async () => {
    let replaced = false
    const confirmed = await caps.confirmEvidence('approval', subject, receipt as never, () => true, () => { replaced = true })
    return { confirmed, replaced }
  }
  return { check, signIn(generation: string) { grant = { principal: 'me', generation } } }
}

describe('重新登录后的旧凭据', () => {
  it('来源正常作答而授权已经换过时，说得出旧凭据作废了', async t => {
    const fx = lab(t)
    assert.deepEqual(await fx.check(), { confirmed: true, replaced: false })
    fx.signIn('signed-in-2')
    assert.deepEqual(await fx.check(), { confirmed: false, replaced: true })
  })

  it('来源自己出错时不能说旧凭据作废', async t => {
    const fx = lab(t, 'error')
    fx.signIn('signed-in-2')
    assert.deepEqual(await fx.check(), { confirmed: false, replaced: false })
    const signedOut = lab(t)
    signedOut.signIn('')
    assert.deepEqual(await signedOut.check(), { confirmed: false, replaced: false }, '没有登录不算换过授权')
  })
})
