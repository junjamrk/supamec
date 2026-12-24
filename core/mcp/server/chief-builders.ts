import { ownerActionSchema } from '../../connectors/declarative-source-schema.ts'
import { DeclarativeSourceRegistry } from '../../connectors/declarative-source.ts'
import { proposalReply } from '../../connectors/mcp-source.ts'
import { proposeSource } from '../../connectors/source-proposals.ts'
import { createHash } from 'node:crypto'
import { z } from 'zod'
import type { ChiefToolContext, McpShapeTool } from '../../chief/tools.ts'
import type {
  DirectoryAppManifest,
  McpSourceMapping,
  SourceDeclaration,
  SourceItemLifecycleStatus,
} from '../../contracts/plan-to-nine.ts'
import type { Ref } from '../../domain.ts'
import { isSensitivityPermitted } from '../../harness/schema.ts'
import { TaskLines } from '../../storage/task-lines.ts'
import type { SensitivityLevel } from '../../tools/registry.ts'

function hasTable(ctx: ChiefToolContext, tableName: string): boolean {
  try {
    const row = ctx.store.rawDb
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?")
      .get(tableName)
    return Boolean(row)
  } catch {
    return false
  }
}

function parseStringArrayJson(raw: unknown): string[] {
  if (typeof raw !== 'string' || !raw.trim()) return []
  try {
    const parsed: unknown = JSON.parse(raw)
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : []
  } catch {
    return []
  }
}

function isStreamVisible(
  ctx: ChiefToolContext,
  streamId: string | null | undefined,
  excluded: ReadonlySet<string>,
  maxSens: SensitivityLevel,
): boolean {
  if (!streamId) return true
  if (excluded.has(streamId)) return false
  if (ctx.streamSensitivity) {
    const sens = ctx.streamSensitivity(streamId as Ref)
    if (!isSensitivityPermitted(sens, maxSens)) return false
  }
  return true
}

function collectVisibleLines(
  ctx: ChiefToolContext,
): Array<{ from: string; to: string; kind: string; origin: string; scheduledAt?: string }> {
  const combined = new Map<string, { from: string; to: string; kind: string; origin: string; scheduledAt?: string }>()
  if (hasTable(ctx, 'task_lines')) {
    for (const l of new TaskLines(ctx.store.rawDb, ctx.owner).list()) {
      if (l.origin === 'removed') continue
      combined.set(`${l.from}\0${l.to}\0${l.kind}`, {
        from: l.from, to: l.to, kind: l.kind, origin: l.origin,
        ...(l.scheduledAt ? { scheduledAt: l.scheduledAt } : {}),
      })
    }
  }
  if (hasTable(ctx, 'matter_relations')) {
    const relRows = ctx.store.rawDb.prepare(
      "SELECT from_matter_id, to_matter_id, kind, origin FROM matter_relations WHERE owner=? AND origin != 'removed'",
    ).all(ctx.owner) as Array<{ from_matter_id: string; to_matter_id: string; kind: string; origin: string }>
    for (const r of relRows) {
      combined.set(`${r.from_matter_id}\0${r.to_matter_id}\0${r.kind}`, {
        from: r.from_matter_id, to: r.to_matter_id, kind: r.kind, origin: r.origin,
      })
    }
  }
  return [...combined.values()]
}

