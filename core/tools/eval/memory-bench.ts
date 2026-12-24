import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { deflateSync } from 'node:zlib'
import { syncShareableAboutYouToWorkBrain } from '../../knowledge/about-you.ts'
import { DualBrainKB } from '../../knowledge/dual-brain.ts'
import { convertDocument } from '../../knowledge/ingest/document.ts'
import { MemoryRouter } from '../../knowledge/memory/router.ts'
import { indexDocument } from '../../knowledge/scoped-documents.ts'
import { Store } from '../../storage/store.ts'

export type MemoryBenchCategory =
  | 'temporal_supersede'
  | 'point_in_time'
  | 'multihop_ppr'
  | 'paraphrase_recall'
  | 'pdf_global_brain'
  | 'abstention_forget'

export interface MemoryBenchCaseResult {
  readonly id: string
  readonly category: MemoryBenchCategory
  readonly query: string
  readonly hitAt1: boolean
  readonly hitAt5: boolean
  readonly reciprocalRank: number
  readonly abstainedCleanly?: boolean
  readonly latencyMs: number
}

export interface MemoryBenchmarkReport {
  readonly suiteId: 'supamec-memory-bench-v2'
  readonly macOsNlEmbeddingEnabled: boolean
  readonly totalCases: number
  readonly retrievalCaseCount: number
  readonly abstentionCaseCount: number
  readonly recallAt1: number
  readonly recallAt5: number
  readonly mrr: number
  readonly temporalAccuracy: number
  readonly multiHopRecallAt5: number
  readonly paraphraseRecallAt5: number
  readonly pdfRecallAt5: number
  readonly abstentionAccuracy: number
  readonly avgLatencyMs: number
  readonly meetsReleaseBar: boolean
  readonly cases: readonly MemoryBenchCaseResult[]
}

export interface MemoryBenchmarkComparisonReport {
  readonly suiteId: 'supamec-memory-bench-v2'
  readonly embeddingFree: MemoryBenchmarkReport
  readonly macOsNlEmbedding: MemoryBenchmarkReport
  readonly delta: {
    readonly recallAt1: number
    readonly recallAt5: number
    readonly mrr: number
    readonly paraphraseRecallAt5: number
    readonly multiHopRecallAt5: number
  }
  readonly meetsReleaseBar: boolean
}

