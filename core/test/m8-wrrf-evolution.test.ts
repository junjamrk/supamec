import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { describe, it } from 'node:test'
import { DreamEngine } from '../knowledge/dream.ts'
import { MemoryAttributionLedger } from '../knowledge/memory/attribution.ts'
import { MemoryRouter } from '../knowledge/memory-router.ts'
import { Store } from '../storage/store.ts'

const OWNER = 'owner'

function makeRouterFixture(t: { after: (fn: () => void) => void }, opts: {
  doc2QueryModel?: { model: string; turn: (req: unknown) => Promise<{ text: string }> }
  triageModel?: { model: string; firstParty?: boolean; turn: (req: unknown) => Promise<{ text: string }> }
} = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'm8-wrrf-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const store = new Store(join(dir, 'state.sqlite'))
  t.after(() => store.close())
  const router = new MemoryRouter({
    store,
    dualBrainOptions: {
      baseDir: join(dir, 'kb'),
      ...(opts.doc2QueryModel ? { doc2QueryModel: opts.doc2QueryModel as never } : {}),
    },
    ...(opts.triageModel ? { triageModel: opts.triageModel as never } : {}),
  })
  return { dir, store, router, db: (store as unknown as { db: DatabaseSync }).db }
}

describe('M8: 4-Way Vectorless WRRF, Causal Self-Evolution, Dreaming & Read-Only Shadow Eval', () => {
  it('ranks each requested source using fresh owner-scoped outcomes across storage versions', (t) => {
    const db = new DatabaseSync(':memory:')
    t.after(() => db.close())
    db.exec(`CREATE TABLE memory_attributions (
      attribution_id TEXT PRIMARY KEY, owner TEXT, brain TEXT, source_kind TEXT, source_id TEXT,
      conversation_id TEXT, outcome TEXT, created_at INTEGER
    )`)
    const ledger = new MemoryAttributionLedger(db)
    const base = { owner: OWNER, brain: 'work', sourceKind: 'claim' } as const
    ledger.recordOutcome({ ...base, sourceId: 'a', outcome: 'rejected' })
    ledger.recordOutcome({ ...base, sourceId: 'b', outcome: 'used_implicit', weight: 0.5 })
    ledger.recordOutcome({ ...base, owner: 'other', sourceId: 'a', outcome: 'used_approved' })
    ledger.recordOutcome({ ...base, sourceKind: 'page', sourceId: 'a', outcome: 'used_approved' })
    const before = ledger.getReliabilities(OWNER, 'claim', ['a', 'b'])
    assert.equal(before.get('a')?.beta, 3)
    assert.equal(before.get('a')?.alpha, 2)
    assert.equal(before.get('b')?.alpha, 2.5)
    db.exec('ALTER TABLE memory_attributions ADD COLUMN weight REAL')
    ledger.recordOutcome({ ...base, sourceId: 'b', outcome: 'used_approved', weight: 1.5 })
    const after = ledger.getReliabilities(OWNER, 'claim', ['b', 'b'])
    assert.deepEqual([...after.keys()], ['b'])
    assert.equal(after.get('b')?.alpha, 4)
    assert.equal(after.get('b')?.sampleCount, 1.5)
    assert.equal(after.get('b')?.totalLogged, 2)
  })

  it('3. Style Playbook single-injection, sanitized work dreaming, firstParty private LLM enforcement', async (t) => {
    const { store, router } = makeRouterFixture(t)
    await router.init(OWNER)
    const nowMs = Date.UTC(2026, 11, 8, 2, 0, 0)

    // Write work & private style-playbook with sensitive marker that must be sanitized
    router.memfs.writeAndCommit({
      brain: 'work',
      relPath: 'system/style-playbook.md',
      content: '# Style Playbook\n- Prefer concise bullets.\n<private>raw secret note</private>\n',
      writer: 'owner',
    })
    router.memfs.writeAndCommit({
      brain: 'private',
      relPath: 'system/style-playbook.md',
      content: '# Private Style\n- Use direct tone.\n',
      writer: 'owner',
    })

    const assembled = await router.assemblePromptContext({
      owner: OWNER,
      caller: 'owner',
      query: 'style guidance',
      nowIso: new Date(nowMs).toISOString(),
    })
    const markerCount = (assembled.promptText.match(/work:system\/style-playbook/gu) ?? []).length
    assert.equal(markerCount, 1, 'style-playbook must be injected exactly once per assembled prompt')
    assert.equal(assembled.promptText.includes('raw secret note'), false, 'L4/private snippets must be stripped from style-playbook')
    assert.equal(assembled.promptText.includes('Prefer concise bullets'), true)

    // Dreaming: private brain MUST ignore non-firstParty modelPort & fall back to zero-LLM deterministic mode
    let thirdPartyTurnCount = 0
    const requests: string[] = []
    const thirdPartyModel = {
      model: 'gpt-4o-third-party',
      firstParty: false,
      async turn(request: unknown) {
        thirdPartyTurnCount += 1
        requests.push(JSON.stringify(request))
        return {
          model: 'gpt-4o-third-party', latencyMs: 1, toolCalls: [],
          usage: { inputTokens: 10, cachedInputTokens: 0, outputTokens: 3, totalTokens: 13 },
          text: JSON.stringify({
            deltas: [{
              op: 'ADD_BULLET',
              slug: 'system/style-playbook',
              text: 'Keep status updates under 3 bullets. <private>private note strip me</private>',
            }],
          }),
        }
      },
    }

    const engine = new DreamEngine({
      store,
      dualBrain: router.dualBrain,
      deviceStateProvider: () => ({ isIdle: true, idleSeconds: 1800, isCharging: true, batteryPercent: 100, cpuLoadRatio: 0.1, lowCpuLoad: true }),
    })

    // Seed a private signal so deterministic fallback processes private brain without LLM
    router.claims.recordLearningSignal({
      owner: OWNER,
      kind: 'verbal_correction',
      brain: 'private',
      sensitivity: 'l4',
      scopeKey: 'pref:tone',
      createdAt: new Date(nowMs - 9 * 3_600_000 - 1000).toISOString(),
      payload: { message: 'Remember private family dinner Friday 7pm', target: 'style' },
    })

    const privateOnly = await engine.runNightlyDualBrain({
      owner: OWNER, nowMs: nowMs - 9 * 3_600_000, requireIdleAndCharging: true, modelPort: thirdPartyModel,
    })
    assert.equal(privateOnly.private.run?.status, 'committed')
    assert.equal(thirdPartyTurnCount, 0, 'Private signals and an empty work index do not authorize a request')
    await router.dualBrain.writePage({
      brain: 'work', slug: 'ops/updates', title: 'Status updates', trustTag: 'owner_verified',
      compiledTruth: 'Work digest sample for nightly review', sensitivity: 'normal', nowMs: nowMs - 500,
    })
    const dualRes = await engine.runNightlyDualBrain({
      owner: OWNER,
      nowMs,
      requireIdleAndCharging: true,
      modelPort: thirdPartyModel,
    })
    // thirdPartyModel was called ONLY for work brain (1 call), NEVER for private brain
    assert.equal(thirdPartyTurnCount, 1, 'Private brain LLM dreaming must reject non-firstParty models and use zero-LLM deterministic fallback')
    assert.deepEqual(JSON.parse(requests[0]!).tools, [])
    assert.match(requests[0]!, /Work digest sample for nightly review/)
    assert.doesNotMatch(requests[0]!, /family dinner|raw secret note|Private Style/)
    assert.equal(dualRes.work.run?.status, 'committed')
    const workStyle = router.memfs.readFile('work', 'system/style-playbook.md') ?? ''
    assert.ok(workStyle.includes('Keep status updates under 3 bullets'))
    assert.equal(workStyle.includes('private note strip me'), false, 'Sanitized work dreaming must strip <private> blocks')

  })
})
