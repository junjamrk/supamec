import { z } from 'zod'
import type { McpShapeTool } from '../../chief/tools.ts'
import { ownerActionSchema } from '../../connectors/declarative-source-schema.ts'
import { DeclarativeSourceRegistry } from '../../connectors/declarative-source.ts'
import { proposalReply } from '../../connectors/mcp-source.ts'
import { proposeSource } from '../../connectors/source-proposals.ts'
import type {
  McpSourceMapping,
  SourceDeclaration,
  SourceItemLifecycleStatus,
} from '../../connectors/declarative-source-schema.ts'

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

export const proposeSourceDeclaration: McpShapeTool<z.infer<typeof proposeSourceDeclarationSchema>> = {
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
