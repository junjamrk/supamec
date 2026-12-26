import { z } from 'zod'
import {
  generateSetupForm,
  sourceDeclarationSchema,
  validateSourceDeclaration,
} from '../../connectors/declarative-source.ts'
import { InboxSourceRuntime, resolveInboxSourceRuntime } from '../../connectors/inbox-runtime.ts'
import { ConnectorSetupError } from '../../connectors/manifest.ts'
import { assertScopedSourceVaultKey } from '../../connectors/network-safety.ts'
import { startLoopbackOAuthFlow } from '../../connectors/oauth-pkce.ts'
import type { McpServerEndpointSpec, McpSourceMapping, SourceDeclaration } from '../../contracts/plan-to-nine.ts'
import { getLaunchAgentStatus, installLaunchAgent, uninstallLaunchAgent } from '../../../launchd/service.ts'
import { reply } from '../contract.ts'
import { readJsonOptional, resolveRequestProvenance, respond, type ApiRouteContext } from '../context.ts'
import { SourceSampleError } from '../../connectors/source-proposals.ts'
import { eraseSourceEvents } from '../../storage/source-erasure.ts'
import { disconnectSource, installSource, listSources } from './sources.contract.ts'

const policyPatchSchema = z.object({
  trusted: z.boolean().optional(),
  localOnly: z.boolean().optional(),
  enabled: z.boolean().optional(),
}).strict()

const historyConsentSchema = z.object({
  decision: z.enum(['approved', 'declined']),
  maxLookbackDays: z.number().int().min(1).max(90).optional(),
  maxItems: z.number().int().min(1).max(10_000).optional(),
}).strict()

const approvalSchema = z.object({
  fields: z.record(z.string(), z.union([z.string().max(8192), z.number(), z.boolean()])).default({}),
  history: z.enum(['approved', 'declined']),
}).strict()

const daemonActionSchema = z.object({
  action: z.enum(['install', 'uninstall', 'status']),
  keepAwake: z.boolean().optional(),
}).strict()

const mcpEndpointSchema = z.union([
  z.object({
    kind: z.literal('stdio'),
    command: z.string().min(1).max(256),
    args: z.array(z.string().max(1024)).max(64).default([]),
    secretEnvVaultKeys: z.record(z.string().min(1).max(128), z.string().min(1).max(256)).optional(),
  }).strict(),
  z.object({
    kind: z.enum(['streamable_http', 'sse']),
    url: z.string().url().max(2048),
    secretHeaderVaultKeys: z.record(z.string().min(1).max(128), z.string().min(1).max(256)).optional(),
    oauthVaultKey: z.string().min(1).max(256).optional(),
  }).strict(),
])

const selectorSchema = z.object({
  path: z.string().min(1).max(128),
  fallback: z.union([z.string(), z.number(), z.boolean()]).optional(),
}).strict()

const mcpMappingSchema = z.object({
  sourceId: z.string().regex(/^[a-z][a-z0-9._-]{1,63}$/u),
  serverId: z.string().min(1).max(120),
  endpoint: mcpEndpointSchema,
  toolName: z.string().min(1).max(128),
  readOnlyToolVerified: z.boolean().default(false),
  staticArguments: z.record(z.string(), z.unknown()).default({}),
  cursorBinding: z.object({
    cursorArgumentName: z.string().min(1).max(64),
    nextCursorResponsePath: z.string().min(1).max(128),
  }).strict().optional(),
  itemsArrayPath: z.string().min(1).max(128),
  itemMapping: z.object({
    id: selectorSchema,
    ref: selectorSchema,
    status: z.object({
      path: z.string().min(1).max(128),
      statusMap: z.record(z.string(), z.enum(['new', 'progress', 'progressed', 'resolved'])).default({}),
      defaultStatus: z.enum(['new', 'progress', 'progressed', 'resolved']).default('new'),
    }).strict(),
    title: selectorSchema.optional(),
    body: selectorSchema.optional(),
    occurredAt: selectorSchema.optional(),
    sessionKey: selectorSchema.optional(),
    counterpart: selectorSchema.optional(),
    crossRefs: selectorSchema.optional(),
  }).strict(),
}).strict()

