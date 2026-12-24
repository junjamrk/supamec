import { resolveEffectiveMemoryScope, type AgentSpec } from '../harness/agent-spec.ts'
import { chiefSpecId, isChiefSpec } from '../harness/chief-spec.ts'
import { maxSensitivityLevel, type HarnessSession } from '../harness/schema.ts'
import type { HarnessStore } from '../harness/store.ts'
import type { ModelRouter } from '../model/router.ts'
import type { ChatModelPort, ChatTurnRequest } from '../ports.ts'
import { agentReadCeiling } from '../reading/read-ceiling.ts'
import type { ChiefToolContext, SensitivityLevel } from './tools.ts'

export class ChiefSpecError extends Error {
  readonly status: number

  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}

export type ChiefDispatch =
  | { kind: 'model'; spec: AgentSpec | null; model: string; port: ChatModelPort; firstParty?: boolean }
  | { kind: 'acp'; spec: AgentSpec; model: string; firstParty: false }

export function chiefProviderModel(runtimeId: string, model: string): string {
  if (!runtimeId.startsWith('provider:')) return model
  const id = runtimeId.slice('provider:'.length)
  if (!id || id.includes(':')) throw new ChiefSpecError(409, 'Invalid Chief provider')
  return `${id}:${model}`
}

export function resolveChiefDispatch(params: {
  store: HarnessStore
  owner: string
  session: HarnessSession | null
  port: ChatModelPort & { firstParty?: boolean; isFirstPartyForModel?(model: string): boolean }
  configuredOwner?: string
  router?: ModelRouter
  requestedModel?: string
}): ChiefDispatch {
  const { store, owner, session, port, router } = params
  const specId = chiefSpecId(owner)
  if ((params.configuredOwner && params.configuredOwner !== owner)
    || (session && (session.kind !== 'chief' || store.getRun(session.runId)?.owner !== owner))) {
    throw new ChiefSpecError(404, 'Chief session unavailable')
  }
  const live = store.getAgentSpec(specId, { includeDeleted: true })
  if (!live && !params.configuredOwner && !session?.agentSpecId) {
    return { kind: 'model', port, spec: null, model: params.requestedModel?.trim() || port.model, firstParty: port.firstParty }
  }
  if (!live || live.owner !== owner || live.deletedAt != null || !live.enabled) {
    throw new ChiefSpecError(409, 'Chief is unavailable or disabled')
  }
  let spec = live
  if (session) {
    if (session.agentSpecId !== specId || session.state === 'stopped') {
      throw new ChiefSpecError(409, 'Start a new Chief session')
    }
    try {
      const pinned = store.executionSpec(session)
      if (!pinned || pinned.owner !== owner || pinned.specId !== specId) throw new Error('Invalid Chief revision')
      spec = pinned
    } catch {
      throw new ChiefSpecError(409, 'Chief permissions changed. Start a new session')
    }
  }
  const model = spec.model.trim()
  if (spec.runtimeId.startsWith('acp:')) {
    if (spec.command || spec.args?.length) throw new ChiefSpecError(409, 'Use a registered ACP agent without command overrides')
    return { kind: 'acp', model, spec, firstParty: false }
  }
  if (!model) throw new ChiefSpecError(503, 'Choose a model provider or ACP agent in Chief settings')
  const provider = spec.runtimeId.startsWith('provider:')
  if (spec.runtimeId !== 'internal' && !(provider && router)) {
    throw new ChiefSpecError(409, 'Unknown Chief runtime')
  }
  const target = chiefProviderModel(spec.runtimeId, model)
  try {
    if (provider && router) {
      const firstParty = router.resolveRouteChain(target, 'normal')[0]?.firstParty === true
      return { kind: 'model', port: router, spec, model: target, firstParty }
    }
    const firstParty = port.isFirstPartyForModel?.(target) ?? (port.firstParty === true && target === port.model)
    return { kind: 'model', port, spec, model: target, firstParty }
  } catch {
    throw new ChiefSpecError(409, 'Chief model provider is unavailable')
  }
}

