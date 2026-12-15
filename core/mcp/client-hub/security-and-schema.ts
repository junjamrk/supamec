import { lookup as dnsLookupCallback } from 'node:dns'
import { isIP } from 'node:net'
import { z } from 'zod'
import { isSensitivityPermitted, sensitivityFromTaintTags } from '../../harness/schema.ts'
import { RuntimeSandboxError } from '../../runtime/sandbox-error.ts'
import { ToolPolicyBlockedError } from '../../tools/registry.ts'
import type {
  AgentMcpServerFilter,
  McpToolExecuteContext,
  RegisteredMcpTool,
} from './types.ts'

function isBlockedMcpIpv4Parts(parts: readonly number[]): boolean {
  if (parts.length !== 4 || parts.some(n => Number.isNaN(n) || n < 0 || n > 255)) return false
  const [b0, b1] = parts
  if (b0 === undefined || b1 === undefined) return true
  if (b0 === 0 || b0 === 10 || b0 === 127) return true
  if (b0 === 100 && b1 >= 64 && b1 <= 127) return true
  if (b0 === 169 && b1 === 254) return true
  if (b0 === 172 && b1 >= 16 && b1 <= 31) return true
  if (b0 === 192 && b1 === 168) return true
  if (b0 >= 224) return true
  return false
}

function isPrivateMcpIp(rawIp: string): boolean {
  const clean = rawIp.replace(/^\[|\]$/g, '').split('%')[0]?.toLowerCase() ?? ''
  if (!clean) return true
  if (clean === '::1' || clean === '::') return true
  const firstHextet = clean.split(':')[0] ?? ''
  if (clean.includes(':') && !clean.startsWith('::ffff:')) {
    const first = Number.parseInt(firstHextet, 16)
    if (!Number.isNaN(first)) {
      if ((first & 0xfe00) === 0xfc00) return true
      if ((first & 0xffc0) === 0xfe80) return true
      if ((first & 0xff00) === 0xff00) return true
    }
  }
  const v4 = clean.startsWith('::ffff:') ? clean.slice(7) : clean
  const parts = v4.split('.')
  if (parts.length === 4 && parts.every(p => /^\d{1,3}$/.test(p))) {
    return isBlockedMcpIpv4Parts(parts.map(Number))
  }
  if (clean.startsWith('::ffff:')) {
    const hexParts = v4.split(':').filter(Boolean)
    if (hexParts.length === 2) {
      const hi = Number.parseInt(hexParts[0]!, 16)
      const lo = Number.parseInt(hexParts[1]!, 16)
      if (!Number.isNaN(hi) && !Number.isNaN(lo)) {
        return isBlockedMcpIpv4Parts([(hi >> 8) & 0xff, hi & 0xff, (lo >> 8) & 0xff, lo & 0xff])
      }
    }
    return true
  }
  return false
}

async function defaultMcpDnsResolver(hostname: string): Promise<string[]> {
  return new Promise((resolvePromise, reject) => {
    dnsLookupCallback(hostname, { all: true }, (err, records) => {
      if (err) return reject(err)
      resolvePromise(records.map(r => r.address))
    })
  })
}

export async function assertSafeMcpHttpUrl(
  rawUrl: string,
  opts: { allowLoopback?: boolean; dnsResolver?: (hostname: string) => Promise<string[]> } = {},
): Promise<URL> {
  const parsed = new URL(rawUrl)
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new RuntimeSandboxError('policy_violation', {
      runtimeId: 'mcp-http',
      detail: `Unsupported MCP HTTP protocol '${parsed.protocol}'`,
    })
  }
  if (parsed.username || parsed.password) {
    throw new RuntimeSandboxError('policy_violation', {
      runtimeId: 'mcp-http',
      detail: 'MCP HTTP URL must not contain embedded credentials',
    })
  }
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '')
  if (!opts.allowLoopback) {
    if (host === 'localhost' || host === 'localhost.localdomain' || host.endsWith('.local') || host.endsWith('.internal')) {
      throw new RuntimeSandboxError('policy_violation', {
        runtimeId: 'mcp-http',
        detail: `SSRF guard blocked private/local MCP HTTP host '${host}'`,
      })
    }
    if (isIP(host) !== 0 && isPrivateMcpIp(host)) {
      throw new RuntimeSandboxError('policy_violation', {
        runtimeId: 'mcp-http',
        detail: `SSRF guard blocked private IP MCP HTTP host '${host}'`,
      })
    }
    if (isIP(host) === 0) {
      const resolver = opts.dnsResolver ?? defaultMcpDnsResolver
      try {
        const ips = await resolver(host)
        if (ips.length === 0 || ips.some(ip => isPrivateMcpIp(ip))) {
          throw new RuntimeSandboxError('policy_violation', {
            runtimeId: 'mcp-http',
            detail: `SSRF guard blocked MCP HTTP host '${host}' resolving to private IP`,
          })
        }
      } catch (err) {
        if (err instanceof RuntimeSandboxError) throw err
        throw new RuntimeSandboxError('policy_violation', {
          runtimeId: 'mcp-http',
          detail: `SSRF guard DNS check failed for MCP HTTP host '${host}'`,
        })
      }
    }
  }
  return parsed
}