const declarativeRegisterBodySchema = z.object({
  declaration: sourceDeclarationSchema,
  config: z.record(z.string(), z.unknown()).optional(),
  secrets: z.record(z.string().regex(/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/u), z.string().max(8192)).optional(),
  enabled: z.boolean().optional(),
}).strict()

const mcpDiscoverBodySchema = z.object({
  sourceId: z.string().regex(/^[a-z][a-z0-9._-]{1,63}$/u).optional(),
  endpoint: mcpEndpointSchema,
  allowedDomains: z.array(z.string().min(1).max(256)).max(64).optional(),
}).strict()

const mcpDryRunBodySchema = z.object({
  mapping: mcpMappingSchema,
  allowedDomains: z.array(z.string().min(1).max(256)).max(64).optional(),
  allowEmptySample: z.boolean().optional(),
}).strict()

const mcpRegisterBodySchema = z.object({
  declaration: sourceDeclarationSchema,
  mapping: mcpMappingSchema,
  config: z.record(z.string(), z.unknown()).optional(),
  secrets: z.record(z.string().min(1).max(256), z.string().max(8192)).optional(),
  allowEmptySample: z.boolean().optional(),
}).strict()

const oauthStartBodySchema = z.object({
  clientId: z.string().trim().min(1).max(256).optional(),
  appToken: z.string().trim().min(1).max(2048).optional(),
}).strict()

interface OAuthFlowStatusRecord {
  readonly state: string
  readonly status: 'pending' | 'input_required' | 'connected' | 'failed'
  readonly updatedAtMs: number
  readonly error?: string
  readonly continuation?: unknown
}

function oauthStatusMap(ctx: ApiRouteContext): Map<string, OAuthFlowStatusRecord> {
  const svc = ctx.deps.store.context.services as unknown as Record<string, unknown>
  if (!(svc.oauthFlowStatus instanceof Map)) {
    svc.oauthFlowStatus = new Map<string, OAuthFlowStatusRecord>()
  }
  return svc.oauthFlowStatus as Map<string, OAuthFlowStatusRecord>
}

function buildSourceServices(ctx: ApiRouteContext) {
  const db = ctx.deps.store.rawDb
  const nowMs = () => ctx.deps.clock.now().getTime()
  const runtime = resolveInboxSourceRuntime(
    ctx.deps.store.context.services as unknown as Record<string, unknown>,
    () => new InboxSourceRuntime({
      db,
      owner: ctx.owner,
      vault: ctx.deps.vault,
      loopLedger: ctx.deps.openLoops ?? ctx.deps.store.openLoops,
      nowMs,
    }),
    { ...(ctx.deps.vault ? { vault: ctx.deps.vault } : {}) },
  )
  return {
    runtime,
    registry: runtime.registry,
    inbox: runtime.inbox,
    timers: runtime.timers,
    matterLedger: runtime.matterLedger,
    bridge: runtime.bridge,
    mcpService: runtime.mcpService,
    genericDrivers: runtime.genericDrivers,
    decisionLog: runtime.decisionLog,
  }
}

function validateScopedSecretEntries(
  sourceId: string,
  declaration: SourceDeclaration,
  rawSecrets?: Record<string, string>,
): Record<string, string> | undefined {
  if (!rawSecrets || Object.keys(rawSecrets).length === 0) return undefined
  const allowedFieldKeys = new Set(
    declaration.configFields.filter(f => f.secret || f.kind === 'secret').map(f => f.key),
  )
  const scoped: Record<string, string> = {}
  for (const [key, val] of Object.entries(rawSecrets)) {
    if (key.includes('/')) {
      const verified = assertScopedSourceVaultKey(sourceId, key)
      scoped[verified] = val
    } else {
      if (allowedFieldKeys.size > 0 && !allowedFieldKeys.has(key)) {
        throw new Error(`Undeclared secret field '${key}' for source '${sourceId}'`)
      }
      const verified = assertScopedSourceVaultKey(sourceId, `source/${sourceId}/${key}`)
      scoped[verified] = val
    }
  }
  return scoped
}

