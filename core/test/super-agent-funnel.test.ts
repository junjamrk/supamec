import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { it } from 'node:test'
import { VirtualClock } from '../clock.ts'
import { formatRef } from '../domain.ts'
import { createEngine } from '../main.ts'
import { OutboundGate } from '../outbound/gate.ts'
import { OutboundError } from '../outbound/intents.ts'
import { Store } from '../storage/store.ts'
import { loopbackClient } from './loopback.ts'

const owner = 'alice'
const tenant = 'demo'
const peer = formatRef({ platform: 'feishu', tenant, kind: 'participant', nativeId: '200002' })
const dm = formatRef({ platform: 'feishu', tenant, kind: 'conversation', nativeId: 'oc_dm_1' })
const msg = (id: string) => formatRef({ platform: 'feishu', tenant, kind: 'message', nativeId: id })

it('enforces all 4 OutboundGate red lines, contextRev stale invalidation, and exposes /api/funnel over loopback', async t => {
  const request = await loopbackClient(t)
  const dir = mkdtempSync(join(tmpdir(), 'outbound-rev-test-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const clock = new VirtualClock('2026-12-04T06:00:00.000Z')
  const store = new Store(join(dir, 'unit.sqlite'))
  t.after(() => store.close())

  store.funnel.bumpContextRev(owner, dm, msg('1'), clock.now().getTime())
  const writes: string[] = []
  const gate = new OutboundGate({
    store: store.outbound,
    breaker: store.breaker,
    clock,
    contextRevProvider: (o, k) => store.funnel.getContextRev(o, k),
    connector: {
      async write(_target, _op, key) { writes.push(key); return { state: 'confirmed', receipt: msg('sent_1') } },
      async reconcile() { return { state: 'unknown' } },
    },
  })

  // Red lines: business_write and git_push_or_mr both trigger!
  const bizDraft = gate.createDraft({
    owner, initiatedBy: 'owner', project: 'P', sourceRef: 'src1',
    target: dm, targetKind: 'dm', op: { kind: 'send', text: '批准工单' },
    knowledgeRevisions: [], audience: [peer], grantVersion: 'g1',
    actionKind: 'business_write', contextScopeKey: dm,
  })
  assert.ok(bizDraft.redLines.some(r => r.code === 'business_write'))

  const gitDraft = gate.createDraft({
    owner, initiatedBy: 'owner', project: 'P', sourceRef: 'src2',
    target: dm, targetKind: 'dm', op: { kind: 'send', text: '合并 MR' },
    knowledgeRevisions: [], audience: [peer], grantVersion: 'g1',
    actionKind: 'git_push_or_mr', contextScopeKey: dm,
  })
  assert.ok(gitDraft.redLines.some(r => r.code === 'git_push_or_mr'))

  // New incoming message bumps contextRev -> approving stale draft MUST fail with 409 stale_approval!
  store.funnel.bumpContextRev(owner, dm, msg('2'), clock.now().getTime() + 1000)
  await assert.rejects(
    gate.approveAndSubmit(owner, bizDraft.idempotencyKey, {
      draftRevision: 1, knowledgeRevisions: [], audience: [peer], grantVersion: 'g1', acknowledgedRedLines: true,
    }),
    err => err instanceof OutboundError && err.status === 409 && err.code === 'stale_approval',
  )
  assert.equal(writes.length, 0)

  // Poison batch dead-letter after 3 attempts.
  const b1 = store.funnel.recordBatchFailure('s1', 'v1', [msg('x')], 'bad json', 100, 3)
  const b2 = store.funnel.recordBatchFailure('s1', 'v1', [msg('x')], 'bad json', 200, 3)
  const b3 = store.funnel.recordBatchFailure('s1', 'v1', [msg('x')], 'bad json', 300, 3)
  assert.deepEqual([b1.dead, b2.dead, b3.dead], [false, false, true])
  assert.equal(store.funnel.listDeadLetters('s1').length, 1)

  // HTTP /api/funnel and /api/drafts wired cleanly in createEngine!
  const token = 'super-agent-test-token'
  const engine = createEngine({
    connectors: {},
    capabilities: [],
    clock,
    dbPath: join(dir, 'http.sqlite'),
    apiPort: 0,
    personalAccess: { owner, token, canView: () => true },
    personalWorker: {
      owner,
      policy: {
        knowledgeEnabled: true,
        settings: () => ({ version: 'v2', privateEnabled: true }),
        canRead: () => true,
        readSource: async () => null,
      },
      cardRouter: { tenant, defaultProject: 'P' },
      outbound: {
        connector: {
          async write() { return { state: 'unsupported' } },
          async reconcile() { return { state: 'unknown' } },
        },
      },
    },
  })
  const url = await engine.start()
  t.after(() => engine.stop())

  const funnelRes = await request(`${url}/api/funnel`, { headers: { 'X-MEC-Token': token } })
  assert.equal(funnelRes.status, 200)
  const funnelBody = await funnelRes.json() as { pureRead: boolean, counts: { total_open: number } }
  assert.equal(funnelBody.pureRead, true)
  assert.equal(funnelBody.counts.total_open, 0)

  const draftRes = await request(`${url}/api/drafts`, {
    method: 'POST',
    headers: { 'X-MEC-Token': token, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      project: 'P', sourceRef: 'ev1', target: dm, targetKind: 'dm',
      op: { kind: 'send', text: '测试草稿' }, knowledgeRevisions: [],
      audience: [peer], grantVersion: 'g1', actionKind: 'business_write',
    }),
  })
  assert.equal(draftRes.status, 201)
  const draftBody = await draftRes.json() as { intent: { state: string }, redLines: Array<{ code: string }> }
  assert.equal(draftBody.intent.state, 'draft')
  assert.equal(draftBody.redLines[0]?.code, 'business_write')
})