function loadMatterVisibility(ctx: ChiefToolContext): {
  allRows: Array<Record<string, unknown>>
  visibleIds: Set<string>
  hiddenIds: Set<string>
  activeIds: Set<string>
} {
  const maxSens: SensitivityLevel = ctx.maxSensitivity ?? 'normal'
  const excluded = new Set<string>((ctx.excludedStreams?.() ?? []).map(String))
  const hiddenSituationIds = new Set<string>()
  if (hasTable(ctx, 'situations')) {
    const sitRows = ctx.store.rawDb.prepare(
      'SELECT situation_id, brain, max_sensitivity FROM situations WHERE owner=?',
    ).all(ctx.owner) as Array<{ situation_id: string; brain: string; max_sensitivity: SensitivityLevel }>
    for (const s of sitRows) {
      if (!isSensitivityPermitted(s.max_sensitivity, maxSens) || (s.brain === 'private' && maxSens !== 'l4')) {
        hiddenSituationIds.add(s.situation_id)
      }
    }
    if (hasTable(ctx, 'situation_episodes')) {
      const epRows = ctx.store.rawDb.prepare(
        'SELECT situation_id, stream_id, sensitivity FROM situation_episodes WHERE owner=? AND situation_id IS NOT NULL',
      ).all(ctx.owner) as Array<{ situation_id: string; stream_id: string; sensitivity: SensitivityLevel }>
      for (const ep of epRows) {
        if (!isSensitivityPermitted(ep.sensitivity, maxSens) || !isStreamVisible(ctx, ep.stream_id, excluded, maxSens)) {
          hiddenSituationIds.add(ep.situation_id)
        }
      }
    }
  }
  const allRows = hasTable(ctx, 'matters')
    ? (ctx.store.rawDb.prepare(
        'SELECT * FROM matters WHERE owner=? ORDER BY updated_at_ms DESC',
      ).all(ctx.owner) as Array<Record<string, unknown>>)
    : []
  const visibleIds = new Set<string>()
  const hiddenIds = new Set<string>()
  const activeIds = new Set<string>()
  for (const r of allRows) {
    const id = String(r.matter_id ?? '')
    if (!id) continue
    const status = String(r.status ?? 'pending_owner')
    if (!['resolved', 'cancelled', 'ignored'].includes(status)) activeIds.add(id)
    const clueFrameId = typeof r.clue_frame_id === 'string' ? r.clue_frame_id : null
    const category = String(r.category ?? 'work')
    const streams = [
      ...(typeof r.primary_session_id === 'string' ? [r.primary_session_id] : []),
      ...parseStringArrayJson(r.session_ids_json),
    ]
    const blockedByPrivate = category === 'life' && maxSens !== 'l4'
    const blockedBySit = Boolean(clueFrameId && hiddenSituationIds.has(clueFrameId))
    const blockedByStream = streams.some(s => !isStreamVisible(ctx, s, excluded, maxSens))
    if (blockedByPrivate || blockedBySit || blockedByStream) {
      hiddenIds.add(id)
    } else {
      visibleIds.add(id)
    }
  }
  return { allRows, visibleIds, hiddenIds, activeIds }
}

const appTabProposalSchema = z.object({
  id: z.string().trim().regex(/^[a-z0-9][a-z0-9_-]{0,47}$/u),
  title: z.string().trim().min(1).max(80),
  entryPath: z.string().trim().min(1).max(200).refine(p => !p.startsWith('/') && !p.includes('..')),
  icon: z.string().trim().max(40).optional(),
  default: z.boolean().optional(),
}).strict()

const appActionProposalSchema = z.object({
  id: z.string().trim().regex(/^[a-z0-9][a-z0-9_-]{0,47}$/u),
  title: z.string().trim().min(1).max(80),
  description: z.string().trim().min(1).max(400),
  kind: z.enum(['read', 'local_state', 'outbound_send', 'external_write', 'financial_order']),
  defaultAutonomy: z.enum(['observe', 'draft', 'ask', 'auto_undo', 'silent_auto']).default('ask'),
  monetary: z.object({
    risk: z.enum(['normal', 'money', 'paper_trade']).optional(),
    involvesMoney: z.boolean(),
    tradingMode: z.enum(['none', 'paper_simulation', 'live_ask_every_time']).default('none'),
    currency: z.string().trim().max(12).optional(),
    maxAmountPerAction: z.number().nonnegative().optional(),
    maxDailyAmount: z.number().nonnegative().optional(),
  }).strict().default({ involvesMoney: false, tradingMode: 'none' }),
  inputJsonSchema: z.record(z.unknown()).default({ type: 'object', properties: {} }),
  exposeToChief: z.boolean().default(true),
}).strict()

