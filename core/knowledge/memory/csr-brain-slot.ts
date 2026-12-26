import { DatabaseSync } from 'node:sqlite'
import { CsrPprGraph } from '../../perception/graph/csr-ppr.ts'
import { initializeCsrScratch } from '../../storage/migrations/perception-schema.ts'
import type { IndexedPersonEntry, PeopleDirectory } from '../../pack-ports.ts'
import type { BrainKind } from '../trust.ts'
import { WRRF_K, WRRF_WEIGHTS } from './signals.ts'
import { populateCsrGraphDb, readCsrGraphVersionStamp, readDbMutationStamp } from './sketch-and-cache.ts'
import type { PageCandidateAcc, RetrievedClaimHit } from './types.ts'

export class BrainCsrGraphSlot {
  readonly brain: BrainKind
  readonly graphDb: DatabaseSync
  readonly csr: CsrPprGraph
  readonly oneHopBySlug = new Map<string, Set<string>>()
  dirty = true
  builtOwner = ''
  lastGraphStamp = ''
  private lastPeopleVersion = ''
  lastPageEpoch = -1
  lastCoreMutationStamp = ''
  lastAdapterMutationStamp = ''
  rebuilds = 0
  queries = 0
  lastPprMs = 0
  lastRebuildMs = 0

  private readonly people?: PeopleDirectory

  constructor(brain: BrainKind, people?: PeopleDirectory) {
    this.people = people
    this.brain = brain
    this.graphDb = new DatabaseSync(':memory:')
    initializeCsrScratch(this.graphDb)
    this.csr = new CsrPprGraph(this.graphDb)
  }

  markDirty(): void {
    this.dirty = true
    this.csr.markDirty()
  }

  syncAndRun(params: {
    owner: string
    coreDb: DatabaseSync
    adapterDb: DatabaseSync | undefined
    pageEpoch: number
    seeds: PageCandidateAcc[]
    matchedPeople: readonly IndexedPersonEntry[]
    claimHits: readonly RetrievedClaimHit[]
    pprExpandedSeeds: Set<string>
    ensurePageAcc: (rawSlug: string, opts?: { bypassAppliesTo?: boolean; viaPpr?: boolean }) => PageCandidateAcc | null
  }): number {
    const { owner, coreDb, adapterDb, pageEpoch, seeds, matchedPeople, claimHits, pprExpandedSeeds, ensurePageAcc } = params
    const hasSeedCandidates = seeds.length > 0
      || (this.brain === 'work' && matchedPeople.length > 0)
      || claimHits.some(ch => ch.claim.brain === this.brain)
    if (!hasSeedCandidates && !this.dirty && this.builtOwner === owner && this.lastPageEpoch === pageEpoch) {
      return 0
    }
    const coreStamp = readDbMutationStamp(coreDb)
    const adapterStamp = readDbMutationStamp(adapterDb)
    const peopleVersion = this.people?.version() ?? ''
    const unchangedFast = !this.dirty
      && this.builtOwner === owner
      && this.lastPageEpoch === pageEpoch
      && coreStamp !== 'err'
      && peopleVersion === this.lastPeopleVersion
      && coreStamp === this.lastCoreMutationStamp
      && adapterStamp === this.lastAdapterMutationStamp
    const graphStamp = unchangedFast
      ? this.lastGraphStamp
      : readCsrGraphVersionStamp({ brain: this.brain, owner, coreDb, adapterDb })
    const stale = this.dirty
      || this.builtOwner !== owner
      || this.lastPageEpoch !== pageEpoch
      || peopleVersion !== this.lastPeopleVersion
      || this.lastGraphStamp !== graphStamp

    if (stale) {
      const tRebuild0 = performance.now()
      populateCsrGraphDb({
        brain: this.brain,
        owner,
        graphDb: this.graphDb,
        coreDb,
        adapterDb,
        oneHopBySlug: this.oneHopBySlug,
        people: this.people?.pageLinks(owner),
      })
      this.csr.markDirty()
      this.csr.rebuild(owner)
      this.dirty = false
      this.builtOwner = owner
      this.lastPeopleVersion = peopleVersion
      this.lastGraphStamp = graphStamp
      this.lastPageEpoch = pageEpoch
      this.rebuilds += 1
      this.lastRebuildMs = Number((performance.now() - tRebuild0).toFixed(3))
    }
    this.lastCoreMutationStamp = coreStamp
    this.lastAdapterMutationStamp = adapterStamp

    const pprSeeds: Array<{ nodeId: string; weight: number }> = []
    const seedSlugSet = new Set<string>()
    for (const seed of seeds) {
      pprExpandedSeeds.add(seed.slug)
      seedSlugSet.add(seed.slug)
      pprSeeds.push({ nodeId: `page:${seed.slug}`, weight: Math.max(0.001, seed.rrfScore) })
    }
    if (this.brain === 'work') {
      for (const p of matchedPeople) {
        const w = 0.05 * Math.max(0.5, p.vipWeight)
        pprSeeds.push({ nodeId: `person:${p.openId}`, weight: w })
        pprSeeds.push({ nodeId: `person:${p.personId}`, weight: w })
      }
    }
    for (const ch of claimHits) {
      if (ch.claim.brain !== this.brain) continue
      const sub = ch.claim.subjectId
      if (sub.startsWith('sit:')) pprSeeds.push({ nodeId: sub, weight: Math.max(0.01, ch.score * 0.05) })
      else if (sub.startsWith('ou_')) pprSeeds.push({ nodeId: `person:${sub}`, weight: 0.05 })
    }
    if (pprSeeds.length === 0) return 0

    const t0 = performance.now()
    const ranked = this.csr.runPpr(owner, pprSeeds, { alpha: 0.35, iterations: 15, topK: 24, prefixFilter: 'page:' })
    const pprMs = Number((performance.now() - t0).toFixed(3))
    this.queries += 1
    this.lastPprMs = pprMs

    const oneHopTargets = new Set<string>()
    for (const s of seedSlugSet) {
      const neighbors = this.oneHopBySlug.get(s)
      if (neighbors) for (const n of neighbors) oneHopTargets.add(n)
    }

    let hopIdx = 0
    for (const item of ranked) {
      const linkedSlug = item.nodeId.slice('page:'.length)
      if (seedSlugSet.has(linkedSlug) && !oneHopTargets.has(linkedSlug)) continue
      const targetAcc = ensurePageAcc(linkedSlug, { viaPpr: true })
      if (!targetAcc) continue
      targetAcc.rrfScore += WRRF_WEIGHTS.wikilink_ppr / (WRRF_K + hopIdx + 1)
      targetAcc.stages.add('wikilink_ppr')
      if (oneHopTargets.has(linkedSlug) || !seedSlugSet.has(linkedSlug)) {
        targetAcc.stages.add('wikilink_1hop')
      }
      hopIdx += 1
      if (hopIdx >= 12) break
    }
    return pprMs
  }
}