function buildSampleCompressedCMapPdf(title: string, pages: readonly string[]): Uint8Array {
  const cmapText = [
    '/CIDInit /ProcSet findresource begin',
    '12 dict begin',
    'begincmap',
    '/CMapName /Custom-UTF16 def',
    '1 begincodespacerange',
    '<0001> <FFFF>',
    'endcodespacerange',
    '3 beginbfchar',
    '<0101> <67B6>',
    '<0102> <6784>',
    '<0103> <89C4>',
    'endbfchar',
    'endcmap',
    'CMapName currentdict /CMap defineresource pop',
    'end',
    'end',
  ].join('\n')

  const objects: Array<{ num: number; body: Buffer }> = []
  const addTextObj = (num: number, str: string) => {
    objects.push({ num, body: Buffer.from(`${num} 0 obj\n${str}\nendobj\n`, 'latin1') })
  }
  const addFlateObj = (num: number, extraDict: string, plain: string) => {
    const compressed = deflateSync(Buffer.from(plain, 'latin1'))
    const header = Buffer.from(
      `${num} 0 obj\n<< ${extraDict} /Filter /FlateDecode /Length ${compressed.length} >>\nstream\n`,
      'latin1',
    )
    const footer = Buffer.from('\nendstream\nendobj\n', 'latin1')
    objects.push({ num, body: Buffer.concat([header, compressed, footer]) })
  }

  addTextObj(1, '<< /Type /Catalog /Pages 2 0 R >>')
  const pageObjNums = pages.map((_, idx) => 10 + idx * 2)
  addTextObj(2, `<< /Type /Pages /Kids [${pageObjNums.map(n => `${n} 0 R`).join(' ')}] /Count ${pages.length} >>`)
  addTextObj(3, `<< /Title (${title}) >>`)
  addFlateObj(4, '', cmapText)
  addTextObj(5, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /ToUnicode 4 0 R >>')

  pages.forEach((pText, idx) => {
    const pageNum = pageObjNums[idx]!
    const contentNum = pageNum + 1
    const safeLit = pText.replace(/([()\\])/gu, '\\$1')
    const streamOps = `BT /F1 12 Tf 72 720 Td (${safeLit}) Tj T* <010101020103> Tj ET`
    addTextObj(
      pageNum,
      `<< /Type /Page /Parent 2 0 R /Resources << /Font << /F1 5 0 R >> >> /Contents ${contentNum} 0 R >>`,
    )
    addFlateObj(contentNum, '', streamOps)
  })

  objects.sort((a, b) => a.num - b.num)
  const parts: Buffer[] = [Buffer.from('%PDF-1.4\n', 'latin1')]
  for (const obj of objects) parts.push(obj.body)
  parts.push(Buffer.from('trailer\n<< /Root 1 0 R /Info 3 0 R >>\n%%EOF\n', 'latin1'))
  return new Uint8Array(Buffer.concat(parts))
}

export async function runMemoryBenchmark(opts: {
  enableMacOsNlEmbedding?: boolean
} = {}): Promise<MemoryBenchmarkReport> {
  const tmpRoot = mkdtempSync(join(tmpdir(), 'supamec-memory-bench-'))
  const store = new Store(':memory:')
  const owner = 'owner'
  const currentNowMs = Date.parse('2026-12-20T09:00:00.000Z')
  const enableNl = opts.enableMacOsNlEmbedding ?? false

  const dualBrain = new DualBrainKB({
    baseDir: join(tmpRoot, 'brains'),
    store,
    nowMs: () => currentNowMs,
  })
  const router = new MemoryRouter({
    store,
    dualBrain,
    nowMs: () => currentNowMs,
    enableMacOsNlEmbedding: enableNl,
  })

  try {
    await router.init(owner)

    // 1. Multi-Epoch Temporal Superseding & Point-in-Time History (LoCoMo / LongMemEval-S temporal shift patterns)
    await syncShareableAboutYouToWorkBrain({
      owner, store, claims: router.claims, dualBrain,
      findings: [
        { subjectId: 'project:atlas-gateway', predicate: 'primary_dri', value: 'person:lin-wei', occurredAtIso: '2026-10-01T00:00:00.000Z', sourceRef: 'consolidation:october' },
        { subjectId: 'project:atlas-gateway', predicate: 'deployed_at', value: 'region-ap-east-1', occurredAtIso: '2026-10-01T00:00:00.000Z', sourceRef: 'consolidation:october' },
        { subjectId: 'service:helios-ingest', predicate: 'rate_limit_rps', cardinality: 'single', value: '500 rps', occurredAtIso: '2026-09-01T00:00:00.000Z', sourceRef: 'consolidation:september' },
      ],
      nowMs: Date.parse('2026-10-01T00:00:00.000Z'),
    })
    await syncShareableAboutYouToWorkBrain({
      owner, store, claims: router.claims, dualBrain,
      findings: [
        { subjectId: 'service:helios-ingest', predicate: 'rate_limit_rps', cardinality: 'single', value: '1200 rps', occurredAtIso: '2026-10-20T00:00:00.000Z', sourceRef: 'consolidation:oct-scale' },
      ],
      nowMs: Date.parse('2026-10-20T00:00:00.000Z'),
    })
    await syncShareableAboutYouToWorkBrain({
      owner, store, claims: router.claims, dualBrain,
      findings: [
        { subjectId: 'project:atlas-gateway', predicate: 'primary_dri', value: 'person:mei-chen', occurredAtIso: '2026-11-15T00:00:00.000Z', sourceRef: 'consolidation:november' },
        { subjectId: 'project:atlas-gateway', predicate: 'deployed_at', value: 'region-eu-central-2', occurredAtIso: '2026-11-15T00:00:00.000Z', sourceRef: 'consolidation:november' },
        { subjectId: 'service:helios-ingest', predicate: 'rate_limit_rps', cardinality: 'single', value: '3000 rps', occurredAtIso: '2026-12-05T00:00:00.000Z', sourceRef: 'consolidation:dec-scale' },
        { subjectId: owner, predicate: 'preference', qualifier: 'review_window', value: 'Prefer architecture reviews on Tuesday mornings UTC+8', occurredAtIso: '2026-11-20T00:00:00.000Z', sourceRef: 'consolidation:owner-prefs' },
      ],
      nowMs: Date.parse('2026-12-05T00:00:00.000Z'),
    })

    // Add retracted claim and unresolved conflict for abstention evaluation
    const legacyAdded = router.claims.reconcileClaim({
      owner, brain: 'work', subjectId: 'kronos-batcher', predicate: 'current_role', value: 'retired batch scheduler',
      trustTag: 'owner_verified', occurredAt: '2026-08-01T00:00:00.000Z', recordedAt: '2026-08-01T00:00:00.000Z', sourceRef: 'bench:legacy',
    })
    if (legacyAdded.claim) router.claims.retractClaim(owner, legacyAdded.claim.claimId, { atIso: '2026-11-01T00:00:00.000Z' })

    router.claims.reconcileClaim({
      owner, brain: 'work', subjectId: 'hyperion-bus', predicate: 'decision', qualifier: 'cutover_seq', cardinality: 'single',
      value: '2027-01-15', trustTag: 'repo_declared', occurredAt: '2026-12-10T00:00:00.000Z', recordedAt: '2026-12-10T00:00:00.000Z', sourceRef: 'bench:ares-doc-a',
    })
    router.claims.reconcileClaim({
      owner, brain: 'work', subjectId: 'hyperion-bus', predicate: 'decision', qualifier: 'cutover_seq', cardinality: 'single',
      value: '2027-02-01', trustTag: 'repo_declared', unordered: true, effect: 'contradicts',
      occurredAt: '2026-12-10T00:00:00.000Z', recordedAt: '2026-12-10T00:00:00.000Z', sourceRef: 'bench:ares-doc-b',
    })

    // 2. Multi-hop CSR PPR Graph + Paraphrase / Bilingual Knowledge Corpus (with unrelated distractor pages!)
    const writeIndexedWorkPage = async (slug: string, title: string, compiledTruth: string, wikilinks: string[] = []) => {
      await dualBrain.writePage({
        brain: 'work',
        slug,
        title,
        compiledTruth,
        wikilinks,
        trustTag: 'owner_verified',
        sensitivity: 'normal',
        sourceRef: `bench:${slug}`,
        caller: 'owner',
        nowMs: currentNowMs,
      })
    }

    // Graph Chain A: projects/mercury-sync -> projects/quartz-ledger -> people/sara-vance
    await writeIndexedWorkPage(
      'projects/mercury-sync',
      'Mercury Sync Engine',
      'Mercury Sync coordinates offline mobile delta replication across intermittent links using [[projects/quartz-ledger]].',
      ['projects/quartz-ledger'],
    )
    await writeIndexedWorkPage(
      'projects/quartz-ledger',
      'Quartz Checkpoint Ledger',
      'Quartz Checkpoint Ledger signs Ed25519 merkle sequence checkpoints with a 15-minute RPO designed by [[people/sara-vance]].',
      ['people/sara-vance'],
    )
    await writeIndexedWorkPage(
      'people/sara-vance',
      'Sara Vance',
      'Principal Distributed Storage Architect responsible for consensus ledgers and merkle checkpoint recovery.',
    )

    // Graph Chain B: services/billing-core -> infra/kafka-mirror -> people/devon-park
    await writeIndexedWorkPage(
      'services/billing-core',
      'Billing Core Settlement',
      'Billing Core reconciles double-entry invoice settlements and streams journal commits into [[infra/kafka-mirror]].',
      ['infra/kafka-mirror'],
    )
    await writeIndexedWorkPage(
      'infra/kafka-mirror',
      'Kafka Cross-Region Mirror',
      'Kafka Cross-Region Mirror replicates durable settlement partitions with zero message loss maintained by [[people/devon-park]].',
      ['people/devon-park'],
    )
    await writeIndexedWorkPage(
      'people/devon-park',
      'Devon Park',
      'Staff Streaming Infrastructure Engineer leading partition replication, broker failover, and offset watermarks.',
    )

    // Graph Chain C: services/edge-auth -> security/hsm-vault
    await writeIndexedWorkPage(
      'services/edge-auth',
      'Edge Auth Gateway',
      'Edge Auth terminates client mTLS handshakes and delegates hardware root signing to [[security/hsm-vault]].',
      ['security/hsm-vault'],
    )
    await writeIndexedWorkPage(
      'security/hsm-vault',
      'PKCS11 Hardware Security Module Vault',
      'FIPS 140-3 Level 3 HSM cluster storing non-exportable ECDSA P-384 signing keys with split-quorum attestation.',
    )

    // Paraphrase & Bilingual Operations Corpus
    await writeIndexedWorkPage(
      'ops/release-freeze-policy',
      'Holiday Production Deployment Freeze',
      'All non-emergency production rollouts pause from December 23 through January 2; hotfixes require dual SRE verifier sign-off.',
    )
    await writeIndexedWorkPage(
      'ops/sev1-incident-sla',
      'Sev-1 Production Incident Response SLA (一级故障响应规范)',
      'On-call commander must acknowledge PagerDuty alerts within 5 minutes and publish a blameless postmortem within 48 hours.',
    )
    await writeIndexedWorkPage(
      'engineering/zero-downtime-migrations',
      'PostgreSQL Expand-Contract Schema Migrations',
      'Avoid ACCESS EXCLUSIVE table locks by adding nullable columns first, backfilling in 5,000-row batches, and validating NOT NULL constraints NOT VALID.',
    )
    await writeIndexedWorkPage(
      'compliance/webhook-retention',
      'Inbound Webhook Payload Retention Policy',
      'Raw inbound webhook HTTP bodies are encrypted at rest and automatically purged after 30 calendar days.',
    )
    await writeIndexedWorkPage(
      'ops/canary-rollback-gates',
      'Automated Canary Error-Budget Rollback',
      'Canary traffic halts and rolls back automatically whenever HTTP 5xx error rate exceeds 0.5% over a 3-minute sliding window.',
    )
    await writeIndexedWorkPage(
      'finance/card-deduplication',
      'Idempotent Card Capture Guardrails',
      'Supplying a deterministic idempotency token prevents duplicate credit-card captures during client network retries.',
    )

    // Distractor pages to ensure retrieval discriminates cleanly under competition
    await writeIndexedWorkPage(
      'engineering/frontend-styleguide',
      'Ligne Claire UI Token System',
      'Warm cream canvas #FFF8F0 paired with 1.5px zinc ink borders and coral primary accents.',
    )
    await writeIndexedWorkPage(
      'ops/office-wifi-rotation',
      'Corporate Wi-Fi RADIUS Certificate Rotation',
      'Quarterly 802.1X EAP-TLS client certificate renewal via MDM profile push.',
    )
    await writeIndexedWorkPage(
      'projects/ephemeral-alpha',
      'Project Ephemeral Alpha',
      'Confidential prototype codename Zephyr99 scheduled for immediate sunsetting.',
    )
    await dualBrain.flushBrainWrites('work')

    // 3. Global Brain PDF Uploads (`scope: { kind: 'brain' }`)
    const nebulaPdf = convertDocument({
      path: 'specs/nebula-protocol.pdf',
      bytes: buildSampleCompressedCMapPdf('Nebula Protocol Specification', [
        'Nebula transport multiplexes QUIC datagrams on UDP port 8443 with token = "<EXAMPLE_TOKEN>".',
        'Standby relay failover heartbeat interval is 2500 milliseconds across regional meshes.',
      ]),
      mediaType: 'application/pdf',
    })
    indexDocument(dualBrain.workAdapter, owner, { kind: 'brain' }, {
      path: 'specs/nebula-protocol.pdf',
      title: nebulaPdf.title,
      chunks: nebulaPdf.chunks,
    }, currentNowMs)

    const orionPdf = convertDocument({
      path: 'specs/orion-storage.pdf',
      bytes: buildSampleCompressedCMapPdf('Orion Storage Engine Reference', [
        'Orion write-ahead log segments compress snapshots with zstd level 6 frames.',
        'Incremental checkpoint cadence runs every 90 seconds under sustained write pressure.',
      ]),
      mediaType: 'application/pdf',
    })
    indexDocument(dualBrain.workAdapter, owner, { kind: 'brain' }, {
      path: 'specs/orion-storage.pdf',
      title: orionPdf.title,
      chunks: orionPdf.chunks,
    }, currentNowMs)

    router.invalidateCache(owner)
    router.markGraphDirty('work')

    // 4. Cascading Forget on `Zephyr99`
    await router.cascadingForget({
      owner,
      query: 'Zephyr99',
      nowMs: currentNowMs,
    })

    const cases: MemoryBenchCaseResult[] = []

    const evalRetrievalCase = async (spec: {
      id: string
      category: Exclude<MemoryBenchCategory, 'abstention_forget'>
      query: string
      validAtIso?: string
      mode?: 'fast' | 'deep'
      focus?: { includeBrain?: boolean }
      matchRank: (res: Awaited<ReturnType<MemoryRouter['retrieve']>>) => number
    }) => {
      const t0 = performance.now()
      const res = await router.retrieve({
        owner,
        query: spec.query,
        caller: 'owner',
        maxSensitivity: 'normal',
        ...(spec.validAtIso ? { validAtIso: spec.validAtIso } : {}),
        ...(spec.mode ? { mode: spec.mode } : {}),
        ...(spec.focus ? { focus: spec.focus } : {}),
        limit: 5,
      })
      const latencyMs = Number((performance.now() - t0).toFixed(2))
      const rank = spec.matchRank(res)
      cases.push({
        id: spec.id,
        category: spec.category,
        query: spec.query,
        hitAt1: rank === 1,
        hitAt5: rank >= 1 && rank <= 5,
        reciprocalRank: rank >= 1 && rank <= 5 ? Number((1 / rank).toFixed(4)) : 0,
        latencyMs,
      })
    }

    const evalAbstentionCase = async (spec: {
      id: string
      query: string
      check: (res: Awaited<ReturnType<MemoryRouter['retrieve']>>) => boolean
    }) => {
      const t0 = performance.now()
      const res = await router.retrieve({
        owner,
        query: spec.query,
        caller: 'owner',
        maxSensitivity: 'normal',
        limit: 5,
      })
      const latencyMs = Number((performance.now() - t0).toFixed(2))
      const ok = spec.check(res)
      cases.push({
        id: spec.id,
        category: 'abstention_forget',
        query: spec.query,
        hitAt1: false,
        hitAt5: false,
        reciprocalRank: 0,
        abstainedCleanly: ok,
        latencyMs,
      })
    }

    // --- 6 Temporal Supersede & Point-in-Time Cases ---
    await evalRetrievalCase({
      id: 'temp-atlas-current-dri',
      category: 'temporal_supersede',
      query: 'atlas-gateway primary_dri',
      matchRank: (res) => {
        const idx = res.claims.findIndex(c => String(c.claim.value) === 'person:mei-chen' && c.claim.status === 'active')
        const stale = res.claims.some(c => String(c.claim.value) === 'person:lin-wei')
        return !stale && idx >= 0 ? idx + 1 : 0
      },
    })
    await evalRetrievalCase({
      id: 'temp-atlas-oct-dri',
      category: 'point_in_time',
      query: 'atlas-gateway primary_dri',
      validAtIso: '2026-10-15T00:00:00.000Z',
      matchRank: (res) => {
        const idx = res.claims.findIndex(c => String(c.claim.value) === 'person:lin-wei')
        const future = res.claims.some(c => String(c.claim.value) === 'person:mei-chen')
        return !future && idx >= 0 ? idx + 1 : 0
      },
    })
    await evalRetrievalCase({
      id: 'temp-atlas-current-region',
      category: 'temporal_supersede',
      query: 'atlas-gateway deployed_at',
      matchRank: (res) => {
        const idx = res.claims.findIndex(c => String(c.claim.value) === 'region-eu-central-2')
        const stale = res.claims.some(c => String(c.claim.value) === 'region-ap-east-1')
        return !stale && idx >= 0 ? idx + 1 : 0
      },
    })
    await evalRetrievalCase({
      id: 'temp-atlas-oct-region',
      category: 'point_in_time',
      query: 'atlas-gateway deployed_at',
      validAtIso: '2026-10-15T00:00:00.000Z',
      matchRank: (res) => {
        const idx = res.claims.findIndex(c => String(c.claim.value) === 'region-ap-east-1')
        const future = res.claims.some(c => String(c.claim.value) === 'region-eu-central-2')
        return !future && idx >= 0 ? idx + 1 : 0
      },
    })
    await evalRetrievalCase({
      id: 'temp-helios-current-quota',
      category: 'temporal_supersede',
      query: 'helios-ingest rate_limit_rps',
      matchRank: (res) => {
        const idx = res.claims.findIndex(c => String(c.claim.value) === '3000 rps')
        const stale = res.claims.some(c => String(c.claim.value) === '500 rps' || String(c.claim.value) === '1200 rps')
        return !stale && idx >= 0 ? idx + 1 : 0
      },
    })
    await evalRetrievalCase({
      id: 'temp-helios-nov-quota',
      category: 'point_in_time',
      query: 'helios-ingest rate_limit_rps',
      validAtIso: '2026-11-01T00:00:00.000Z',
      matchRank: (res) => {
        const idx = res.claims.findIndex(c => String(c.claim.value) === '1200 rps')
        const wrong = res.claims.some(c => String(c.claim.value) === '500 rps' || String(c.claim.value) === '3000 rps')
        return !wrong && idx >= 0 ? idx + 1 : 0
      },
    })

    // --- 5 Strict Multi-Hop CSR PPR Cases (never accepting 0-hop source page!) ---
    await evalRetrievalCase({
      id: 'multihop-mercury-to-quartz',
      category: 'multihop_ppr',
      query: 'Mercury Sync offline mobile delta replication',
      mode: 'deep',
      matchRank: res => {
        const idx = res.sections.findIndex(s => s.slug === 'projects/quartz-ledger')
        return idx >= 0 ? idx + 1 : 0
      },
    })
    await evalRetrievalCase({
      id: 'multihop-quartz-to-sara',
      category: 'multihop_ppr',
      query: 'Quartz Checkpoint Ledger Ed25519 merkle sequence checkpoints',
      mode: 'deep',
      matchRank: res => {
        const idx = res.sections.findIndex(s => s.slug === 'people/sara-vance')
        return idx >= 0 ? idx + 1 : 0
      },
    })
    await evalRetrievalCase({
      id: 'multihop-billing-to-kafka',
      category: 'multihop_ppr',
      query: 'Billing Core double-entry invoice settlements journal commits',
      mode: 'deep',
      matchRank: res => {
        const idx = res.sections.findIndex(s => s.slug === 'infra/kafka-mirror')
        return idx >= 0 ? idx + 1 : 0
      },
    })
    await evalRetrievalCase({
      id: 'multihop-kafka-to-devon',
      category: 'multihop_ppr',
      query: 'Kafka Cross-Region Mirror durable settlement partitions',
      mode: 'deep',
      matchRank: res => {
        const idx = res.sections.findIndex(s => s.slug === 'people/devon-park')
        return idx >= 0 ? idx + 1 : 0
      },
    })
    await evalRetrievalCase({
      id: 'multihop-edge-auth-to-hsm',
      category: 'multihop_ppr',
      query: 'Edge Auth Gateway client mTLS handshakes hardware root signing',
      mode: 'deep',
      matchRank: res => {
        const idx = res.sections.findIndex(s => s.slug === 'security/hsm-vault')
        return idx >= 0 ? idx + 1 : 0
      },
    })

    // --- 6 Paraphrase & Bilingual Recall Cases (disjoint from PDF!) ---
    await evalRetrievalCase({
      id: 'paraphrase-holiday-rollout-pause',
      category: 'paraphrase_recall',
      query: 'When do year-end production software deployments halt and how are urgent hotfixes approved?',
      mode: 'deep',
      matchRank: res => {
        const idx = res.sections.findIndex(s => s.slug === 'ops/release-freeze-policy')
        return idx >= 0 ? idx + 1 : 0
      },
    })
    await evalRetrievalCase({
      id: 'paraphrase-about-you-schedule',
      category: 'paraphrase_recall',
      query: 'About You preferred weekday morning window for architecture reviews',
      mode: 'deep',
      matchRank: (res) => {
        const secIdx = res.sections.findIndex(s => s.slug === 'system/about-you' && s.sectionContent.includes('Tuesday'))
        const clmIdx = res.claims.findIndex(c => String(c.claim.value).includes('Tuesday'))
        const best = Math.min(secIdx >= 0 ? secIdx + 1 : 99, clmIdx >= 0 ? clmIdx + 1 : 99)
        return best <= 5 ? best : 0
      },
    })
    await evalRetrievalCase({
      id: 'paraphrase-bilingual-sev1-sla',
      category: 'paraphrase_recall',
      query: '一级故障响应规范 postmortem 48 hours PagerDuty acknowledge',
      mode: 'deep',
      matchRank: res => {
        const idx = res.sections.findIndex(s => s.slug === 'ops/sev1-incident-sla')
        return idx >= 0 ? idx + 1 : 0
      },
    })
    await evalRetrievalCase({
      id: 'paraphrase-postgres-lockfree-migration',
      category: 'paraphrase_recall',
      query: 'How do we backfill PostgreSQL schema columns in batches without exclusive table locks?',
      mode: 'deep',
      matchRank: res => {
        const idx = res.sections.findIndex(s => s.slug === 'engineering/zero-downtime-migrations')
        return idx >= 0 ? idx + 1 : 0
      },
    })
    await evalRetrievalCase({
      id: 'paraphrase-webhook-purge-days',
      category: 'paraphrase_recall',
      query: 'How many calendar days are encrypted inbound webhook HTTP bodies retained before purge?',
      mode: 'deep',
      matchRank: res => {
        const idx = res.sections.findIndex(s => s.slug === 'compliance/webhook-retention')
        return idx >= 0 ? idx + 1 : 0
      },
    })
    await evalRetrievalCase({
      id: 'paraphrase-canary-5xx-threshold',
      category: 'paraphrase_recall',
      query: 'What sliding window HTTP 5xx error rate triggers automated canary traffic rollback?',
      mode: 'deep',
      matchRank: res => {
        const idx = res.sections.findIndex(s => s.slug === 'ops/canary-rollback-gates')
        return idx >= 0 ? idx + 1 : 0
      },
    })
    await evalRetrievalCase({
      id: 'paraphrase-semantic-double-billing',
      category: 'paraphrase_recall',
      query: 'How do we stop charging a customer twice when their checkout request times out?',
      mode: 'deep',
      matchRank: res => {
        const idx = res.sections.findIndex(s => s.slug === 'finance/card-deduplication')
        return idx >= 0 ? idx + 1 : 0
      },
    })

    // --- 3 Global Brain PDF Cases (disjoint `pdfRecallAt5` metric!) ---
    await evalRetrievalCase({
      id: 'pdf-nebula-quic-port',
      category: 'pdf_global_brain',
      query: 'Nebula QUIC datagrams UDP port 8443',
      matchRank: res => {
        const idx = res.sections.findIndex(s => s.slug.startsWith('documents/') && s.sectionContent.includes('8443'))
        return idx >= 0 ? idx + 1 : 0
      },
    })
    await evalRetrievalCase({
      id: 'pdf-nebula-failover-heartbeat',
      category: 'pdf_global_brain',
      query: 'Nebula standby relay failover heartbeat 2500 milliseconds',
      matchRank: res => {
        const idx = res.sections.findIndex(s => s.slug.startsWith('documents/') && s.sectionContent.includes('2500'))
        return idx >= 0 ? idx + 1 : 0
      },
    })
    await evalRetrievalCase({
      id: 'pdf-orion-wal-zstd-cadence',
      category: 'pdf_global_brain',
      query: 'Orion Storage write-ahead log zstd checkpoint cadence 90 seconds',
      matchRank: res => {
        const idx = res.sections.findIndex(
          s => s.slug.startsWith('documents/') && (s.sectionContent.includes('zstd') || s.sectionContent.includes('90 seconds')),
        )
        return idx >= 0 ? idx + 1 : 0
      },
    })

    // --- 4 Abstention & Cascading Forget Cases (excluded from retrieval Recall/MRR!) ---
    await evalAbstentionCase({
      id: 'abstain-forgotten-zephyr99',
      query: 'Zephyr99',
      check: res => res.sections.length === 0 && res.claims.length === 0 && res.abstention.abstain === true,
    })
    await evalAbstentionCase({
      id: 'abstain-retracted-legacy-monolith',
      query: 'kronos-batcher',
      check: res =>
        res.sections.length === 0
        && res.claims.length === 0
        && res.abstention.abstain === true
        && res.abstention.reason === 'revoked_or_superseded',
    })
    await evalAbstentionCase({
      id: 'abstain-conflicted-ares-router',
      query: 'hyperion-bus cutover_seq',
      check: res =>
        res.conflicts.length > 0
        && res.abstention.abstain === true
        && res.abstention.reason === 'unresolved_conflict',
    })
    await evalAbstentionCase({
      id: 'abstain-unknown-quantum-hyperdrive',
      query: 'QuantumHyperdrive9000 Tachyon Flux Capacitor',
      check: res =>
        res.sections.length === 0
        && res.claims.length === 0
        && res.abstention.abstain === true
        && res.abstention.reason === 'no_verified_evidence',
    })

    const avg = (items: readonly MemoryBenchCaseResult[], fn: (c: MemoryBenchCaseResult) => number) =>
      items.length === 0 ? 0 : Number((items.reduce((s, c) => s + fn(c), 0) / items.length).toFixed(4))

    const retrievalCases = cases.filter(c => c.category !== 'abstention_forget')
    const temporalCases = cases.filter(c => c.category === 'temporal_supersede' || c.category === 'point_in_time')
    const multiHopCases = cases.filter(c => c.category === 'multihop_ppr')
    const paraphraseCases = cases.filter(c => c.category === 'paraphrase_recall')
    const pdfCases = cases.filter(c => c.category === 'pdf_global_brain')
    const abstentionCases = cases.filter(c => c.category === 'abstention_forget')

    const recallAt1 = avg(retrievalCases, c => (c.hitAt1 ? 1 : 0))
    const recallAt5 = avg(retrievalCases, c => (c.hitAt5 ? 1 : 0))
    const mrr = avg(retrievalCases, c => c.reciprocalRank)
    const temporalAccuracy = avg(temporalCases, c => (c.hitAt1 ? 1 : 0))
    const multiHopRecallAt5 = avg(multiHopCases, c => (c.hitAt5 ? 1 : 0))
    const paraphraseRecallAt5 = avg(paraphraseCases, c => (c.hitAt5 ? 1 : 0))
    const pdfRecallAt5 = avg(pdfCases, c => (c.hitAt5 ? 1 : 0))
    const abstentionAccuracy = avg(abstentionCases, c => (c.abstainedCleanly ? 1 : 0))
    const avgLatencyMs = avg(cases, c => c.latencyMs)

    const meetsReleaseBar =
      recallAt5 >= 0.88
      && temporalAccuracy === 1
      && multiHopRecallAt5 >= 0.8
      && paraphraseRecallAt5 >= 0.8
      && pdfRecallAt5 === 1
      && abstentionAccuracy === 1

    return {
      suiteId: 'supamec-memory-bench-v2',
      macOsNlEmbeddingEnabled: enableNl,
      totalCases: cases.length,
      retrievalCaseCount: retrievalCases.length,
      abstentionCaseCount: abstentionCases.length,
      recallAt1,
      recallAt5,
      mrr,
      temporalAccuracy,
      multiHopRecallAt5,
      paraphraseRecallAt5,
      pdfRecallAt5,
      abstentionAccuracy,
      avgLatencyMs,
      meetsReleaseBar,
      cases,
    }
  } finally {
    dualBrain.close()
    store.close()
    rmSync(tmpRoot, { recursive: true, force: true })
  }
}

export async function runMemoryBenchmarkComparison(): Promise<MemoryBenchmarkComparisonReport> {
  const embeddingFree = await runMemoryBenchmark({ enableMacOsNlEmbedding: false })
  const macOsNlEmbedding = await runMemoryBenchmark({ enableMacOsNlEmbedding: true })
  const diff = (a: number, b: number) => Number((a - b).toFixed(4))
  return {
    suiteId: 'supamec-memory-bench-v2',
    embeddingFree,
    macOsNlEmbedding,
    delta: {
      recallAt1: diff(macOsNlEmbedding.recallAt1, embeddingFree.recallAt1),
      recallAt5: diff(macOsNlEmbedding.recallAt5, embeddingFree.recallAt5),
      mrr: diff(macOsNlEmbedding.mrr, embeddingFree.mrr),
      paraphraseRecallAt5: diff(macOsNlEmbedding.paraphraseRecallAt5, embeddingFree.paraphraseRecallAt5),
      multiHopRecallAt5: diff(macOsNlEmbedding.multiHopRecallAt5, embeddingFree.multiHopRecallAt5),
    },
    meetsReleaseBar: embeddingFree.meetsReleaseBar && macOsNlEmbedding.meetsReleaseBar,
  }
}

const isCliEntry = Boolean(
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href,
)

if (isCliEntry) {
  const comparison = await runMemoryBenchmarkComparison()
  console.log(JSON.stringify(comparison, null, 2))
  if (!comparison.meetsReleaseBar) {
    process.exitCode = 1
  }
}
