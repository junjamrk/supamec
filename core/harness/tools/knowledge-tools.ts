import { sessionMemory } from '../../sessions/memory.ts'
import { stricterLevel, type AutonomyLevel } from '../../policy/autonomy.ts'
import type { z } from 'zod'
import type { SensitivityLevel } from '../../chief/tools.ts'
import type { Ref } from '../../domain.ts'
import type { DualBrainKB } from '../../knowledge/dual-brain.ts'
import type { MemoryRouter } from '../../knowledge/memory/router.ts'
import { extractMemoryTrustTags, type MemoryCitation, type TrustTag } from '../../knowledge/trust.ts'
import type { OutboundGate } from '../../outbound/gate.ts'
import { OutboundError, type OutboundIntentRecord } from '../../outbound/intent-types.ts'
import type { FunnelStore } from '../../storage/funnel.ts'
import type { HarnessFacade } from '../facade.ts'
import { maxSensitivityLevel, sensitivityFromTaintTags } from '../schema.ts'
import { harnessCreateDraftSchema, queryKbSchema } from './schemas.ts'
import type { HarnessTool, HarnessToolContext } from './types.ts'

export function createKnowledgeAndDraftTools(
  engine: HarnessFacade,
  opts: {
    dualBrain?: DualBrainKB
    memoryRouter?: MemoryRouter
    outboundGate?: OutboundGate
    funnelStore?: FunnelStore
    streamSensitivity?: (stream: Ref) => SensitivityLevel
  },
): {
  tools: HarnessTool[]
  recordSessionTrustTag: (ctx: HarnessToolContext, tag: TrustTag, citation?: MemoryCitation) => void
} {
  const sessionCitations = new Map<string, Set<TrustTag>>()
  const sessionKnowledgeRevs = new Map<string, Set<string>>()
  const sessionClaimRevs = new Map<string, Set<string>>()
  const sessionKbPageShas = new Map<string, Set<string>>()

  const citationKey = (ctx: HarnessToolContext): string =>
    `${ctx.runId}:${ctx.sessionId ?? '_run'}`

  const addToBucket = (map: Map<string, Set<string>>, key: string, val: string): void => {
    let b = map.get(key)
    if (!b) {
      b = new Set<string>()
      map.set(key, b)
    }
    b.add(val)
  }

  const recordSessionTrustTag = (ctx: HarnessToolContext, tag: TrustTag, citation?: MemoryCitation): void => {
    const key = citationKey(ctx)
    let bucket = sessionCitations.get(key)
    if (!bucket) {
      bucket = new Set<TrustTag>()
      sessionCitations.set(key, bucket)
    }
    bucket.add(tag)
    if (citation) {
      ctx.onMemoryCitation?.(citation)
    }
  }

  const collectAllTrustTags = (
    ctx: HarnessToolContext,
    explicitTags?: readonly TrustTag[],
  ): TrustTag[] => {
    const tags = new Set<TrustTag>([
      ...(explicitTags ?? []),
      ...extractMemoryTrustTags(ctx.memoryCitations ?? []),
      ...(ctx.getCitedMemoryTrustTags?.() ?? []),
      ...(sessionCitations.get(citationKey(ctx)) ?? []),
    ])
    return [...tags].sort()
  }

  const queryKbTool: HarnessTool<z.infer<typeof queryKbSchema>> = {
    name: 'query_kb',
    description: 'Search the DualBrain living knowledge base (enforces Loophole 6 brain isolation and tracks citation trustTags for Loophole 5).',
    inputSchema: queryKbSchema,
    readOnly: true,
    async execute(input, ctx) {
      const memoryRouter = ctx.memoryRouter ?? opts.memoryRouter
      const dualBrain = memoryRouter?.dualBrain ?? ctx.dualBrain ?? opts.dualBrain
      const access = sessionMemory(engine.store, ctx)
      if (!access) return { available: false, citations: [], memoryTrustTags: [] }
      const caller = access.allowPrivate ? 'owner' : 'external'
      const maxSensitivity = access.allowPrivate ? 'l4' : 'normal'
      const key = citationKey(ctx)

      if (memoryRouter) {
        const retrieved = await memoryRouter.retrieve({
          owner: ctx.owner,
          focus: access.focus,
          appliesTo: access.projectSlug ? [access.projectSlug] : undefined,
          query: input.query,
          caller,
          maxSensitivity,
          limit: input.limit ?? 6,
        })
        for (const sec of retrieved.sections) {
          recordSessionTrustTag(ctx, sec.trustTag, {
            trustTag: sec.trustTag,
            sensitivity: sec.sensitivity,
            brain: sec.brain,
            slug: sec.slug,
            sourceRef: sec.sourceRef || `${sec.brain}:${sec.slug}`,
          })
          let rev = `${sec.brain}:${sec.slug}@${sec.updatedAt}`
          if (dualBrain) {
            try {
              const sha = dualBrain.getHeadSha(sec.brain)
              rev = `${sec.brain}:${sec.slug}@${sha}`
              addToBucket(sessionKbPageShas, key, `${sec.brain}:${sec.slug}:${sha}`)
            } catch {
              // ignore unavailable repo head
            }
          }
          addToBucket(sessionKnowledgeRevs, key, rev)
        }
        for (const hit of retrieved.claims) {
          const c = hit.claim
          recordSessionTrustTag(ctx, c.trustTag, {
            trustTag: c.trustTag,
            sensitivity: c.sensitivity,
            brain: c.brain,
            slug: c.claimId,
            sourceRef: c.sourceRef,
          })
          addToBucket(sessionClaimRevs, key, c.claimId)
          addToBucket(sessionKnowledgeRevs, key, `claim:${c.claimId}@${c.tRecordedAt}`)
        }
        return retrieved
      }

      return { available: false, citations: [], memoryTrustTags: [] }
    },
  }

  const createDraftTool: HarnessTool<z.infer<typeof harnessCreateDraftSchema>> = {
    name: 'create_draft',
    description: 'Create an OutboundGate draft from a harness session, propagating cited KB memoryTrustTags (Loophole 5) and enforcing human confirmation.',
    inputSchema: harnessCreateDraftSchema,
    readOnly: false,
    async execute(input, ctx): Promise<{
      ok: true
      intent: OutboundIntentRecord
      memoryTrustTags: TrustTag[]
      requiresApproval: boolean
      autonomy: AutonomyLevel
    }> {
      const gate = ctx.outboundGate ?? opts.outboundGate
      if (!gate) {
        throw new OutboundError(400, 'invalid_state', 'OutboundGate is not configured on harness context')
      }
      const run = engine.store.getRun(ctx.runId)
      if (!run || run.outboxFrozen || run.state === 'stopped') {
        throw new OutboundError(423, 'stopped', `Outbox is frozen for run '${ctx.runId}'`)
      }
      const session = ctx.sessionId ? engine.store.getSession(ctx.sessionId) : null
      const sensFn = ctx.streamSensitivity ?? opts.streamSensitivity
      const streamSens: SensitivityLevel = sensFn ? sensFn(input.target) : 'unknown'
      const sessionSens: SensitivityLevel = session
        ? maxSensitivityLevel(session.maxSensitivity, sensitivityFromTaintTags(session.taintTags))
        : 'normal'
      if (sessionSens === 'normal' && streamSens === 'l4') {
        throw new OutboundError(403, 'p1_manual_only', 'L4 target blocked for normal-sensitivity harness session')
      }
      const provenanceSensitivity = maxSensitivityLevel(streamSens, sessionSens)

      const isAgent = ctx.isAgentTurn === true
      const initiatedBy = isAgent ? 'agent' : 'owner'
      const ownerHasSentToTarget = isAgent ? undefined : input.ownerHasSentToTarget
      const ownerHasPostedInTarget = isAgent ? undefined : input.ownerHasPostedInTarget

      const memoryTrustTags = collectAllTrustTags(ctx, input.memoryTrustTags)
      const scopeKey = input.contextScopeKey ?? input.target
      const store = ctx.funnelStore ?? opts.funnelStore
      const contextRev = store ? store.getContextRev(ctx.owner, scopeKey) : undefined
      const op = input.replyTo
        ? { kind: 'reply' as const, target: input.replyTo, text: input.text }
        : { kind: 'send' as const, text: input.text }

      const key = citationKey(ctx)
      const knowledgeRevisions = [...(sessionKnowledgeRevs.get(key) ?? [])].sort()
      const claimRevisions = [...(sessionClaimRevs.get(key) ?? [])].sort()
      const kbPageShas = [...(sessionKbPageShas.get(key) ?? [])].sort()

      const draftInput = {
        owner: ctx.owner,
        initiatedBy,
        project: input.project ?? 'default',
        sourceRef: input.sourceRef,
        target: input.target,
        targetKind: input.targetKind,
        op,
        knowledgeRevisions,
        ...(claimRevisions.length > 0 ? { claimRevisions } : {}),
        ...(kbPageShas.length > 0 ? { kbPageShas } : {}),
        audience: input.audience,
        grantVersion: 'local-v1',
        provenance: [
          {
            kind: 'conversation' as const,
            ref: input.target,
            sensitivity: provenanceSensitivity,
          },
          ...(session && sessionSens !== 'normal' && streamSens === 'normal'
            ? [{
                kind: 'entity' as const,
                ref: input.sourceRef || `session:${session.sessionId}`,
                sensitivity: sessionSens,
              }]
            : []),
        ],
        actionKind: input.actionKind ?? 'message',
        contextScopeKey: scopeKey,
        ...(contextRev !== undefined ? { contextRev } : {}),
        contactRef: input.contactRef ?? input.target,
        category: input.category ?? 'general',
        // An agent asks at most for approval; an owner request passes through.
        ...(isAgent
          ? { requestedLevel: stricterLevel(input.requestedLevel ?? 'ask', 'ask') }
          : input.requestedLevel !== undefined ? { requestedLevel: input.requestedLevel } : {}),
        ...(memoryTrustTags.length > 0 ? { memoryTrustTags } : {}),
        isChildSession: session ? Boolean(session.parentSessionId) : true,
        ...(ownerHasSentToTarget !== undefined ? { ownerHasSentToTarget } : {}),
        ...(ownerHasPostedInTarget !== undefined ? { ownerHasPostedInTarget } : {}),
      }

      const intent = isAgent
        ? (await gate.executeAutoSend(draftInput)).intent
        : gate.createDraft(draftInput)

      return {
        ok: true,
        intent,
        memoryTrustTags,
        requiresApproval: intent.autonomy !== 'silent_auto',
        autonomy: intent.autonomy ?? 'ask',
      }
    },
  }

  return {
    tools: [queryKbTool as HarnessTool, createDraftTool as HarnessTool],
    recordSessionTrustTag,
  }
}
