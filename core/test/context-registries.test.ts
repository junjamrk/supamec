import assert from 'node:assert/strict'
import test from 'node:test'
import { commandFor } from '../../packs/feishu/adapters/commands.ts'
import { createFeishuPack } from '../../packs/feishu/index.ts'
import { VirtualClock } from '../clock.ts'
import { CoreContext } from '../context.ts'
import { isSafeActionUrl } from '../contract/verdict.ts'
import { classifyFunnelStage } from '../derive/funnel.ts'
import { createEngine } from '../main.ts'
import { isStrictP0Whitelisted } from '../proactivity/attention-math.ts'
import { inMemoryLoopbackClient } from './loopback.ts'

test('pack policies, read permissions and source hooks belong to the engine that installed them', async t => {
  inMemoryLoopbackClient(t)
  const start = (context: CoreContext, urgent: string) => createEngine({
    context,
    dbPath: ':memory:',
    clock: new VirtualClock('2026-12-10T00:00:00Z'),
    apiPort: 0,
    connectors: {},
    capabilities: [],
    packs: [{ ...createFeishuPack({ readSlots: context.commands.slots }), urgentCategories: [urgent],
      policyDefaults: { allowedActionProtocols: [urgent] } }],
  })
  const a = new CoreContext()
  const b = new CoreContext()
  const first = start(a, 'alpha')
  const second = start(b, 'bravo')
  t.after(async () => { await Promise.all([first.stop(), second.stop()]) })

  const allowed = (ctx: CoreContext, url: string) =>
    isSafeActionUrl(url, ctx.packRegistry.mergedPolicyDefaults().allowedActionProtocols)
  const isUrgent = (ctx: CoreContext, category: string) => {
    const urgentCategories = ctx.packRegistry.allUrgentCategories()
    const { stage } = classifyFunnelStage({ category, priority: 'P1', state: 'pending_me', urgentCategories })
    return [stage, isStrictP0Whitelisted({ category, isP0: true, severity: 'SEV0' }, urgentCategories)]
  }
  await first.start()
  await second.start()
  assert.equal(allowed(a, 'alpha:open'), true)
  assert.equal(allowed(b, 'alpha:open'), false)
  assert.deepEqual(isUrgent(a, 'alpha'), ['S6', true])
  assert.deepEqual(isUrgent(b, 'alpha'), ['S5', false])
  const read = commandFor('larkStatus', { profileOption: '--profile=test' })
  const digest = b.commands.execCommandDigest(read.command, read.args)
  assert.throws(() => b.commands.execCommandDigest('unregistered', read.args), /Unsupported CLI command/)
  assert.ok(a.sourceHooks.dedupe.get('feishu'))
  assert.ok(b.sourceHooks.messageContext.get('feishu'))
  await first.stop()
  assert.equal(a.sourceHooks.dedupe.get('feishu'), undefined)
  assert.equal(allowed(a, 'alpha:open'), false)
  assert.throws(() => a.commands.execCommandDigest(read.command, read.args), /Unsupported CLI command/)
  assert.equal(b.commands.execCommandDigest(read.command, read.args), digest)
  assert.ok(b.sourceHooks.dedupe.get('feishu'))
  assert.equal(allowed(b, 'bravo:open'), true)
  assert.deepEqual(isUrgent(b, 'bravo'), ['S6', true])
})

test('a full read queue on one context leaves the other context available', async () => {
  const a = new CoreContext()
  const b = new CoreContext()
  const release = Promise.withResolvers<void>()
  let active = 0
  const running = Array.from({ length: 131 }, () => a.commands.slots.withReadSlot(async () => {
    active++
    try { await release.promise } finally { active-- }
  }))
  try {
    assert.equal(active, 3)
    await assert.rejects(a.commands.slots.withReadSlot(async () => {}), { kind: 'unavailable' })
    assert.equal(await b.commands.slots.withReadSlot(async () => 'ready'), 'ready')
  } finally {
    release.resolve()
    await Promise.all(running)
  }
})
