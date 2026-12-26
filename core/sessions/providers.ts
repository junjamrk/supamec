import { canDeliver } from './delivery.ts'
import { currentDelivery, pendingCards } from './cards.ts'
import { applicationSeeds } from './applications.ts'
import type { SuperAgentApiDeps } from '../api/context.ts'
import type { Obligation } from '../domain.ts'
import { sessionId, type SessionProvider, type SessionSeed } from './model.ts'
import { SessionDirectory } from './directory.ts'
import { SessionPreferences } from './state.ts'
import { agentSeeds } from './runs.ts'
import { submittedObligations } from './reply-obligations.ts'
import { sessionStreams } from './streams.ts'
import { unconfirmedSends } from './unconfirmed-sends.ts'

type Dependencies = Pick<SuperAgentApiDeps,
  'store' | 'ledger' | 'clock' | 'sourceService' | 'learning' | 'harness'>

function knowledge(deps: Dependencies, owner: string): SessionSeed {
  const proposals = deps.store.ops.listLearningProposals(owner, { status: 'open' })
  const candidates = deps.learning?.ledger.listArtifacts(owner, { status: 'candidate' }) ?? []
  return {
    kind: 'brain', scenario: 'core', key: ['brain'], title: 'Brain', surface: 'builtin:brain',
    signals: { working: candidates.length, suggest: proposals.length },
    updatedAt: Math.max(0, ...proposals.map(p => p.createdAt), ...candidates.map(c => c.updatedAt)),
  }
}

function streamAttention(deps: Dependencies, owner: string, obligations: readonly (Obligation & { actionVersion?: string })[], state: SessionPreferences) {
  const rows = sessionStreams(deps.store, owner, deps.sourceService)
  const submitted = obligations.length && submittedObligations(deps.store, owner)
  const preferences = state.list(owner)
  const quickMutes = new Set(deps.store.funnel.listMutes(owner).map(mute => mute.kind + ':' + mute.target))
  const cards = Map.groupBy(pendingCards(deps.store, owner), item => item.card.sessionId)
  const unknown = Map.groupBy(deps.store.outbound.listIntents(owner, { state: 'unknown' }), row => row.project)
  const byStream = Map.groupBy(obligations.flatMap(item => item.streams.map(stream => ({ stream, item }))), r => String(r.stream))
  const unlinked = new Set(obligations.filter(item => item.state === 'pending_me').map(item => item.id))
  const visible = new Set<string>()
  let extra = 0
  const streams = rows.map(seed => {
    const id = sessionId(seed)
    const quickMuted = seed.streams.some(stream => quickMutes.has('stream:' + stream)) ||
      seed.kind === 'person' && seed.authors.some(author => quickMutes.has('sender:' + author))
    const muted = quickMuted || preferences.get(id)?.muted
    const items = seed.streams.flatMap(stream => byStream.get(stream)?.map(row => row.item) ?? [])
    const linked = [...new Map(items.map(item => [item.id, item])).values()]
    const needs = linked.filter(item => item.state === 'pending_me')
    const pendingObligations = needs.flatMap(({ id, actionVersion }) => actionVersion ? [{ id, actionVersion }] : [])
    const obligationReplies = submitted ? pendingObligations.flatMap(item => {
      const status = submitted(item)
      return status ? [{ id: item.id, status }] : []
    }) : []
    for (const item of needs) {
      unlinked.delete(item.id)
      if (!muted) visible.add(item.id)
    }
    const signals = { ...seed.signals, needs: needs.length }
    for (const { card, attention, intent } of cards.get(id) ?? []) {
      if (!currentDelivery(deps.sourceService, seed, intent)) continue
      seed.updatedAt = Math.max(seed.updatedAt, intent.updatedAt)
      if (attention === 'needs') {
        if (card.messageId && needs.some(item => item.evidence.some(e => e.kind === 'event' && e.ref === card.messageId))) continue
        if (!muted) extra++
      }
      signals[attention] = (signals[attention] ?? 0) + 1
    }
    const unconfirmed = unconfirmedSends(deps.store, seed, unknown.get('session/' + id) ?? [], deps.clock.now().getTime()).length
    signals.needs += unconfirmed
    if (!muted) extra += unconfirmed
    return {
      ...seed, ...(quickMuted && { quickMuted }), canDeliver: canDeliver(deps.sourceService, seed), signals: muted ? {} : signals,
      ...(pendingObligations.length && { pendingObligations }),
      ...(obligationReplies.length && { obligationReplies }),
      ...(linked.length > 0 && { episodeIds: linked.map(item => item.id), entityKeys: linked.map(item => item.entityKey) }),
      subtitle: needs[0]?.conclusion ?? seed.subtitle,
    }
  })
  return { streams, pending: unlinked.size + visible.size + extra }
}

/** Assistants that came with a pack or with a detected agent, as long as the owner has not changed them. */
function suppliedAssistants(deps: Dependencies, owner: string): Set<string> {
  const presets = deps.store.rawDb.prepare('SELECT id,revision FROM pack_preset_owners WHERE owner=?').all(owner)
    .filter(row => deps.store.harness.specRevisions.latest(owner, String(row.id))?.revision === row.revision)
  const programs = deps.store.context.services.programAssistants?.view().filter(row => !row.edited) ?? []
  return new Set([...presets.map(row => String(row.id)), ...programs.flatMap(row => row.specId ? [row.specId] : [])])
}

export async function sessionDirectory(deps: Dependencies, owner: string) {
  const ledger = await deps.ledger?.read(owner, deps.clock.now())
  const groups = ledger?.groups
  const obligations = [...(groups?.pending_me ?? []), ...(groups?.life ?? []), ...(groups?.waiting_other ?? [])]
  const state = new SessionPreferences(deps.store.rawDb)
  const { streams, pending } = streamAttention(deps, owner, obligations, state)
  const providers: SessionProvider[] = [
    { list: actor => agentSeeds(deps.store.rawDb, deps.harness, actor, pending, suppliedAssistants(deps, actor)) },
    { list: actor => [knowledge(deps, actor)] },
    { list: () => streams },
    { list: actor => applicationSeeds(deps.store.context.services.directoryAppRuntime, actor) },
  ]
  return new SessionDirectory(owner, providers, state)
}