export function scopeChiefContext(
  ctx: Omit<ChiefToolContext, 'onCitation' | 'onDraftCreated'>,
  spec: AgentSpec | null,
  firstPartyModel: boolean,
) {
  if (!spec) return { baseCtx: ctx, noBrain: false }
  const scope = resolveEffectiveMemoryScope(spec.memoryScope, { isExternal: !firstPartyModel })
  const noBrain = scope.scope === 'none' || scope.scope === 'run'
  const loader = ctx.skillLoader
  const hasExplicitSkillAllowlist = isChiefSpec(spec)
    ? (ctx.store?.harness?.hasConfiguredAgentSkills?.(spec.specId) ?? false)
    : true
  const skills = hasExplicitSkillAllowlist ? new Set(spec.skills) : null
  const baseCtx: typeof ctx = {
    ...ctx,
    firstPartyModel,
    maxSensitivity: firstPartyModel && spec.maxSensitivity === 'l4' && scope.scope === 'owner'
      ? ctx.maxSensitivity : 'normal',
    ...(noBrain ? { memoryRouter: undefined, dualBrain: undefined, dreamEngine: undefined } : {}),
    ...(scope.projectSlug ? { appliesTo: [scope.projectSlug] } : {}),
    skillLoader: loader && (skills === null
      ? loader
      : {
          formatSkillIndexPrompt: loader.formatSkillIndexPrompt ? () => loader.formatSkillIndexPrompt!([...skills]) : undefined,
          listSkills: async () => (await loader.listSkills?.() ?? []).filter(s => skills.has(s.name)),
          readSkill: name => skills.has(name) ? loader.readSkill?.(name) ?? loader.getSkill?.(name) ?? null : null,
        }),
  }
  return { baseCtx, noBrain }
}

/**
 * How private the chats may be that a chief on a connected agent reads: as private as a reader's on the same agent.
 * Only the owner's own turns and Core's follow-ups to them read chats. Memory keeps its own, lower limit.
 */
export function chiefChatCeiling(
  ctx: Pick<ChiefToolContext, 'store' | 'origin' | 'maxSensitivity'>, runtimeId: string,
): SensitivityLevel {
  if (ctx.maxSensitivity === 'normal' || (ctx.origin !== 'owner_local' && ctx.origin !== 'system_observation')) return 'normal'
  return agentReadCeiling(ctx.store.context.services.connections, runtimeId)
}

/** Told to the chief so that it says a chat is withheld instead of answering as if it were empty. */
export function chatNotice(ceiling: SensitivityLevel, selected: SensitivityLevel | undefined): string {
  if (selected === 'l4') {
    return '[Chats]\nThe owner keeps the source of the selected chat on this Mac, so its text is withheld from you. If asked about it, say exactly that.'
  }
  return ceiling === 'normal'
    ? '[Chats]\nThe owner has not enabled this agent to read chats, so chat text is withheld from you. If asked about a chat, say that you cannot read it and that the owner can enable this agent under Connections. Never answer as if there were no messages.'
    : ''
}

/**
 * An agent keeps its own record of the conversation, so an earlier answer may still quote what the owner has since
 * corrected, forgotten or paused.
 */
export function memoryNotice(paused: boolean): string {
  return paused
    ? '[Memory]\nThe owner paused memory: nothing is read from it or written to it now. Do not answer from what earlier turns of this conversation quoted from memory. If asked for something that needs it, say that memory is paused.'
    : '[Memory]\nMemory is what this turn supplies and what the memory tools return now. Earlier answers here may quote something the owner has since corrected or forgotten; do not repeat it from there.'
}

export function bindChiefModel(
  dispatch: ChiefDispatch,
  checkAccess: () => ChatTurnRequest['sensitivity'],
): ChiefDispatch {
  if (dispatch.kind !== 'model' || !dispatch.spec) return dispatch
  const { port, model, spec } = dispatch
  const prepare = (request: ChatTurnRequest): ChatTurnRequest => ({
    ...request, model, sensitivity: maxSensitivityLevel(request.sensitivity, checkAccess()),
    ...(spec.effort ? { effort: spec.effort } : {}),
  })
  return {
    ...dispatch,
    port: {
      model,
      turn: request => port.turn(prepare(request)),
      ...(port.streamTurn ? { streamTurn: (request: ChatTurnRequest) => port.streamTurn!(prepare(request)) } : {}),
    },
  }
}