const appPermissionProposalSchema = z.object({
  egressDomains: z.array(z.string().trim().min(1).max(255)).max(32).default([]),
  sourceIdsReadOnly: z.array(z.string().trim().min(1).max(120)).max(32).default([]),
  accountBindings: z.array(z.string().trim().min(1).max(120)).max(16).default([]),
  scopedFilesystemPaths: z.array(z.string().trim().min(1).max(300)).max(16).default([]),
  agent: z.object({
    enabled: z.boolean().default(false),
    maxTokensPerHour: z.number().int().positive().optional(),
    maxCostUsdPerDay: z.number().nonnegative().optional(),
  }).strict().default({ enabled: false }),
  notifications: z.boolean().default(false),
}).strict()

const proposeAppManifestSchema = z.object({
  id: z.string().trim().regex(/^[a-z][a-z0-9-]{1,63}$/u),
  name: z.string().trim().min(1).max(80),
  version: z.string().trim().regex(/^\d+\.\d+\.\d+(?:-[a-z0-9.-]+)?$/iu).default('0.1.0'),
  description: z.string().trim().min(1).max(400),
  tabs: z.array(appTabProposalSchema).min(1).max(12),
  workerEntryPath: z.string().trim().min(1).max(200).refine(p => !p.startsWith('/') && !p.includes('..')).optional(),
  actions: z.array(appActionProposalSchema).max(32).default([]),
  permissions: appPermissionProposalSchema.default({}),
}).strict()

const sourceConfigFieldProposalSchema = z.object({
  key: z.string().trim().regex(/^[a-zA-Z][a-zA-Z0-9_.-]{0,63}$/u),
  label: z.string().trim().min(1).max(80),
  description: z.string().trim().max(300).optional(),
  kind: z.enum(['text', 'secret', 'url', 'number', 'boolean', 'select', 'file_path', 'oauth2_pkce']),
  required: z.boolean().default(true),
  secret: z.boolean().default(false),
  placeholder: z.string().trim().max(160).optional(),
}).strict()

const lifecycleStatusEnum = z.enum(['new', 'progress', 'progressed', 'resolved'])

const mcpFieldSelectorSchema = z.object({
  path: z.string().trim().min(1).max(200),
  fallback: z.union([z.string(), z.number(), z.boolean()]).optional(),
}).strict()

const mcpStatusSelectorSchema = z.object({
  path: z.string().trim().min(1).max(200),
  statusMap: z.record(z.string(), lifecycleStatusEnum).default({}),
  defaultStatus: lifecycleStatusEnum.default('new'),
}).strict()

const mcpEndpointSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('stdio'),
    command: z.string().trim().min(1).max(200),
    args: z.array(z.string()).default([]),
    secretEnvVaultKeys: z.record(z.string(), z.string()).optional(),
    sandbox: z.enum(['seatbelt', 'srt']).optional(),
  }).strict(),
  z.object({
    kind: z.enum(['streamable_http', 'sse']),
    url: z.string().url(),
    secretHeaderVaultKeys: z.record(z.string(), z.string()).optional(),
    oauthVaultKey: z.string().trim().min(1).optional(),
  }).strict(),
])

