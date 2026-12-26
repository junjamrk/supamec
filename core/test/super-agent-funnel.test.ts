import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { it } from 'node:test'
import { VirtualClock } from '../clock.ts'
import { formatRef } from '../domain.ts'
import { OutboundGate } from '../outbound/gate.ts'
import { OutboundError } from '../outbound/intents.ts'
import { Store } from '../storage/store.ts'

const owner = 'alice'
const tenant = 'demo'
const peer = formatRef({ platform: 'feishu', tenant, kind: 'participant', nativeId: '200002' })
const dm = formatRef({ platform: 'feishu', tenant, kind: 'conversation', nativeId: 'oc_dm_1' })
const msg = (id: string) => formatRef({ platform: 'feishu', tenant, kind: 'message', nativeId: id })

it('enforces all 4 OutboundGate red lines, contextRev stale invalidation', async t => {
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
})
