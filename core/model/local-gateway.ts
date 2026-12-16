import type {
  ChatModelPort,
  ChatTurnMessage,
  ChatTurnRequest,
  ChatTurnResponse,
  ChatTurnUsage,
  ModelPort,
  StreamChunk,
  ToolCallItem,
  ToolDefinitionSpec,
} from '../ports.ts'
import {
  createModelRouter,
  GatewayBudgetError,
  getSharedDailyBudgetTracker,
  listLiveGatewayModels,
  loadProvidersStore,
  ModelPolicyViolationError,
  ModelRouter,
  pickRoleModel,
  providersStoreSchema,
  readCatalogModelIds,
  readGatewayPid,
  readGatewayRuntimeKey,
  resolveGatewayBaseUrl,
  resolveModelSlug,
  RouterBudgetTracker,
  type BudgetLimits,
  type CustomProviderConfig,
  type GatewayPidInfo,
  type GatewayTelemetry,
  type LogicalRole,
  type ModelBudgetSnapshot,
  type ModelPricing,
  type ModelRouterOptions,
  type ProvidersStoreSnapshot,
  type RoleRouteBinding,
  type RoleRouteTarget,
} from './router.ts'

export type {
  BudgetLimits,
  ChatModelPort,
  ChatTurnMessage,
  ChatTurnRequest,
  ChatTurnResponse,
  ChatTurnUsage,
  CustomProviderConfig,
  GatewayPidInfo,
  GatewayTelemetry,
  LogicalRole,
  ModelBudgetSnapshot,
  ModelPricing,
  ProvidersStoreSnapshot,
  RoleRouteBinding,
  RoleRouteTarget,
  StreamChunk,
  ToolCallItem,
  ToolDefinitionSpec,
}

export {
  createModelRouter,
  GatewayBudgetError,
  getSharedDailyBudgetTracker,
  listLiveGatewayModels,
  loadProvidersStore,
  ModelPolicyViolationError,
  ModelRouter,
  pickRoleModel,
  providersStoreSchema,
  readCatalogModelIds,
  readGatewayPid,
  readGatewayRuntimeKey,
  resolveGatewayBaseUrl,
  resolveModelSlug,
  RouterBudgetTracker,
}

export interface LocalGatewayDiscoveryOptions extends ModelRouterOptions {}

export interface LocalGatewayBundle {
  readonly model: string
  readonly baseUrl: string
  readonly wireApi: 'responses' | 'chat'
  readonly firstParty: boolean
  readonly structured: ModelPort
  readonly chat: ChatModelPort
  readonly router: ModelRouter
  budget(runId?: string): ModelBudgetSnapshot
}

/**
 * Multi-provider adapter bridging `core/` to `local-gateway`, `~/.supamec/providers.json`,
 * `customProviders` (OpenAI / Anthropic / OpenAI-compatible), `fallbacks` failover chains,
 * per-call `request.model` overrides, true incremental SSE `streamTurn`, `firstParty` L4 gate,
 * and daily + per-run token/cost budget circuit-breaking.
 */
export function createLocalGatewayModel(options: LocalGatewayDiscoveryOptions = {}): LocalGatewayBundle {
  const router = createModelRouter(options)
  const chat: ChatModelPort = {
    model: router.model,
    turn: (req: ChatTurnRequest) => router.turn(req),
    streamTurn: (req: ChatTurnRequest) => router.streamTurn(req),
  }

  return {
    model: router.model,
    baseUrl: router.baseUrl,
    wireApi: router.wireApi,
    firstParty: router.firstParty,
    structured: router.structured,
    chat,
    router,
    budget: (runId?: string) => router.budget(runId),
  }
}