function jsonSchemaNodeToZod(node: unknown): z.ZodTypeAny {
  if (!node || typeof node !== 'object' || Array.isArray(node)) {
    return z.unknown()
  }
  const schema = node as Record<string, unknown>
  const desc = typeof schema.description === 'string' ? schema.description : undefined
  const withDesc = <T extends z.ZodTypeAny>(s: T): T => (desc ? s.describe(desc) : s)

  if (Array.isArray(schema.enum) && schema.enum.length > 0) {
    const vals = schema.enum
    if (vals.every((v): v is string => typeof v === 'string')) {
      return withDesc(z.enum(vals as [string, ...string[]]))
    }
    const literals = vals.map(v => z.literal(v as string | number | boolean | null))
    if (literals.length === 1) return withDesc(literals[0]!)
    return withDesc(z.union(literals as unknown as [z.ZodTypeAny, z.ZodTypeAny, ...z.ZodTypeAny[]]))
  }

  const unions = (Array.isArray(schema.anyOf) ? schema.anyOf : Array.isArray(schema.oneOf) ? schema.oneOf : null)
  if (unions && unions.length > 0) {
    const members = unions.map(jsonSchemaNodeToZod)
    if (members.length === 1) return withDesc(members[0]!)
    return withDesc(z.union(members as [z.ZodTypeAny, z.ZodTypeAny, ...z.ZodTypeAny[]]))
  }

  const typeVal = Array.isArray(schema.type)
    ? schema.type.find(t => t !== 'null') ?? schema.type[0]
    : schema.type

  if (typeVal === 'string') {
    let s = z.string()
    if (typeof schema.minLength === 'number') s = s.min(schema.minLength)
    if (typeof schema.maxLength === 'number') s = s.max(schema.maxLength)
    return withDesc(s)
  }
  if (typeVal === 'integer') {
    let n = z.number().int()
    if (typeof schema.minimum === 'number') n = n.min(schema.minimum)
    if (typeof schema.maximum === 'number') n = n.max(schema.maximum)
    return withDesc(n)
  }
  if (typeVal === 'number') {
    let n = z.number()
    if (typeof schema.minimum === 'number') n = n.min(schema.minimum)
    if (typeof schema.maximum === 'number') n = n.max(schema.maximum)
    return withDesc(n)
  }
  if (typeVal === 'boolean') {
    return withDesc(z.boolean())
  }
  if (typeVal === 'array') {
    return withDesc(z.array(jsonSchemaNodeToZod(schema.items)))
  }
  if (typeVal === 'object' || (schema.properties && typeof schema.properties === 'object')) {
    const props = (schema.properties && typeof schema.properties === 'object' && !Array.isArray(schema.properties))
      ? (schema.properties as Record<string, unknown>)
      : {}
    const requiredSet = new Set(Array.isArray(schema.required) ? schema.required.filter((r): r is string => typeof r === 'string') : [])
    const shape: Record<string, z.ZodTypeAny> = {}
    for (const [key, propSchema] of Object.entries(props)) {
      const child = jsonSchemaNodeToZod(propSchema)
      shape[key] = requiredSet.has(key) ? child : child.optional()
    }
    const baseObj = z.object(shape)
    return withDesc(schema.additionalProperties === false ? baseObj.strict() : baseObj.passthrough())
  }

  return withDesc(z.unknown())
}