export async function handleSources(ctx: ApiRouteContext): Promise<boolean> {
  const { req, res, path, url, auth, deps, owner, nowMs } = ctx
  const service = deps.sourceService
  const provenance = resolveRequestProvenance(req, auth)
  if (!auth.isOwnerToken || auth.owner !== owner || provenance.untrusted) {
    respond(res, 403, { error: 'Trusted owner token required', code: 'owner_token_required' })
    return true
  }

  // Track B5 / F1-F8 extended declarative, MCP, policy, history-budget, decision-log & daemon endpoints.
  try {
    if (path.length === 4 && path[3] === 'declarations' && req.method === 'GET') {
      const { registry } = buildSourceServices(ctx)
      const builtin = (service?.listDeclarations() ?? []).map(decl => ({
        ...decl,
        form: generateSetupForm(decl),
      }))
      const registered = registry.list(owner).map(item => ({
        ...item.declaration,
        trusted: item.trusted,
        localOnly: item.localOnly,
        enabled: item.enabled,
        proposed: item.proposed,
        ...(item.proposed && item.sampleVerification ? { lastFailure: item.sampleVerification.failureReason } : {}),
        historyConsentStatus: item.historyConsentStatus,
        historyBudget: item.historyBudget,
        sampleVerification: item.sampleVerification,
        form: generateSetupForm(item.declaration),
      }))
      respond(res, 200, { builtin, registered })
      return true
    }

    if (path.length === 4 && path[3] === 'declarative' && req.method === 'POST') {
      const parsed = declarativeRegisterBodySchema.safeParse(await readJsonOptional(req) ?? {})
      if (!parsed.success) {
        respond(res, 400, { error: 'Invalid declarative source payload' })
        return true
      }
      // Security #12: Never accept caller-supplied origin:'builtin' or reserved built-in source IDs via API!
      if (parsed.data.declaration.origin === 'builtin' || service?.getDeclaration(parsed.data.declaration.id)) {
        respond(res, 400, { error: `Source ID/origin '${parsed.data.declaration.id}' is reserved for built-in sources` })
        return true
      }
      const { registry } = buildSourceServices(ctx)
      const coercedOrigin = parsed.data.declaration.origin === 'app' ? 'app' : 'generic'
      const validated = validateSourceDeclaration({ ...parsed.data.declaration, origin: coercedOrigin, trusted: false })
      // Validate secrets belong only to declared secret fields of this source.
      const allowedSecretKeys = new Set(
        validated.configFields.filter(f => f.secret || f.kind === 'secret').map(f => f.key),
      )
      if (parsed.data.secrets) {
        for (const k of Object.keys(parsed.data.secrets)) {
          if (!allowedSecretKeys.has(k)) {
            respond(res, 400, { error: `Undeclared secret field '${k}'` })
            return true
          }
        }
      }
      const registered = registry.register({
        owner,
        declaration: validated,
        config: parsed.data.config,
        secrets: parsed.data.secrets,
        vault: deps.vault,
        enabled: parsed.data.enabled ?? true,
        nowMs,
      })
      respond(res, 200, { source: registered, form: generateSetupForm(registered.declaration) })
      return true
    }

    if (path.length === 5 && path[3] === 'mcp' && req.method === 'POST') {
      const { mcpService } = buildSourceServices(ctx)
      const rawBody = await readJsonOptional(req) ?? {}
      if (path[4] === 'discover') {
        const parsed = mcpDiscoverBodySchema.safeParse(rawBody)
        if (!parsed.success) {
          respond(res, 400, { error: 'Invalid MCP discover payload' })
          return true
        }
        const tools = await mcpService.discoverReadOnlyTools(parsed.data.endpoint as McpServerEndpointSpec, {
          sourceId: parsed.data.sourceId,
          allowedDomains: parsed.data.allowedDomains,
        })
        respond(res, 200, { tools })
        return true
      }
      if (path[4] === 'dry-run') {
        const parsed = mcpDryRunBodySchema.safeParse(rawBody)
        if (!parsed.success) {
          respond(res, 400, { error: 'Invalid MCP dry-run mapping payload' })
          return true
        }
        const result = await mcpService.dryRunVerify(parsed.data.mapping as McpSourceMapping, {
          allowedDomains: parsed.data.allowedDomains,
          allowEmptySample: parsed.data.allowEmptySample,
        })
        respond(res, result.verification.schemaValid ? 200 : 422, result)
        return true
      }
      if (path[4] === 'register') {
        const parsed = mcpRegisterBodySchema.safeParse(rawBody)
        if (!parsed.success) {
          respond(res, 400, { error: 'Invalid MCP register payload' })
          return true
        }
        if (parsed.data.declaration.origin === 'builtin' || service?.getDeclaration(parsed.data.declaration.id)) {
          respond(res, 400, { error: `Source ID/origin '${parsed.data.declaration.id}' is reserved for built-in sources` })
          return true
        }
        const decl = validateSourceDeclaration({ ...parsed.data.declaration, origin: 'mcp', trusted: false })
        const scopedSecrets = validateScopedSecretEntries(decl.id, decl, parsed.data.secrets)
        const result = await mcpService.registerSource({
          owner,
          declaration: decl,
          mapping: parsed.data.mapping as McpSourceMapping,
          config: parsed.data.config,
          secrets: scopedSecrets,
          allowEmptySample: parsed.data.allowEmptySample,
        })
        respond(res, 200, result)
        return true
      }
    }

    if (path.length === 5 && path[3] === 'decisions' && path[4] === 'weekly' && req.method === 'GET') {
      const { decisionLog } = buildSourceServices(ctx)
      const days = Math.max(1, Math.min(90, Number(url.searchParams.get('days') ?? 7) || 7))
      const periodEndMs = nowMs
      const periodStartMs = nowMs - days * 86_400_000
      respond(res, 200, decisionLog.buildWeeklyReport(owner, periodStartMs, periodEndMs))
      return true
    }

    if (path.length === 4 && path[3] === 'daemon') {
      const stateDir = deps.paths?.stateDir ?? process.env.MEC_STATE_DIR ?? `${process.env.HOME ?? ''}/.mec`
      const repoRoot = deps.workspaceRoot ?? process.cwd()
      if (req.method === 'GET') {
        respond(res, 200, await getLaunchAgentStatus())
        return true
      }
      if (req.method === 'POST') {
        const parsed = daemonActionSchema.safeParse(await readJsonOptional(req) ?? {})
        if (!parsed.success) {
          respond(res, 400, { error: 'Invalid daemon operation' })
          return true
        }
        if (parsed.data.action === 'install') {
          respond(res, 200, await installLaunchAgent({
            repoRoot, stateDir, keepAwake: parsed.data.keepAwake, observeOnly: deps.outboundGate?.observeLocked,
          }))
        } else if (parsed.data.action === 'uninstall') {
          respond(res, 200, await uninstallLaunchAgent())
        } else {
          respond(res, 200, await getLaunchAgentStatus())
        }
        return true
      }
    }

    if (path.length === 5 && path[3] && (path[4] === 'approve' || path[4] === 'dismiss') && req.method === 'POST') {
      const { runtime, registry } = buildSourceServices(ctx)
      if (!registry.get(owner, path[3])?.proposed) {
        respond(res, 404, { error: 'Unknown proposal' })
        return true
      }
      if (path[4] === 'dismiss') {
        registry.remove(owner, path[3], deps.vault)
        respond(res, 200, { ok: true })
        return true
      }
      const parsed = approvalSchema.safeParse(await readJsonOptional(req) ?? {})
      if (!parsed.success) {
        respond(res, 400, { error: 'Invalid approval payload' })
        return true
      }
      try {
        const source = await runtime.approvals.approve(owner, path[3], parsed.data)
        // The first read should not wait for the next poll.
        if (source.declaration.transport !== 'webhook') void runtime.renewSourceSubscription(path[3], nowMs).catch(() => undefined)
        respond(res, 200, { source })
      } catch (error) {
        if (!(error instanceof SourceSampleError)) throw error
        respond(res, 422, { error: error.message, code: 'source_sample_failed' })
      }
      return true
    }

    if (path.length === 4 && path[3] && req.method === 'DELETE') {
      const { registry } = buildSourceServices(ctx)
      const source = registry.get(owner, path[3])
      if (!source || source.declaration.origin === 'builtin') {
        respond(res, 404, { error: 'Unknown declared source' })
        return true
      }
      const { sourceId } = source
      const { store } = deps
      // Whatever is still being fetched finds no source to file its items under.
      registry.transaction(() => {
        eraseSourceEvents(store.rawDb, null, { owner, sourceId, loops: store.openLoops, facts: store.claims, outbound: store.outbound })
        registry.remove(owner, sourceId, deps.vault)
      })
      respond(res, 200, { ok: true })
      return true
    }

    if (path.length === 5 && path[3] && path[4] === 'policy' && req.method === 'PATCH') {
      const parsed = policyPatchSchema.safeParse(await readJsonOptional(req) ?? {})
      if (!parsed.success) {
        respond(res, 400, { error: 'Invalid source policy patch' })
        return true
      }
      const { registry } = buildSourceServices(ctx)
      const updated = registry.updatePolicy(owner, path[3], parsed.data, nowMs)
      if (!updated) {
        respond(res, 404, { error: 'Unknown declared source' })
        return true
      }
      // What waited because it could not leave this Mac may be read now.
      if (parsed.data.localOnly === false) deps.store.context.services.resumeReading()
      respond(res, 200, { source: updated })
      return true
    }

    if (path.length === 5 && path[3] && path[4] === 'history-budget' && req.method === 'GET') {
      const limits = deps.store.context.services.usage?.limits
      const declared = buildSourceServices(ctx).registry.get(owner, path[3])?.historyBudget
        ?? service?.getDeclaration(path[3])?.initialHistoryBudget
      const estimatedItemCount = Math.max(0, Number(url.searchParams.get('estimatedItems') ?? declared?.maxItems ?? 100) || 100)
      const requestedLookbackDays = Number(url.searchParams.get('lookbackDays') ?? 14) || 14
      const preview = limits
        ? limits.estimateHistoryBackfill({
            sourceId: path[3],
            estimatedItemCount,
            requestedLookbackDays,
            activePool: deps.store.context.services.readingModels?.pool(),
          })
        : {
            sourceId: path[3],
            estimatedTotalItems: estimatedItemCount,
            boundedItems: Math.min(estimatedItemCount, 500),
            lookbackDays: Math.min(requestedLookbackDays, 14),
            estimatedEventCost: Math.ceil(Math.min(estimatedItemCount, 500) / 10),
            remainingHistoryBudget: 200,
            percentOfHistoryBudget: Math.min(100, Math.round((Math.ceil(Math.min(estimatedItemCount, 500) / 10) / 200) * 100)),
            exceedsBudget: false,
            requiresOwnerApproval: true as const,
          }
      respond(res, 200, preview)
      return true
    }

    if (path.length === 5 && path[3] && path[4] === 'history-consent' && req.method === 'POST') {
      const parsed = historyConsentSchema.safeParse(await readJsonOptional(req) ?? {})
      if (!parsed.success) {
        respond(res, 400, { error: 'Invalid history consent payload' })
        return true
      }
      const { registry } = buildSourceServices(ctx)
      const existing = registry.get(owner, path[3])
      const budget = parsed.data.decision === 'approved'
        ? {
            maxLookbackDays: parsed.data.maxLookbackDays ?? existing?.historyBudget?.maxLookbackDays ?? 14,
            maxItems: parsed.data.maxItems ?? existing?.historyBudget?.maxItems ?? 500,
            estimatedEventQuotaCost: Math.ceil((parsed.data.maxItems ?? existing?.historyBudget?.maxItems ?? 500) / 10),
            requiresExplicitOwnerConsent: true,
          }
        : undefined
      const updated = registry.recordHistoryConsent(owner, path[3], parsed.data.decision, budget, nowMs)
      if (!updated) {
        respond(res, 404, { error: 'Unknown declared source' })
        return true
      }
      if (parsed.data.decision === 'approved') {
        // Trigger bounded backfill on already-connected sources (push/poll/declared) when consent transitions to approved (#137).
        if (updated.declaration.transport === 'builtin_connector') {
          void service?.triggerHistoryBackfill(path[3]).catch(() => undefined)
        } else {
          void buildSourceServices(ctx).runtime.renewSourceSubscription(path[3], nowMs).catch(() => undefined)
        }
      }
      respond(res, 200, { source: updated })
      return true
    }

    if (path.length === 6 && path[3] && path[4] === 'oauth' && path[5] === 'status' && req.method === 'GET') {
      const status = oauthStatusMap(ctx).get(`${owner}:${path[3]}`)
      respond(res, 200, status ?? { status: 'idle' })
      return true
    }

    if (path.length === 6 && path[3] && path[4] === 'oauth' && path[5] === 'start' && req.method === 'POST') {
      const parsed = oauthStartBodySchema.safeParse(await readJsonOptional(req) ?? {})
      if (!parsed.success) {
        respond(res, 400, { error: 'Invalid OAuth start payload' })
        return true
      }
      const sourceId = path[3]
      const { registry } = buildSourceServices(ctx)
      const sourceDecl = registry.get(owner, sourceId)?.declaration ?? service?.getDeclaration(sourceId)
      const oauthField = sourceDecl?.configFields.find(f => f.kind === 'oauth2_pkce' && f.oauth2)
      if (!oauthField?.oauth2) {
        respond(res, 400, { error: 'Source does not declare OAuth2 PKCE metadata' })
        return true
      }
      const statusStore = oauthStatusMap(ctx)
      const statusKey = `${owner}:${sourceId}`
      let installResultState: 'connected' | 'input_required' = 'connected'
      let installContinuation: unknown
      const flow = await startLoopbackOAuthFlow({
        sourceId,
        metadata: oauthField.oauth2,
        clientId: parsed.data.clientId,
        vault: deps.vault,
        nowMs: () => deps.clock.now().getTime(),
        onTokensPersisted: async (tokens) => {
          // If this OAuth source is a built-in SourceAdapter (e.g., Slack), complete adapter installation truthfully (#17/#19).
          if (service && service.getDeclaration(sourceId)) {
            const installInput: Record<string, unknown> = {
              oauthAccessToken: tokens.accessToken,
              ...(parsed.data.appToken ? { appToken: parsed.data.appToken } : {}),
            }
            const resInstall = await service.install(sourceId, installInput)
            if (resInstall.result.state === 'connected') {
              installResultState = 'connected'
              installContinuation = undefined
              return { state: 'connected' }
            }
            if (resInstall.result.state === 'input_required') {
              installResultState = 'input_required'
              installContinuation = resInstall.result
              return { state: 'input_required' }
            }
            throw new Error(`OAuth completed but adapter '${sourceId}' installation did not connect`)
          }
          return { state: 'connected' }
        },
      })
      statusStore.set(statusKey, { state: flow.state, status: 'pending', updatedAtMs: nowMs })
      void flow.waitForTokens().then(
        () => {
          statusStore.set(statusKey, {
            state: flow.state,
            status: installResultState,
            updatedAtMs: deps.clock.now().getTime(),
            ...(installContinuation !== undefined ? { continuation: installContinuation } : {}),
          })
        },
        (err) => {
          statusStore.set(statusKey, {
            state: flow.state,
            status: 'failed',
            updatedAtMs: deps.clock.now().getTime(),
            error: err instanceof Error ? err.message : String(err),
          })
        },
      )
      respond(res, 200, {
        authorizationUrl: flow.authorizationUrl,
        redirectUri: flow.redirectUri,
        state: flow.state,
        statusEndpoint: `/api/sources/${encodeURIComponent(sourceId)}/oauth/status`,
      })
      return true
    }

    if (path.length === 5 && path[3] && path[4] === 'poll' && req.method === 'POST') {
      const { runtime, registry, mcpService, genericDrivers } = buildSourceServices(ctx)
      const reg = registry.get(owner, path[3])
      if (!reg) {
        respond(res, 404, { error: 'Unknown declared source' })
        return true
      }
      if (reg.declaration.transport === 'mcp_readonly_tool') {
        const resPoll = await mcpService.pollSource(owner, path[3])
        respond(res, 200, resPoll)
      } else if (reg.declaration.transport === 'http_poll') {
        const resPoll = await genericDrivers.pollHttpSource(owner, path[3])
        respond(res, 200, resPoll)
      } else if (reg.declaration.transport === 'local_file') {
        const resPoll = genericDrivers.readLocalFileSource(owner, path[3])
        respond(res, 200, resPoll)
      } else if (reg.declaration.transport === 'cron_synthetic') {
        const resPoll = genericDrivers.tickCronSource(owner, path[3], nowMs)
        respond(res, 200, resPoll)
      } else {
        respond(res, 400, { error: 'Source transport does not support manual polling' })
      }
      return true
    }

    // Standard contracted source adapter routes (`sources.contract.ts`).
    if (!service) {
      respond(res, 503, { error: 'Source installation is unavailable on this host' })
      return true
    }
    if (path.length === 3 && req.method === 'GET') {
      reply(res, listSources, { items: service.list() })
    } else if (path.length === 5 && path[3] && req.method === 'POST' && path[4] === 'install') {
      const installRes = await service.install(path[3], await readJsonOptional(req) ?? {})
      if (installRes.result.state === 'connected') {
        const key = `${owner}:${path[3]}`
        const existingOAuth = oauthStatusMap(ctx).get(key)
        if (existingOAuth) {
          oauthStatusMap(ctx).set(key, { state: existingOAuth.state, status: 'connected', updatedAtMs: deps.clock.now().getTime() })
        }
      }
      reply(res, installSource, installRes)
    } else if (path.length === 5 && path[3] && req.method === 'POST' && path[4] === 'disconnect') {
      reply(res, disconnectSource, await service.disconnect(path[3]))
    } else {
      respond(res, 404, { error: 'Unknown source operation' })
    }
  } catch (error) {
    if (error instanceof ConnectorSetupError) {
      respond(res, error.status, { error: error.message })
      return true
    }
    if (error instanceof Error && (
      error.message.includes('required') ||
      error.message.includes('Invalid') ||
      error.message.includes('verification failed') ||
      error.message.includes('allowedDomains') ||
      error.message.includes('outside scoped namespace') ||
      error.message.includes('protected host location') ||
      error.message.includes('private, loopback, or metadata') ||
      error.message.includes('Undeclared secret field')
    )) {
      respond(res, 400, { error: error.message })
      return true
    }
    throw error
  }
  return true
}