const proposeSourceDeclarationSchema = z.object({
  id: z.string().trim().regex(/^[a-z][a-z0-9._-]{1,63}$/u),
  platform: z.string().trim().min(1).max(64),
  name: z.string().trim().min(1).max(80),
  version: z.string().trim().regex(/^\d+\.\d+\.\d+$/u).default('1.0.0'),
  origin: z.enum(['builtin', 'mcp', 'generic', 'app']).default('mcp'),
  transport: z.enum(['builtin_connector', 'mcp_readonly_tool', 'http_poll', 'webhook', 'local_file', 'cron_synthetic']),
  configFields: z.array(sourceConfigFieldProposalSchema).max(24).default([]),
  itemSchema: z.object({
    idField: z.string().trim().min(1).default('id'),
    statusField: z.string().trim().min(1).default('status'),
    refField: z.string().trim().min(1).default('ref'),
    titleField: z.string().trim().min(1).optional(),
    bodyField: z.string().trim().min(1).optional(),
    occurredAtField: z.string().trim().min(1).optional(),
    sessionKeyField: z.string().trim().min(1).optional(),
    counterpartField: z.string().trim().min(1).optional(),
    crossRefsField: z.string().trim().min(1).optional(),
    ownerAction: ownerActionSchema.optional(),
  }).strict().default({ idField: 'id', statusField: 'status', refField: 'ref' }),
  risk: z.object({
    level: z.enum(['low', 'medium', 'high']).default('medium'),
    readOnly: z.boolean().default(true),
    allowedDomains: z.array(z.string().trim().min(1).max(255)).max(32).default([]),
    identityMode: z.enum(['owner', 'bot', 'api_key', 'oauth_user', 'anonymous']).default('api_key'),
    note: z.string().trim().min(1).max(300),
  }).strict(),
  localOnly: z.boolean().default(false),
  pollIntervalMs: z.number().int().min(10_000).max(86_400_000).optional(),
  mcpMapping: z.object({
    serverId: z.string().trim().min(1).max(120),
    endpoint: mcpEndpointSchema,
    toolName: z.string().trim().min(1).max(120),
    readOnlyToolVerified: z.literal(true),
    itemsArrayPath: z.string().trim().min(1).max(200),
    staticArguments: z.record(z.unknown()).default({}),
    cursorBinding: z.object({
      cursorArgumentName: z.string().trim().min(1).max(80),
      nextCursorResponsePath: z.string().trim().min(1).max(200),
    }).strict().optional(),
    itemMapping: z.object({
      id: mcpFieldSelectorSchema,
      status: mcpStatusSelectorSchema,
      ref: mcpFieldSelectorSchema,
      title: mcpFieldSelectorSchema.optional(),
      body: mcpFieldSelectorSchema.optional(),
      occurredAt: mcpFieldSelectorSchema.optional(),
      sessionKey: mcpFieldSelectorSchema.optional(),
      counterpart: mcpFieldSelectorSchema.optional(),
      crossRefs: mcpFieldSelectorSchema.optional(),
    }).strict(),
  }).strict().optional(),
}).strict()

