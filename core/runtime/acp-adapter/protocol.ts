import { MCP_SERVER_NAME } from '../../mcp/server/env.ts'
import { shelfCall, USE_TOOL } from '../../tools/tool-shelf.ts'
import type {
  McpServer,
  PermissionOption,
  ReadTextFileRequest,
  RequestPermissionResponse,
  SessionConfigOption,
  SessionModeState,
  SessionUpdate,
  ToolCall,
  ToolCallContent,
  ToolCallLocation,
  ToolCallUpdate,
} from '@agentclientprotocol/sdk'
import { closeSync, constants, fstatSync, ftruncateSync, lstatSync, mkdirSync, openSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { immutableSet } from '../../sdk/collections.ts'
import type {
  RuntimeEvent,
  RuntimePermissionDecision,
  RuntimeToolDiff,
  RuntimeToolLocation,
  WorkspacePermission,
} from '../adapter.ts'
import { resolveInsideRoot, type AcpWorkspace } from './client-policy.ts'

export { resolveInsideRoot }

type EventBase = Pick<RuntimeEvent, 'sessionId' | 'runId' | 'runtimeId' | 'ts'>

function toolLocations(locations: readonly ToolCallLocation[] | null | undefined): RuntimeToolLocation[] | undefined {
  if (!locations?.length) return undefined
  return locations.map((l) => (typeof l.line === 'number' ? { path: l.path, line: l.line } : { path: l.path }))
}

function toolDiffs(content: readonly ToolCallContent[] | null | undefined): RuntimeToolDiff[] | undefined {
  const diffs = (content ?? []).flatMap((c) => (c.type === 'diff' ? [{ path: c.path, oldText: c.oldText ?? null, newText: c.newText }] : []))
  return diffs.length ? diffs : undefined
}

function toolText(content: readonly ToolCallContent[] | null | undefined): string | undefined {
  const text = (content ?? []).flatMap((c) => (c.type === 'content' && c.content.type === 'text' ? [c.content.text] : [])).join('\n')
  return text || undefined
}

const CORE_TOOL = new RegExp(`^mcp__${MCP_SERVER_NAME.replaceAll('-', '[-_]')}__([\\w.-]+)$`, 'u')

/**
 * Core's name for a call to one of the tools Core mounted. Agents spell it their own way: Claude Code and Pi use
 * `mcp__<server>__<tool>`, Codex sends the server and tool as input. A command line is never taken for a tool name.
 */
export function coreToolName(tool: ToolCallUpdate): string | undefined {
  const name = mountedToolName(tool)
  return name && (shelfCall(name, mountedToolInput(tool))?.name ?? name)
}

function mountedToolName(tool: ToolCallUpdate): string | undefined {
  const input = tool.rawInput
  if (tool._meta?.is_mcp_tool_call === true && input && typeof input === 'object' && 'server' in input && 'tool' in input) {
    return input.server === MCP_SERVER_NAME && typeof input.tool === 'string' ? input.tool : undefined
  }
  if (tool.kind === 'execute') return undefined
  return CORE_TOOL.exec(tool.name || tool.title || '')?.[1]
}

function toolInput(tool: ToolCallUpdate): unknown {
  const input = mountedToolInput(tool)
  const call = shelfCall(mountedToolName(tool) ?? '', input)
  return call ? call.arguments : input
}

function mountedToolInput(tool: ToolCallUpdate): unknown {
  const input = tool.rawInput
  return tool._meta?.is_mcp_tool_call === true && input && typeof input === 'object' && 'arguments' in input ? input.arguments : input
}

/** The calls of one turn by id. `unnamed` is a call whose real tool the agent has not said yet. */
export type ToolCalls = Map<string, { name: string; core: boolean; unnamed?: ToolCall }>

/**
 * Events for one tool update, under the name of the tool that really runs. Claude Code announces a call before its
 * arguments, so a looked-up tool is announced once the arguments name it.
 */
export function toolCallEvents(
  calls: ToolCalls, update: Extract<SessionUpdate, { sessionUpdate: 'tool_call' | 'tool_call_update' }>, base: EventBase, coreMounted: boolean,
): RuntimeEvent[] {
  const id = update.toolCallId
  const prior = calls.get(id)
  const unnamed = prior?.unnamed
  const whole = unnamed ? { ...unnamed, rawInput: update.rawInput ?? unnamed.rawInput } : update
  const core = coreMounted ? coreToolName(whole) : undefined
  const name = core ?? (update.name || update.title)
  const finished = update.status === 'completed' || update.status === 'failed'
  const held = unnamed ? { ...unnamed, rawInput: whole.rawInput } : update.sessionUpdate === 'tool_call' ? update : undefined
  if (core === USE_TOOL && held && !finished) {
    calls.set(id, { name: core, core: true, unnamed: held })
    return []
  }
  if (name && (core || !prior?.core)) calls.set(id, { name, core: Boolean(core) })
  const toolName = calls.get(id)?.name
  return [
    ...(unnamed && held ? mapSessionUpdate({ ...held, sessionUpdate: 'tool_call' }, base, toolName) : []),
    ...mapSessionUpdate(update, base, toolName),
  ]
}

/** Maps one `session/update` to runtime events; updates with no host meaning map to none. */
export function mapSessionUpdate(update: SessionUpdate, base: EventBase, toolName?: string): RuntimeEvent[] {
  switch (update.sessionUpdate) {
    case 'agent_message_chunk':
    case 'agent_thought_chunk':
      return update.content.type === 'text' && update.content.text
        ? [{ ...base, type: 'delta', text: update.content.text, channel: update.sessionUpdate === 'agent_thought_chunk' ? 'reasoning' : 'output' }]
        : []
    case 'tool_call': {
      const locations = toolLocations(update.locations)
      const diffs = toolDiffs(update.content)
      return [{
        ...base, type: 'tool_call', toolName: toolName || update.name || update.title, callId: update.toolCallId, input: toolInput(update),
        ...(update.kind ? { kind: update.kind } : {}), ...(locations ? { locations } : {}), ...(diffs ? { diffs } : {}),
      }]
    }
    case 'tool_call_update': {
      if (update.status !== 'completed' && update.status !== 'failed') return []
      const locations = toolLocations(update.locations)
      const diffs = toolDiffs(update.content)
      return [{
        ...base, type: 'tool_result', toolName: toolName || update.name || update.title || update.toolCallId, callId: update.toolCallId,
        output: update.rawOutput ?? toolText(update.content), isError: update.status === 'failed',
        ...(update.kind ? { kind: update.kind } : {}), ...(locations ? { locations } : {}), ...(diffs ? { diffs } : {}),
      }]
    }
    case 'plan':
      return [{ ...base, type: 'plan', entries: update.entries.map((e) => ({ content: e.content, priority: e.priority, status: e.status })) }]
    case 'usage_update':
      return [{
        ...base, type: 'usage', used: update.used, size: update.size,
        ...(update.cost && update.cost.currency.toUpperCase() === 'USD' ? { costUsd: update.cost.amount } : {}),
      }]
    default:
      return []
  }
}

/**
 * Turns a host decision into the agent's own option. Only one-shot options are ever chosen:
 * standing grants live in the host policy store, never inside the agent.
 */
export function selectPermissionOutcome(
  options: readonly PermissionOption[],
  decision: RuntimePermissionDecision,
): RequestPermissionResponse {
  const pick = (kind: PermissionOption['kind']) => options.find((o) => o.kind === kind)
  const chosen = (decision === 'allow' && pick('allow_once')) || pick('reject_once') || pick('reject_always')
  if (!chosen || options.some(o => o !== chosen && o.optionId === chosen.optionId)) return CANCELLED_PERMISSION
  return { outcome: { outcome: 'selected', optionId: chosen.optionId } }
}

export const CANCELLED_PERMISSION: RequestPermissionResponse = Object.freeze({ outcome: Object.freeze({ outcome: 'cancelled' as const }) })

const PERMISSION_BYPASS_MODES = immutableSet([
  'bypasspermissions', 'dontask', 'fullaccess', 'dangerfullaccess', 'yolo', 'auto', 'acceptedits', 'workspacewrite',
])

export interface ModeChoice {
  modeId: string
  change: boolean
}

/**
 * Picks a session mode in which the agent still asks before acting. Fails closed when the agent
 * only offers modes that skip its permission prompts.
 */
export function chooseSessionMode(
  current: string,
  available: readonly string[],
  permission: WorkspacePermission | undefined,
  configured?: string,
): ModeChoice {
  const isBypass = (id: string) => PERMISSION_BYPASS_MODES.has(id.toLowerCase().replace(/[-_ ]/g, ''))
  const offered = (id: string) => available.find((a) => a.toLowerCase() === id.toLowerCase())
  if (configured) {
    const id = offered(configured)
    if (!id || isBypass(id)) throw new Error(`ACP mode '${configured}' is not offered or skips permission prompts`)
    return { modeId: id, change: id !== current }
  }
  if (['plan', 'read-only'].includes(current.toLowerCase())) return { modeId: current, change: false }
  const modes = permission === 'read_only' ? ['plan', 'read-only', 'default', 'ask'] : ['default', 'ask', 'plan', 'read-only']
  for (const preferred of modes) {
    const id = offered(preferred)
    if (id) return { modeId: id, change: id !== current }
  }
  if (!isBypass(current)) return { modeId: current, change: false }
  throw new Error(`ACP agent offers only modes that skip permission prompts (current '${current}')`)
}

export interface SelectControl {
  /** `mode` uses session/set_mode; otherwise the config option id for session/set_config_option. */
  via: 'mode' | { configId: string }
  current: string
  available: string[]
}

function selectValues(option: SessionConfigOption & { type: 'select' }): string[] {
  return option.options.flatMap((o) => ('group' in o ? o.options.map((g) => g.value) : [o.value]))
}

export function modeControl(modes: SessionModeState | null | undefined, configOptions: readonly SessionConfigOption[] | null | undefined): SelectControl | null {
  if (modes) return { via: 'mode', current: modes.currentModeId, available: modes.availableModes.map((m) => m.id) }
  const option = configOptions?.find((o): o is SessionConfigOption & { type: 'select' } => o.type === 'select' && o.category === 'mode')
  return option ? { via: { configId: option.id }, current: option.currentValue, available: selectValues(option) } : null
}

export function modelControl(
  configOptions: readonly SessionConfigOption[] | null | undefined, prefix = '',
): SelectControl | null {
  const option = configOptions?.find((o): o is SessionConfigOption & { type: 'select' } => o.type === 'select' && o.category === 'model')
  const bare = (value: string) => value.startsWith(prefix) ? value.slice(prefix.length) : value
  return option ? { via: { configId: option.id }, current: bare(option.currentValue), available: selectValues(option).map(bare) } : null
}

export function matchModelValue(available: readonly string[], model: string): string | undefined {
  return available.find(value => value === model)
}

/** Keeps only MCP servers whose transport the agent declared; stdio is the baseline every agent supports. */
export function toAcpMcpServers(
  raw: readonly unknown[] | Record<string, unknown> | undefined,
  caps: { http?: boolean; sse?: boolean } | undefined,
): McpServer[] {
  if (!Array.isArray(raw)) return []
  return raw.filter((s): s is McpServer => {
    if (!s || typeof s !== 'object') return false
    const type = (s as { type?: unknown }).type
    if (type === 'http') return caps?.http === true
    if (type === 'sse') return caps?.sse === true
    return typeof (s as { command?: unknown }).command === 'string'
  })
}

function withWorkspaceFile<T>(
  workspace: AcpWorkspace | string,
  path: string,
  mode: 'read' | 'write',
  use: (fd: number) => T,
): T {
  const target = resolveInsideRoot(workspace, path)
  const write = mode === 'write'
  if (write) mkdirSync(dirname(target), { recursive: true })
  const flags = write ? constants.O_WRONLY | constants.O_CREAT : constants.O_RDONLY
  const fd = openSync(write ? resolveInsideRoot(workspace, path) : target, flags | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    // O_NOFOLLOW covers the leaf. Check the opened inode against a fresh walk before reading or truncating.
    const opened = fstatSync(fd, { bigint: true })
    const current = lstatSync(resolveInsideRoot(workspace, path), { bigint: true })
    if (!opened.isFile() || current.dev !== opened.dev || current.ino !== opened.ino || opened.nlink !== 1n) {
      throw new Error('Unsafe ACP workspace file')
    }
    return use(fd)
  } finally {
    closeSync(fd)
  }
}

export function readTextWithinRoot(workspace: AcpWorkspace | string, req: ReadTextFileRequest): string {
  const text = withWorkspaceFile(workspace, req.path, 'read', fd => readFileSync(fd, 'utf8'))
  if (req.line == null && req.limit == null) return text
  const lines = text.split('\n')
  const start = Math.max(0, (req.line ?? 1) - 1)
  return lines.slice(start, req.limit == null ? undefined : start + req.limit).join('\n')
}

export function writeTextWithinRoot(workspace: AcpWorkspace | string, path: string, content: string): void {
  withWorkspaceFile(workspace, path, 'write', fd => {
    ftruncateSync(fd)
    writeFileSync(fd, content, 'utf8')
  })
}
