import { z } from 'zod'
import {
  ToolPolicyBlockedError,
  type CanonicalToolDescriptor,
  type GroundingReceipt,
  type SkillLoaderPort,
  type ToolExecutionContext,
  type ToolRegistry,
} from '../tools/registry.ts'
import type { SkillLoader } from './loader.ts'

function resolveLoaderFromContext(
  explicitLoader: SkillLoader | undefined,
  ctx: ToolExecutionContext,
): SkillLoaderPort {
  if (explicitLoader) return explicitLoader
  if (ctx.skillLoader) return ctx.skillLoader
  throw new Error('SkillLoader is not configured on this host')
}

type SkillGrants = (context: ToolExecutionContext) => readonly string[]

export function createSkillTools(loader?: SkillLoader, grants?: SkillGrants): CanonicalToolDescriptor[] {
  function check(ctx: ToolExecutionContext, name: string, tool: string) {
    // `allowed-tools` limits the work done under a skill, not reading the skill itself. Core's own playbooks
    // list only the tools they use, and refusing to open them for that would hide every one of them.
    const blocked = tool === 'run_skill_script' && loader?.isToolAllowed(tool, [name]) === false
    if (grants && (!grants(ctx).includes(name) || blocked)) {
      throw new ToolPolicyBlockedError('policy_denied', tool, 'Skill not enabled for this session')
    }
  }

  const readSkillTool: CanonicalToolDescriptor<{ name?: string; action?: 'read' | 'list' }, unknown> = {
    name: 'read_skill',
    description: 'List installed SKILL.md playbooks or activate a skill by name (L1/L2 progressive disclosure).',
    readOnly: true,
    replay: 'safe',
    toolKind: 'read',
    source: 'skill:core',
    category: 'read',
    defaultPolicy: 'always_allow',
    sandboxRequirement: 'in_process_safe',
    groundingExtractor: (input): readonly GroundingReceipt[] => [
      { kind: 'local_tool', ref: `skill:${input.name ?? 'list'}` },
    ],
    inputSchema: z.object({
      name: z.string().trim().min(1).max(160).optional(),
      action: z.enum(['read', 'list']).optional(),
    }).strict(),
    async execute(input, ctx) {
      const activeLoader = resolveLoaderFromContext(loader, ctx)
      if (input.action === 'list' || !input.name) {
        const allowed = grants && new Set(grants(ctx))
        const skills = (await (activeLoader.listSkills?.() ?? [])).filter(s => !allowed || allowed.has(s.name))
        return { ok: true, count: skills.length, skills }
      }
      check(ctx, input.name, 'read_skill')
      const loaded = await (activeLoader.readSkill?.(input.name) ?? activeLoader.getSkill?.(input.name) ?? null)
      if (!loaded) {
        return { ok: false, error: `Skill not found: ${input.name}` }
      }
      if (typeof loaded === 'string') {
        return { ok: true, skill: { name: input.name, content: loaded } }
      }
      return { ok: true, skill: loaded }
    },
  }

  const readSkillReferenceTool: CanonicalToolDescriptor<{ name: string; relPath: string }, unknown> = {
    name: 'read_skill_reference',
    description: 'Read a reference/template file inside an activated skill directory (L3 disclosure with traversal guard).',
    readOnly: true,
    replay: 'safe',
    toolKind: 'read',
    source: 'skill:core',
    category: 'read',
    defaultPolicy: 'always_allow',
    sandboxRequirement: 'in_process_safe',
    groundingExtractor: (input): readonly GroundingReceipt[] => [
      { kind: 'local_tool', ref: `skill:${input.name}:${input.relPath}` },
    ],
    inputSchema: z.object({
      name: z.string().trim().min(1).max(160),
      relPath: z.string().trim().min(1).max(400),
    }).strict(),
    execute(input, ctx) {
      const activeLoader = resolveLoaderFromContext(loader, ctx) as SkillLoader
      check(ctx, input.name, 'read_skill_reference')
      if (typeof activeLoader.readSkillReference !== 'function') {
        throw new Error('SkillLoader.readSkillReference is not available on this host')
      }
      return { ok: true, ...activeLoader.readSkillReference(input.name, input.relPath) }
    },
  }

  const runSkillScriptTool: CanonicalToolDescriptor<{
    name: string
    relPath: string
    args?: string[]
    timeoutMs?: number
  }, unknown> = {
    name: 'run_skill_script',
    description: 'Execute a script under <skillDir>/scripts/ inside a read-only no-network OS sandbox (Seatbelt/bwrap) and return stdout/stderr.',
    readOnly: false,
    replay: 'unsafe',
    toolKind: 'exec',
    source: 'skill:core',
    category: 'local_write',
    defaultPolicy: 'require_approval', sandboxRequirement: 'seatbelt_ro', selfSandboxed: true,
    groundingExtractor: (input): readonly GroundingReceipt[] => [
      { kind: 'local_tool', ref: `skill_script:${input.name}:${input.relPath}` },
    ],
    inputSchema: z.object({
      name: z.string().trim().min(1).max(160),
      relPath: z.string().trim().min(1).max(400),
      args: z.array(z.string()).max(32).optional(),
      timeoutMs: z.number().int().min(500).max(60_000).optional(),
    }).strict(),
    execute(input, ctx) {
      check(ctx, input.name, 'run_skill_script')
      if (ctx.policyGate) {
        const verdict = ctx.policyGate.evaluateToolCall({
          owner: ctx.owner,
          tool: 'run_skill_script',
          args: input as unknown as Record<string, unknown>,
          toolKind: 'exec',
          taintTags: ctx.taintTags,
        })
        if (verdict.decision !== 'always_allow') {
          const code = verdict.decision === 'require_approval' ? 'policy_approval_required' : 'policy_denied'
          throw new ToolPolicyBlockedError(code, 'run_skill_script', verdict.reason)
        }
      }
      const activeLoader = resolveLoaderFromContext(loader, ctx) as SkillLoader
      if (typeof activeLoader.runSkillScript !== 'function') {
        throw new Error('SkillLoader.runSkillScript is not available on this host')
      }
      return activeLoader.runSkillScript(input.name, input.relPath, {
        args: input.args,
        timeoutMs: input.timeoutMs,
      })
    },
  }

  return [
    readSkillTool as CanonicalToolDescriptor,
    readSkillReferenceTool as CanonicalToolDescriptor,
    runSkillScriptTool as CanonicalToolDescriptor,
  ]
}

export function registerSkillTools(
  registry: ToolRegistry,
  loader?: SkillLoader,
  opts: { replace?: boolean; grants?: SkillGrants } = {},
): CanonicalToolDescriptor[] {
  const tools = createSkillTools(loader, opts.grants)
  registry.registerMany(tools, { replace: opts.replace })
  return tools
}