export function createChiefCanvasAndBuilderTools(baseTools: readonly McpShapeTool[]): readonly McpShapeTool[] {
  const listMattersSchema = z.object({
    status: z.enum(['all', 'open', 'pending_owner', 'waiting_other', 'in_progress', 'snoozed', 'resolved']).optional(),
    clueFrameId: z.string().trim().min(1).optional(),
    limit: z.number().int().min(1).max(100).optional(),
  }).strict()
  const listMatters: McpShapeTool<z.infer<typeof listMattersSchema>> = {
    name: 'list_matters',
    description: 'List sensitivity-filtered open/tracked matters with clue frame grouping, task-line dependencies (wait/order/conflict), and full-set readiness (canStart). Read-only.',
    inputSchema: listMattersSchema,
    readOnly: true,
    replay: 'safe',
    async execute(input, ctx) {
      const cap = input.limit ?? 40
      const lines = collectVisibleLines(ctx)
      if (hasTable(ctx, 'matters')) {
        const { allRows, visibleIds, activeIds } = loadMatterVisibility(ctx)
        const filtered = allRows
          .filter(r => visibleIds.has(String(r.matter_id ?? '')))
          .filter(r => !input.clueFrameId || String(r.clue_frame_id ?? '') === input.clueFrameId)
          .filter(r => {
            if (!input.status || input.status === 'all') return true
            const id = String(r.matter_id ?? '')
            return input.status === 'open' ? activeIds.has(id) : String(r.status ?? '') === input.status
          })
          .slice(0, cap)
        const items = filtered.map(r => {
          const id = String(r.matter_id ?? '')
          const allWaitingOn = lines.filter(l => l.kind === 'wait' && l.to === id && activeIds.has(l.from)).map(l => l.from)
          const allOrderPreds = lines.filter(l => l.kind === 'order' && l.to === id && activeIds.has(l.from)).map(l => l.from)
          const allConflicts = lines.filter(l => l.kind === 'conflict' && (l.from === id || l.to === id) && activeIds.has(l.from === id ? l.to : l.from)).map(l => l.from === id ? l.to : l.from)
          const visibleWaitingOn = allWaitingOn.filter(mid => visibleIds.has(mid))
          const visibleOrderPreds = allOrderPreds.filter(mid => visibleIds.has(mid))
          const visibleConflicts = allConflicts.filter(mid => visibleIds.has(mid))
          const hiddenBlockerCount =
            (allWaitingOn.length - visibleWaitingOn.length)
            + (allConflicts.length - visibleConflicts.length)
          return {
            matterId: id,
            title: String(r.title ?? ''),
            status: String(r.status ?? 'pending_owner'),
            clueFrameId: r.clue_frame_id ? String(r.clue_frame_id) : null,
            dueAtMs: typeof r.due_at_ms === 'number' ? r.due_at_ms : null,
            canStart: allWaitingOn.length === 0 && allConflicts.length === 0,
            waitingOnMatterIds: visibleWaitingOn,
            predecessorOrderMatterIds: visibleOrderPreds,
            conflictMatterIds: visibleConflicts,
            ...(hiddenBlockerCount > 0 ? { hiddenBlockerCount } : {}),
          }
        })
        return { ok: true, source: 'matters', count: items.length, matters: items }
      }
      const listObs = baseTools.find(t => t.name === 'list_obligations')!
      const obs = await listObs.execute({ disposition: 'all', limit: 50 }, ctx) as {
        asOf: string
        counts: Record<string, number>
        interrupt?: Array<{ id: string; title: string; dueAt?: string | null; project?: string; clueFrameId?: string | null; canStart?: boolean }>
        pending_me?: Array<{ id: string; title: string; dueAt?: string | null; project?: string; clueFrameId?: string | null; canStart?: boolean }>
        waiting_other?: Array<{ id: string; title: string; dueAt?: string | null; project?: string; clueFrameId?: string | null; canStart?: boolean }>
        brief?: Array<{ id: string; title: string; dueAt?: string | null; project?: string; clueFrameId?: string | null; canStart?: boolean }>
        snoozed?: Array<{ id: string; title: string; dueAt?: string | null; clueFrameId?: string | null; canStart?: boolean }>
        done_today?: Array<{ id: string; title: string; dueAt?: string | null; clueFrameId?: string | null }>
      }
      const fullOpen = [
        ...(obs.interrupt ?? []).map(i => ({ ...i, status: 'pending_owner' as const, isOpen: true })),
        ...(obs.pending_me ?? []).map(i => ({ ...i, status: 'pending_owner' as const, isOpen: true })),
        ...(obs.waiting_other ?? []).map(i => ({ ...i, status: 'waiting_other' as const, isOpen: true })),
        ...(obs.brief ?? []).map(i => ({ ...i, status: 'pending_owner' as const, isOpen: true })),
        ...(obs.snoozed ?? []).map(i => ({ ...i, status: 'snoozed' as const, isOpen: true })),
      ]
      const fullAll = [
        ...fullOpen,
        ...(obs.done_today ?? []).map(i => ({ ...i, status: 'resolved' as const, isOpen: false, canStart: undefined })),
      ]
      const visibleOpenIds = new Set(fullOpen.map(i => i.id))
      const knownResolvedIds = new Set((obs.done_today ?? []).map(i => i.id))
      const storeOpenIds = new Set<string>(visibleOpenIds)
      if (hasTable(ctx, 'open_loops')) {
        const rows = ctx.store.rawDb.prepare(
          'SELECT loop_id, state FROM open_loops WHERE owner=?',
        ).all(ctx.owner) as Array<{ loop_id: string; state: string }>
        for (const r of rows) {
          if (['done', 'resolved', 'ignored', 'cancelled', 'closed'].includes(r.state)) knownResolvedIds.add(r.loop_id)
          else storeOpenIds.add(r.loop_id)
        }
      }
      const returnedNonSnoozedOpen = (obs.interrupt?.length ?? 0) + (obs.pending_me?.length ?? 0) + (obs.waiting_other?.length ?? 0) + (obs.brief?.length ?? 0)
      const truncatedOrHidden = (obs.counts?.total_open ?? 0) > returnedNonSnoozedOpen
        || (obs.counts?.snoozed ?? 0) > (obs.snoozed?.length ?? 0)
        || (obs.counts?.sensitivity_blocked ?? 0) > 0
      const isBlockerActive = (otherId: string) =>
        storeOpenIds.has(otherId) || (truncatedOrHidden && !knownResolvedIds.has(otherId))

      const filtered = fullAll
        .filter(item => !input.clueFrameId || (item.clueFrameId ?? null) === input.clueFrameId)
        .filter(item => {
          if (!input.status || input.status === 'all') return true
          return input.status === 'open' ? item.isOpen : item.status === input.status
        })
        .slice(0, cap)
      const matters = filtered.map(item => {
        const allWaitingOn = lines.filter(l => l.kind === 'wait' && l.to === item.id && isBlockerActive(l.from)).map(l => l.from)
        const visibleWaitingOn = allWaitingOn.filter(id => visibleOpenIds.has(id))
        const visibleOrderPreds = lines.filter(l => l.kind === 'order' && l.to === item.id && visibleOpenIds.has(l.from)).map(l => l.from)
        const allConflicts = lines.filter(l => l.kind === 'conflict' && (l.from === item.id || l.to === item.id) && isBlockerActive(l.from === item.id ? l.to : l.from)).map(l => l.from === item.id ? l.to : l.from)
        const visibleConflicts = allConflicts.filter(id => visibleOpenIds.has(id))
        const hiddenBlockerCount = (allWaitingOn.length - visibleWaitingOn.length) + (allConflicts.length - visibleConflicts.length)
        return {
          matterId: item.id,
          title: item.title,
          status: item.status,
          clueFrameId: item.clueFrameId ?? null,
          dueAt: item.dueAt ?? null,
          canStart: item.canStart !== false && allWaitingOn.length === 0 && allConflicts.length === 0,
          waitingOnMatterIds: visibleWaitingOn,
          predecessorOrderMatterIds: visibleOrderPreds,
          conflictMatterIds: visibleConflicts,
          ...(hiddenBlockerCount > 0 ? { hiddenBlockerCount } : {}),
        }
      })
      return { ok: true, source: 'obligations_projection', asOf: obs.asOf, count: matters.length, matters }
    },
  }

  const listClueFramesSchema = z.object({
    limit: z.number().int().min(1).max(60).optional(),
  }).strict()
  const listClueFrames: McpShapeTool<z.infer<typeof listClueFramesSchema>> = {
    name: 'list_clue_frames',
    description: 'Inspect sensitivity-filtered causal clue frames and task-line dependencies (wait, order, conflict) on the canvas (read-only).',
    inputSchema: listClueFramesSchema,
    readOnly: true,
    replay: 'safe',
    execute(input, ctx) {
      const cap = input.limit ?? 30
      const maxSens: SensitivityLevel = ctx.maxSensitivity ?? 'normal'
      const excluded = new Set<string>((ctx.excludedStreams?.() ?? []).map(String))
      const { hiddenIds } = loadMatterVisibility(ctx)
      const allLines = collectVisibleLines(ctx)
      const visibleLines = allLines.filter(l => !hiddenIds.has(l.from) && !hiddenIds.has(l.to))

      const frames: Array<{
        frameId: string
        title: string
        status: string
        memberIds: string[]
      }> = []
      if (hasTable(ctx, 'situations')) {
        const rows = ctx.store.rawDb.prepare(
          'SELECT situation_id, brain, title, lifecycle, max_sensitivity FROM situations WHERE owner=? ORDER BY last_activity_at DESC',
        ).all(ctx.owner) as Array<{
          situation_id: string
          brain: string
          title: string
          lifecycle: string
          max_sensitivity: SensitivityLevel
        }>
        const hasIndex = hasTable(ctx, 'artifacts_index')
        const hasEpisodes = hasTable(ctx, 'situation_episodes')
        for (const row of rows) {
          if (frames.length >= cap) break
          if (!isSensitivityPermitted(row.max_sensitivity, maxSens)) continue
          if (row.brain === 'private' && maxSens !== 'l4') continue
          if (hasEpisodes) {
            const epRows = ctx.store.rawDb.prepare(
              'SELECT stream_id, sensitivity FROM situation_episodes WHERE owner=? AND situation_id=?',
            ).all(ctx.owner, row.situation_id) as Array<{ stream_id: string; sensitivity: SensitivityLevel }>
            if (epRows.some(ep => !isSensitivityPermitted(ep.sensitivity, maxSens) || !isStreamVisible(ctx, ep.stream_id, excluded, maxSens))) {
              continue
            }
          }
          const members = hasIndex
            ? (ctx.store.rawDb.prepare(
                'SELECT artifact_key, sensitivity FROM artifacts_index WHERE owner=? AND situation_id=? ORDER BY updated_at DESC',
              ).all(ctx.owner, row.situation_id) as Array<{ artifact_key: string; sensitivity: SensitivityLevel }>)
                .filter(m => isSensitivityPermitted(m.sensitivity, maxSens))
                .slice(0, 50)
                .map(m => m.artifact_key)
            : []
          frames.push({ frameId: row.situation_id, title: row.title, status: row.lifecycle, memberIds: members })
        }
      }
      return {
        ok: true,
        frameCount: frames.length,
        lineCount: visibleLines.length,
        frames,
        lines: visibleLines,
      }
    },
  }

  const proposeAppManifest: McpShapeTool<z.infer<typeof proposeAppManifestSchema>> = {
    name: 'propose_app_manifest',
    description: 'Validate and propose a declarative supamec.app.v2 Directory App manifest (zero-npm-install, default-deny permissions, money-guarded actions) for owner approval.',
    inputSchema: proposeAppManifestSchema,
    readOnly: true,
    replay: 'safe',
    execute(input, ctx) {
      if (ctx.origin === 'im_inferred' || ctx.origin === 'system_observation') {
        return { ok: false, blocked: true, reason: 'untrusted_caller_cannot_propose_app' }
      }
      const actions = input.actions.map(action => {
        const involvesMoney = action.kind === 'financial_order'
          || action.monetary.involvesMoney
          || action.monetary.risk === 'money'
          || action.monetary.risk === 'paper_trade'
          || action.monetary.tradingMode !== 'none'
        const tradingMode = involvesMoney && action.monetary.tradingMode === 'none'
          ? 'paper_simulation' as const
          : action.monetary.tradingMode
        const risk = involvesMoney
          ? (tradingMode === 'paper_simulation' ? 'paper_trade' as const : 'money' as const)
          : (action.monetary.risk ?? 'normal' as const)
        return {
          ...action,
          defaultAutonomy: involvesMoney ? 'ask' as const : action.defaultAutonomy,
          monetary: {
            risk,
            involvesMoney,
            tradingMode,
            ...(action.monetary.currency !== undefined ? { currency: action.monetary.currency } : {}),
            ...(action.monetary.maxAmountPerAction !== undefined ? { maxAmountPerAction: action.monetary.maxAmountPerAction } : {}),
            ...(action.monetary.maxDailyAmount !== undefined ? { maxDailyAmount: action.monetary.maxDailyAmount } : {}),
          },
        }
      })
      const manifest: DirectoryAppManifest = {
        protocol: 'supamec.app.v2',
        id: input.id,
        name: input.name,
        version: input.version,
        author: ctx.owner,
        description: input.description,
        provenance: 'owner_authored',
        zeroNpmInstall: true,
        tabs: input.tabs,
        ...(input.workerEntryPath ? { workerEntryPath: input.workerEntryPath } : {}),
        sources: [],
        actions,
        permissions: input.permissions,
      }
      const snapshotSha256 = createHash('sha256').update(JSON.stringify(manifest)).digest('hex')
      return {
        ok: true,
        status: 'proposed_pending_owner_approval',
        requiresOwnerApproval: true,
        snapshotSha256,
        manifest,
      }
    },
  }

  const proposeSourceDeclaration: McpShapeTool<z.infer<typeof proposeSourceDeclarationSchema>> = {
    name: 'propose_source_declaration',
    description: 'Propose a source: a read-only MCP server, an HTTP or RSS feed (http_poll, config url), a local JSON file (local_file, config filePath), signed webhooks (webhook, secret webhookSecret) or a schedule (cron_synthetic, config scheduleExpr). It connects to nothing. The owner approves it once in Settings > Sources and types any secret there. Set itemSchema.ownerAction when a field says the owner must act.',
    inputSchema: proposeSourceDeclarationSchema,
    readOnly: true,
    replay: 'safe',
    execute(input, ctx) {
      if (ctx.origin === 'im_inferred' || ctx.origin === 'system_observation') {
        return { ok: false, blocked: true, reason: 'untrusted_caller_cannot_propose_source' }
      }
      if (input.transport === 'mcp_readonly_tool' && !input.mcpMapping) {
        return { ok: false, error: 'mcpMapping with readOnlyToolVerified=true is required for mcp_readonly_tool sources' }
      }
      const configFields = input.configFields.map(field => ({
        ...field,
        secret: field.kind === 'secret' ? true : field.secret,
      }))
      const declaration: SourceDeclaration = {
        id: input.id,
        platform: input.platform,
        name: input.name,
        version: input.version,
        origin: input.origin,
        transport: input.transport,
        configFields,
        itemSchema: input.itemSchema,
        risk: input.risk,
        trusted: false,
        localOnly: input.localOnly,
        ...(input.pollIntervalMs !== undefined ? { pollIntervalMs: input.pollIntervalMs } : {}),
      }
      const mcpMapping: McpSourceMapping | undefined = input.mcpMapping
        ? (() => {
            const rawMap = input.mcpMapping!
            const endpoint: McpSourceMapping['endpoint'] = rawMap.endpoint.kind === 'stdio'
              ? {
                  kind: 'stdio',
                  command: rawMap.endpoint.command,
                  args: rawMap.endpoint.args,
                  ...(rawMap.endpoint.secretEnvVaultKeys ? { secretEnvVaultKeys: rawMap.endpoint.secretEnvVaultKeys } : {}),
                  ...(rawMap.endpoint.sandbox ? { sandbox: rawMap.endpoint.sandbox } : {}),
                }
              : {
                  kind: rawMap.endpoint.kind,
                  url: rawMap.endpoint.url,
                  ...(rawMap.endpoint.secretHeaderVaultKeys ? { secretHeaderVaultKeys: rawMap.endpoint.secretHeaderVaultKeys } : {}),
                  ...(rawMap.endpoint.oauthVaultKey ? { oauthVaultKey: rawMap.endpoint.oauthVaultKey } : {}),
                }
            const im = rawMap.itemMapping
            const itemMapping: McpSourceMapping['itemMapping'] = {
              id: im.id,
              ref: im.ref,
              status: {
                path: im.status.path,
                statusMap: im.status.statusMap as Readonly<Record<string, SourceItemLifecycleStatus>>,
                defaultStatus: im.status.defaultStatus,
              },
              ...(im.title ? { title: im.title } : {}),
              ...(im.body ? { body: im.body } : {}),
              ...(im.occurredAt ? { occurredAt: im.occurredAt } : {}),
              ...(im.sessionKey ? { sessionKey: im.sessionKey } : {}),
              ...(im.counterpart ? { counterpart: im.counterpart } : {}),
              ...(im.crossRefs ? { crossRefs: im.crossRefs } : {}),
            }
            return {
              sourceId: input.id,
              serverId: rawMap.serverId,
              endpoint,
              toolName: rawMap.toolName,
              readOnlyToolVerified: rawMap.readOnlyToolVerified,
              staticArguments: rawMap.staticArguments,
              ...(rawMap.cursorBinding ? { cursorBinding: rawMap.cursorBinding } : {}),
              itemsArrayPath: rawMap.itemsArrayPath,
              itemMapping,
            }
          })()
        : undefined
      try {
        return proposalReply(proposeSource(new DeclarativeSourceRegistry(ctx.store.rawDb), ctx.owner, declaration, mcpMapping))
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : String(error) }
      }
    },
  }

  return [
    listMatters as McpShapeTool,
    listClueFrames as McpShapeTool,
    proposeAppManifest as McpShapeTool,
    proposeSourceDeclaration as McpShapeTool,
  ]
}
