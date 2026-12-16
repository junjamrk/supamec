import type {
  McpServer,
  PermissionOption,
  ReadTextFileRequest,
  RequestPermissionResponse,
  SessionConfigOption,
  SessionModeState,
  SessionUpdate,
  ToolCallContent,
  ToolCallLocation,
} from '@agentclientprotocol/sdk'
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path'
import { immutableSet } from '../../sdk/collections.ts'
import type {
  RuntimeEvent,
  RuntimePermissionDecision,
  RuntimeToolDiff,
  RuntimeToolLocation,
  WorkspacePermission,
} from '../adapter.ts'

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

/** Maps one `session/update` to runtime events; updates with no host meaning map to none. */
export function mapSessionUpdate(update: SessionUpdate, base: EventBase): RuntimeEvent[] {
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
        ...base, type: 'tool_call', toolName: update.name || update.title, callId: update.toolCallId, input: update.rawInput,
        ...(update.kind ? { kind: update.kind } : {}), ...(locations ? { locations } : {}), ...(diffs ? { diffs } : {}),
      }]
    }
    case 'tool_call_update': {
      if (update.status !== 'completed' && update.status !== 'failed') return []
      const locations = toolLocations(update.locations)
      const diffs = toolDiffs(update.content)
      return [{
        ...base, type: 'tool_result', toolName: update.name || update.title || update.toolCallId, callId: update.toolCallId,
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
  const chosen = decision === 'allow' ? pick('allow_once') : pick('reject_once') ?? pick('reject_always')
  if (chosen) return { outcome: { outcome: 'selected', optionId: chosen.optionId } }
  const fallbackReject = pick('reject_once') ?? pick('reject_always')
  return fallbackReject
    ? { outcome: { outcome: 'selected', optionId: fallbackReject.optionId } }
    : { outcome: { outcome: 'cancelled' } }
}

export const CANCELLED_PERMISSION: RequestPermissionResponse = Object.freeze({ outcome: Object.freeze({ outcome: 'cancelled' as const }) })

const PERMISSION_BYPASS_MODES = immutableSet(['bypasspermissions', 'dontask', 'full-access', 'danger-full-access', 'yolo'])
const MODE_PREFERENCE: Readonly<Record<'read_only' | 'accept_edits' | 'ask', readonly string[]>> = Object.freeze({
  read_only: ['plan', 'read-only', 'default'],
  accept_edits: ['acceptEdits', 'auto', 'workspace-write', 'default'],
  ask: ['default', 'auto', 'workspace-write', 'acceptEdits'],
})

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
  const isBypass = (id: string) => PERMISSION_BYPASS_MODES.has(id.toLowerCase())
  const offered = (id: string) => available.find((a) => a.toLowerCase() === id.toLowerCase())
  if (configured) {
    const id = offered(configured)
    if (!id || isBypass(id)) throw new Error(`ACP mode '${configured}' is not offered or skips permission prompts`)
    return { modeId: id, change: id !== current }
  }
  const key = permission === 'read_only' ? 'read_only' : permission === 'accept_edits' ? 'accept_edits' : 'ask'
  for (const preferred of MODE_PREFERENCE[key]) {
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

export function modelControl(configOptions: readonly SessionConfigOption[] | null | undefined): SelectControl | null {
  const option = configOptions?.find((o): o is SessionConfigOption & { type: 'select' } => o.type === 'select' && o.category === 'model')
  return option ? { via: { configId: option.id }, current: option.currentValue, available: selectValues(option) } : null
}

/** Matches `provider/model` against an agent's model ids, which usually omit the provider. */
export function matchModelValue(available: readonly string[], model: string): string | undefined {
  const bare = model.includes('/') ? model.slice(model.lastIndexOf('/') + 1) : model
  return available.find((v) => v === model) ?? available.find((v) => v === bare)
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

/** Resolves an agent-supplied absolute path, refusing anything outside `root` (symlinks included). */
export function resolveInsideRoot(root: string, path: string): string {
  if (!isAbsolute(path)) throw new Error(`ACP file paths must be absolute: ${path}`)
  const realRoot = realpathSync(root)
  const target = resolve(path)
  let probe = target
  while (!existsSync(probe)) probe = dirname(probe)
  const realProbe = realpathSync(probe)
  const realTarget = resolve(realProbe, relative(probe, target))
  const rel = relative(realRoot, realTarget)
  if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new Error(`Path is outside the session workspace: ${path}`)
  }
  return realTarget
}

export function readTextWithinRoot(root: string, req: ReadTextFileRequest): string {
  const text = readFileSync(resolveInsideRoot(root, req.path), 'utf8')
  if (req.line == null && req.limit == null) return text
  const lines = text.split('\n')
  const start = Math.max(0, (req.line ?? 1) - 1)
  return lines.slice(start, req.limit == null ? undefined : start + req.limit).join('\n')
}

export function writeTextWithinRoot(root: string, path: string, content: string): void {
  const target = resolveInsideRoot(root, path)
  mkdirSync(dirname(target), { recursive: true })
  writeFileSync(target, content, 'utf8')
}