export function jsonSchemaToZod(
  schema: Record<string, unknown> | undefined,
): z.ZodType<Record<string, unknown>, z.ZodTypeDef, unknown> {
  if (!schema || typeof schema !== 'object') {
    return z.record(z.string(), z.unknown())
  }
  if (schema.type === 'object' || schema.properties) {
    return jsonSchemaNodeToZod(schema) as z.ZodType<Record<string, unknown>, z.ZodTypeDef, unknown>
  }
  return z.record(z.string(), z.unknown())
}

export function assertSensitivityAllowedForTool(
  tool: Pick<RegisteredMcpTool, 'name' | 'sensitivityCeiling'>,
  ctx?: McpToolExecuteContext,
): void {
  if (!ctx) return
  const taintSens = ctx.taintTags && ctx.taintTags.length > 0
    ? sensitivityFromTaintTags(ctx.taintTags, 'normal')
    : 'normal'
  if (!isSensitivityPermitted(taintSens, tool.sensitivityCeiling)) {
    throw new RuntimeSandboxError('policy_violation', {
      runtimeId: tool.name,
      detail: `MCP tool '${tool.name}' sensitivityCeiling '${tool.sensitivityCeiling}' forbids caller taint '${taintSens}'`,
    })
  }
  if (ctx.maxSensitivity && !isSensitivityPermitted(tool.sensitivityCeiling, ctx.maxSensitivity)) {
    throw new RuntimeSandboxError('policy_violation', {
      runtimeId: tool.name,
      detail: `MCP tool '${tool.name}' sensitivityCeiling '${tool.sensitivityCeiling}' exceeds caller maxSensitivity '${ctx.maxSensitivity}'`,
    })
  }
}

export function assertApprovalForTool(
  tool: Pick<RegisteredMcpTool, 'name' | 'serverId' | 'readOnly' | 'requiresApproval'>,
  args: Record<string, unknown>,
  ctx?: McpToolExecuteContext,
): void {
  if (!ctx) return
  if (ctx.policyGate) {
    const verdict = ctx.policyGate.evaluateToolCall({
      owner: ctx.owner ?? 'owner',
      tool: tool.name,
      args,
      toolKind: tool.readOnly ? 'read' : 'write',
      connector: tool.serverId,
      taintTags: ctx.taintTags,
    })
    if (verdict.decision !== 'always_allow') {
      const code = verdict.decision === 'require_approval' ? 'policy_approval_required' : 'policy_denied'
      throw new ToolPolicyBlockedError(code, tool.name, verdict.reason)
    }
    return
  }
  if (tool.requiresApproval && (ctx.enforceApproval || ctx.approved === false) && ctx.approved !== true) {
    throw new ToolPolicyBlockedError(
      'policy_approval_required',
      tool.name,
      `MCP tool '${tool.name}' requires explicit approval before execution`,
    )
  }
}

export function parseAgentMcpServerEntry(entry: unknown): AgentMcpServerFilter | null {
  if (typeof entry === 'string') {
    const trimmed = entry.trim()
    return trimmed ? { server: trimmed } : null
  }
  if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
    const obj = entry as Record<string, unknown>
    const rawName = obj.server ?? obj.name ?? obj.id
    if (typeof rawName !== 'string' || !rawName.trim()) return null
    const allowTools = Array.isArray(obj.allowTools)
      ? obj.allowTools.filter((v): v is string => typeof v === 'string')
      : undefined
    const denyTools = Array.isArray(obj.denyTools)
      ? obj.denyTools.filter((v): v is string => typeof v === 'string')
      : undefined
    const maxSensitivity =
      obj.maxSensitivity === 'normal' || obj.maxSensitivity === 'unknown' || obj.maxSensitivity === 'l4'
        ? obj.maxSensitivity
        : undefined
    return {
      server: rawName.trim(),
      allowTools,
      denyTools,
      maxSensitivity,
    }
  }
  return null
}

export function parseMcpToolResult(res: unknown): unknown {
  if (!res || typeof res !== 'object') return res
  const record = res as {
    isError?: boolean
    structuredContent?: unknown
    content?: Array<{ type?: string; text?: string }>
  }
  if (record.structuredContent !== undefined && !record.isError) {
    return record.structuredContent
  }
  const textParts = (record.content ?? [])
    .filter(c => c.type === 'text' && typeof c.text === 'string')
    .map(c => c.text!)
  const combined = textParts.join('\n')
  if (record.isError) {
    throw new Error(combined || 'Remote MCP tool returned an error')
  }
  if (combined) {
    try {
      return JSON.parse(combined) as unknown
    } catch {
      return { text: combined }
    }
  }
  return res
}
