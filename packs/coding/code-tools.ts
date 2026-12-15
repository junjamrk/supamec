import { existsSync } from 'node:fs'
import { isAbsolute, join, resolve } from 'node:path'
import { z } from 'zod'
import {
  type CanonicalToolDescriptor,
  type GroundingReceipt,
  type McpShapeTool,
  type PolicyGatePort,
  type SandboxBinaryResolver,
  type SandboxCommandRunner,
  ToolPolicyBlockedError,
} from '../../core/sdk/index.ts'
import {
  fileEdit,
  fileRead,
  gitCommitWorktree,
  gitDiff,
  gitLog,
  gitStatus,
  gitSyncBranch,
  repoMap,
  repoSearch,
  type FileEditResult,
  type FileReadResult,
  type GitCommitWorktreeResult,
  type GitLogEntry,
  type GitSyncBranchResult,
  type RepoMapEntry,
  type RepoSearchMatch,
  type RepoSearchResult,
} from './code-ops.ts'
import {
  applyPatch,
  runInSandbox,
  type ApplyPatchResult,
  type RunInSandboxResult,
} from './code-patch.ts'
import {
  assertAllowedWorkspaceRoot,
  resolveSafeRepoPath,
} from './code-paths.ts'
import {
  enforceSealedCodingToolGuard,
  isSealedMutationAuthorized,
  type SealedTestGuardOptions,
} from './sealed-test-guard.ts'

export {
  applyPatch,
  assertAllowedWorkspaceRoot,
  fileEdit,
  fileRead,
  gitCommitWorktree,
  gitDiff,
  gitLog,
  gitStatus,
  gitSyncBranch,
  repoMap,
  repoSearch,
  resolveSafeRepoPath,
  runInSandbox,
}
export type {
  ApplyPatchResult,
  FileEditResult,
  FileReadResult,
  GitCommitWorktreeResult,
  GitLogEntry,
  GitSyncBranchResult,
  RepoMapEntry,
  RepoSearchMatch,
  RepoSearchResult,
  RunInSandboxResult,
}

export interface CreateCodingToolsOptions extends SealedTestGuardOptions {
  defaultWorkspaceRoot?: string
  allowedWorkspaceRoots?: readonly string[]
  getActiveWorkspaceRoot?: () => string | null | undefined
  requireWorktree?: boolean
  binaryResolver?: SandboxBinaryResolver
  /** Test-only injectable command runner exclusively for NESTED_SEATBELT test environments. */
  commandRunner?: SandboxCommandRunner
}

type CodingPackTool<I, O> = McpShapeTool<I, O> &
  Pick<
    CanonicalToolDescriptor<I, O>,
    'source' | 'category' | 'defaultPolicy' | 'sandboxRequirement' | 'selfSandboxed' | 'replay' | 'groundingExtractor'
  >

function enforceCodingPolicyGate(
  toolName: string,
  toolKind: 'read' | 'write' | 'exec',
  workspaceRoot: string,
  args: Record<string, unknown>,
  ctx: unknown,
): void {
  if (!ctx || typeof ctx !== 'object') return
  const rec = ctx as {
    owner?: string
    policyGate?: PolicyGatePort
    taintTags?: readonly string[]
    site?: string
    scopeChain?: readonly string[]
  }
  if (!rec.policyGate) return
  const verdict = rec.policyGate.evaluateToolCall({
    owner: rec.owner ?? 'owner',
    tool: toolName,
    args,
    toolKind,
    cwd: workspaceRoot,
    site: rec.site,
    scopeChain: rec.scopeChain,
    taintTags: rec.taintTags,
  })
  if (verdict.decision !== 'always_allow') {
    const code = verdict.decision === 'require_approval' ? 'policy_approval_required' : 'policy_denied'
    throw new ToolPolicyBlockedError(code, toolName, verdict.reason)
  }
}

function assertWorktreeIfRequired(workspaceRoot: string, requireWorktree?: boolean): void {
  if (!requireWorktree) return
  if (!existsSync(join(workspaceRoot, '.git'))) {
    throw new Error(`Coding write/exec requires an initialized git worktree at '${workspaceRoot}'`)
  }
}

export function createCodingTools(
  optsOrDefaultRoot?: string | CreateCodingToolsOptions,
): readonly McpShapeTool[] {
  const opts: CreateCodingToolsOptions = typeof optsOrDefaultRoot === 'string'
    ? { defaultWorkspaceRoot: optsOrDefaultRoot, allowedWorkspaceRoots: [optsOrDefaultRoot] }
    : (optsOrDefaultRoot ?? {})
  const defaultWorkspaceRoot = opts.defaultWorkspaceRoot
  const explicitAllowedRoots = opts.allowedWorkspaceRoots && opts.allowedWorkspaceRoots.length > 0
    ? opts.allowedWorkspaceRoots
    : null

  const normalizeOptionalWorkspaceRoot = (raw?: string): string | undefined => {
    const trimmed = raw?.trim()
    if (
      !trimmed
      || trimmed === '.'
      || trimmed === './'
      || trimmed === 'workspaceRoot'
      || trimmed === 'allowedWorkspaceRoots'
    ) {
      return undefined
    }
    return trimmed
  }

  const optionalWorkspaceRootField = z
    .string()
    .optional()
    .describe('Omit to use the active session worktree.')

  const rootOf = (inputRoot?: string, ctx?: unknown) => {
    const ctxCwd = (ctx && typeof ctx === 'object' && typeof (ctx as { cwd?: unknown }).cwd === 'string')
      ? (ctx as { cwd: string }).cwd.trim() || undefined
      : undefined
    const dynamicActiveRoot = opts.getActiveWorkspaceRoot?.()?.trim() || undefined
    const effectiveAllowedRoots = explicitAllowedRoots
      ?? (
        dynamicActiveRoot || defaultWorkspaceRoot || ctxCwd
          ? [
              ...(dynamicActiveRoot ? [dynamicActiveRoot] : []),
              ...(defaultWorkspaceRoot ? [defaultWorkspaceRoot] : []),
              ...(ctxCwd ? [ctxCwd] : []),
            ]
          : [process.cwd()]
      )
    let sessionBaseRoot: string | undefined
    if (ctxCwd) {
      try {
        sessionBaseRoot = assertAllowedWorkspaceRoot(ctxCwd, effectiveAllowedRoots)
      } catch {
        sessionBaseRoot = undefined
      }
    }
    const baseRoot = sessionBaseRoot ?? defaultWorkspaceRoot ?? dynamicActiveRoot ?? effectiveAllowedRoots[0] ?? process.cwd()
    const trimmed = normalizeOptionalWorkspaceRoot(inputRoot)
    if (trimmed && trimmed.replace(/\\/g, '/').split('/').includes('..')) {
      return assertAllowedWorkspaceRoot(trimmed, effectiveAllowedRoots)
    }
    const candidate = !trimmed
      ? baseRoot
      : isAbsolute(trimmed)
        ? trimmed
        : resolve(baseRoot, trimmed)
    return assertAllowedWorkspaceRoot(candidate, effectiveAllowedRoots)
  }

  const repoSearchTool: CodingPackTool<{
    workspaceRoot?: string
    query: string
    path?: string
    maxMatches?: number
    caseSensitive?: boolean
    regex?: boolean
  }, RepoSearchResult> = {
    name: 'repo_search',
    description: 'Search repository files by text or regex in the active workspace (omit workspaceRoot).',
    readOnly: true,
    source: 'pack:coding',
    category: 'read',
    defaultPolicy: 'always_allow',
    sandboxRequirement: 'seatbelt_ro',
    replay: 'safe',
    groundingExtractor: (args, res): readonly GroundingReceipt[] => [
      { kind: 'local_tool', ref: `repo_search:${args.query}`, summary: `matches=${res.count}` },
    ],
    inputSchema: z.object({
      query: z.string().min(1).max(300),
      path: z.string().optional(),
      maxMatches: z.number().int().min(1).max(200).optional(),
      caseSensitive: z.boolean().optional(),
      regex: z.boolean().optional(),
      workspaceRoot: optionalWorkspaceRootField,
    }).strict(),
    execute(input, ctx) {
      const normalized = {
        ...input,
        path: input.path?.trim() || undefined,
        workspaceRoot: normalizeOptionalWorkspaceRoot(input.workspaceRoot),
      }
      const root = rootOf(normalized.workspaceRoot, ctx)
      enforceCodingPolicyGate('repo_search', 'read', root, normalized as unknown as Record<string, unknown>, ctx)
      return repoSearch(root, normalized)
    },
  }

  const fileReadTool: CodingPackTool<{
    workspaceRoot?: string
    path: string
    startLine?: number
    endLine?: number
    maxLines?: number
  }, FileReadResult> = {
    name: 'file_read',
    description: 'Read a repository file by relative path (e.g. "src/pricing.js") in the active workspace.',
    readOnly: true,
    source: 'pack:coding',
    category: 'read',
    defaultPolicy: 'always_allow',
    sandboxRequirement: 'seatbelt_ro',
    replay: 'safe',
    groundingExtractor: (_args, res): readonly GroundingReceipt[] => [
      { kind: 'local_tool', ref: `file:${res.path}`, summary: `L${res.startLine}-${res.endLine}` },
    ],
    inputSchema: z.object({
      path: z.string().trim().min(1),
      startLine: z.number().int().min(1).optional(),
      endLine: z.number().int().min(1).optional(),
      maxLines: z.number().int().min(1).max(400).optional(),
      workspaceRoot: optionalWorkspaceRootField,
    }).strict(),
    execute(input, ctx) {
      const normalized = { ...input, workspaceRoot: normalizeOptionalWorkspaceRoot(input.workspaceRoot) }
      const root = rootOf(normalized.workspaceRoot, ctx)
      enforceCodingPolicyGate('file_read', 'read', root, normalized as unknown as Record<string, unknown>, ctx)
      return fileRead(root, normalized)
    },
  }

  const gitStatusTool: CodingPackTool<
    { workspaceRoot?: string },
    ReturnType<typeof gitStatus>
  > = {
    name: 'git_status',
    description: 'Read git status of the active workspace.',
    readOnly: true,
    source: 'pack:coding',
    category: 'read',
    defaultPolicy: 'always_allow',
    sandboxRequirement: 'seatbelt_ro',
    replay: 'safe',
    groundingExtractor: (_args, res): readonly GroundingReceipt[] => [
      { kind: 'local_tool', ref: `git_status:${res.branch || 'HEAD'}`, summary: `clean=${res.clean};entries=${res.entries.length}` },
    ],
    inputSchema: z.object({
      workspaceRoot: optionalWorkspaceRootField,
    }).strict(),
    execute(input, ctx) {
      const root = rootOf(input.workspaceRoot, ctx)
      enforceCodingPolicyGate('git_status', 'read', root, input as unknown as Record<string, unknown>, ctx)
      return gitStatus(root)
    },
  }

  const gitDiffTool: CodingPackTool<{
    workspaceRoot?: string
    staged?: boolean
    baseRef?: string
    path?: string
  }, { diff: string }> = {
    name: 'git_diff',
    description: 'Read git diff of the active workspace.',
    readOnly: true,
    source: 'pack:coding',
    category: 'read',
    defaultPolicy: 'always_allow',
    sandboxRequirement: 'seatbelt_ro',
    replay: 'safe',
    groundingExtractor: (_args, res): readonly GroundingReceipt[] => [
      { kind: 'local_tool', ref: 'git_diff', summary: `bytes=${res.diff.length}` },
    ],
    inputSchema: z.object({
      staged: z.boolean().optional(),
      baseRef: z.string().optional(),
      path: z.string().optional(),
      workspaceRoot: optionalWorkspaceRootField,
    }).strict(),
    execute(input, ctx) {
      const normalized = {
        ...input,
        baseRef: input.baseRef?.trim() || undefined,
        path: input.path?.trim() || undefined,
        workspaceRoot: normalizeOptionalWorkspaceRoot(input.workspaceRoot),
      }
      const root = rootOf(normalized.workspaceRoot, ctx)
      enforceCodingPolicyGate('git_diff', 'read', root, normalized as unknown as Record<string, unknown>, ctx)
      return gitDiff(root, normalized)
    },
  }

  const gitLogTool: CodingPackTool<{
    workspaceRoot?: string
    limit?: number
    ref?: string
    path?: string
  }, { commits: GitLogEntry[] }> = {
    name: 'git_log',
    description: 'Read-only isolated git log for workspaceRoot.',
    readOnly: true,
    source: 'pack:coding',
    category: 'read',
    defaultPolicy: 'always_allow',
    sandboxRequirement: 'seatbelt_ro',
    replay: 'safe',
    groundingExtractor: (_args, res): readonly GroundingReceipt[] => [
      { kind: 'local_tool', ref: `git_log:${res.commits[0]?.sha ?? 'empty'}`, summary: `commits=${res.commits.length}` },
    ],
    inputSchema: z.object({
      limit: z.number().int().min(1).max(100).optional(),
      ref: z.string().optional(),
      path: z.string().optional(),
      workspaceRoot: optionalWorkspaceRootField,
    }).strict(),
    execute(input, ctx) {
      const normalized = {
        ...input,
        ref: input.ref?.trim() || undefined,
        path: input.path?.trim() || undefined,
        workspaceRoot: normalizeOptionalWorkspaceRoot(input.workspaceRoot),
      }
      const root = rootOf(normalized.workspaceRoot, ctx)
      enforceCodingPolicyGate('git_log', 'read', root, normalized as unknown as Record<string, unknown>, ctx)
      return gitLog(root, normalized)
    },
  }

  const repoMapTool: CodingPackTool<{
    workspaceRoot?: string
    maxFiles?: number
  }, { files: RepoMapEntry[] }> = {
    name: 'repo_map',
    description: 'Read-only repository symbol & import map for workspaceRoot.',
    readOnly: true,
    source: 'pack:coding',
    category: 'read',
    defaultPolicy: 'always_allow',
    sandboxRequirement: 'seatbelt_ro',
    replay: 'safe',
    groundingExtractor: (_args, res): readonly GroundingReceipt[] => [
      { kind: 'local_tool', ref: 'repo_map', summary: `files=${res.files.length}` },
    ],
    inputSchema: z.object({
      workspaceRoot: z.string().trim().min(1).optional(),
      maxFiles: z.number().int().min(1).max(500).optional(),
    }).strict(),
    execute(input, ctx) {
      const root = rootOf(input.workspaceRoot, ctx)
      enforceCodingPolicyGate('repo_map', 'read', root, input as unknown as Record<string, unknown>, ctx)
      return repoMap(root, input)
    },
  }

  const fileEditTool: CodingPackTool<{
    workspaceRoot?: string
    path: string
    oldText: string
    newText: string
    replaceAll?: boolean
  }, FileEditResult> = {
    name: 'file_edit',
    description: 'Edit an existing file by relative path in the active workspace: oldText must match existing file lines verbatim and newText replaces it.',
    readOnly: false,
    source: 'pack:coding',
    category: 'local_write',
    defaultPolicy: 'require_approval',
    sandboxRequirement: 'seatbelt_rw',
    replay: 'unsafe',
    groundingExtractor: (_args, res): readonly GroundingReceipt[] => [
      { kind: 'local_tool', ref: `file_edit:${res.path}`, summary: `replacements=${res.replacements}` },
    ],
    inputSchema: z.object({
      path: z.string().trim().min(1),
      oldText: z.string().min(1),
      newText: z.string(),
      replaceAll: z.boolean().optional(),
      workspaceRoot: optionalWorkspaceRootField,
    }).strict(),
    execute(input, ctx) {
      const normalized = { ...input, workspaceRoot: normalizeOptionalWorkspaceRoot(input.workspaceRoot) }
      const root = rootOf(normalized.workspaceRoot, ctx)
      assertWorktreeIfRequired(root, opts.requireWorktree)
      enforceCodingPolicyGate('file_edit', 'write', root, normalized as unknown as Record<string, unknown>, ctx)
      enforceSealedCodingToolGuard('file_edit', root, normalized as unknown as Record<string, unknown>, ctx, opts)
      return fileEdit(root, normalized)
    },
  }

  const applyPatchTool: CodingPackTool<{
    workspaceRoot?: string
    patch: string
  }, ApplyPatchResult> = {
    name: 'apply_patch',
    description: 'Apply a unified diff patch atomically in the active workspace.',
    readOnly: false,
    source: 'pack:coding',
    category: 'local_write',
    defaultPolicy: 'require_approval',
    sandboxRequirement: 'seatbelt_rw',
    replay: 'unsafe',
    groundingExtractor: (_args, res): readonly GroundingReceipt[] => [
      { kind: 'local_tool', ref: 'apply_patch', summary: `applied=${res.appliedFiles.length}` },
    ],
    inputSchema: z.object({
      patch: z.string().min(1).max(512_000),
      workspaceRoot: optionalWorkspaceRootField,
    }).strict(),
    execute(input, ctx) {
      const root = rootOf(input.workspaceRoot, ctx)
      assertWorktreeIfRequired(root, opts.requireWorktree)
      enforceCodingPolicyGate('apply_patch', 'write', root, input as unknown as Record<string, unknown>, ctx)
      enforceSealedCodingToolGuard('apply_patch', root, input as unknown as Record<string, unknown>, ctx, opts)
      return applyPatch(root, input)
    },
  }

  const runInSandboxTool: CodingPackTool<{
    workspaceRoot?: string
    command: string
    args?: string[]
    timeoutMs?: number
    readOnly?: boolean
  }, RunInSandboxResult> = {
    name: 'run_in_sandbox',
    description: 'Run the repository build or test runner inside an OS Seatbelt sandbox in the active workspace.',
    readOnly: false,
    source: 'pack:coding',
    category: 'local_write',
    defaultPolicy: 'require_approval',
    sandboxRequirement: 'seatbelt_rw',
    selfSandboxed: true,
    replay: 'unsafe',
    groundingExtractor: (args, res): readonly GroundingReceipt[] => [
      { kind: 'local_tool', ref: `run_in_sandbox:${args.command}`, summary: `sandbox=${res.sandbox};exit=${String(res.exitCode)}` },
    ],
    inputSchema: z.object({
      command: z.string().trim().min(1).max(300),
      args: z.array(z.string()).max(64).optional(),
      timeoutMs: z.number().int().min(500).max(120_000).optional(),
      readOnly: z.boolean().optional(),
      workspaceRoot: optionalWorkspaceRootField,
    }).strict(),
    execute(input, ctx) {
      const normalized = { ...input, workspaceRoot: normalizeOptionalWorkspaceRoot(input.workspaceRoot) }
      const root = rootOf(normalized.workspaceRoot, ctx)
      assertWorktreeIfRequired(root, opts.requireWorktree)
      enforceCodingPolicyGate('run_in_sandbox', 'exec', root, normalized as unknown as Record<string, unknown>, ctx)
      enforceSealedCodingToolGuard('run_in_sandbox', root, normalized as unknown as Record<string, unknown>, ctx, opts)
      const rec = (ctx && typeof ctx === 'object' ? ctx : {}) as {
        commandRunner?: SandboxCommandRunner
        binaryResolver?: SandboxBinaryResolver
      }
      return runInSandbox(root, {
        ...normalized,
        binaryResolver: rec.binaryResolver ?? opts.binaryResolver,
        commandRunner: rec.commandRunner ?? opts.commandRunner,
      })
    },
  }

  const gitCommitWorktreeTool: CodingPackTool<{
    workspaceRoot?: string
    branch?: string
    files?: string[]
    message: string
  }, GitCommitWorktreeResult> = {
    name: 'git_commit_worktree',
    description: 'Create or switch a local worktree branch, stage non-test files, and commit locally without remote network push.',
    readOnly: false,
    source: 'pack:coding',
    category: 'local_write',
    defaultPolicy: 'require_approval',
    sandboxRequirement: 'seatbelt_rw',
    replay: 'unsafe',
    groundingExtractor: (_args, res): readonly GroundingReceipt[] => [
      {
        kind: 'local_tool',
        ref: `git_commit_worktree:${res.headSha}`,
        summary: `branch=${res.branch};files=${res.committedFiles.length}`,
      },
    ],
    inputSchema: z.object({
      branch: z.string().trim().min(1).max(128).optional(),
      files: z.array(z.string().trim().min(1)).max(200).optional(),
      message: z.string().trim().min(1).max(2_000),
      workspaceRoot: optionalWorkspaceRootField,
    }).strict(),
    execute(input, ctx) {
      const normalized = {
        ...input,
        branch: input.branch?.trim() || undefined,
        workspaceRoot: normalizeOptionalWorkspaceRoot(input.workspaceRoot),
      }
      const root = rootOf(normalized.workspaceRoot, ctx)
      assertWorktreeIfRequired(root, opts.requireWorktree)
      enforceCodingPolicyGate('git_commit_worktree', 'write', root, normalized as unknown as Record<string, unknown>, ctx)
      const rec = (ctx && typeof ctx === 'object' ? ctx : {}) as {
        owner?: string
        sessionId?: string
        source?: string
        allowSealedTestMutation?: boolean
        policyGate?: PolicyGatePort
      }
      const allowSealed = isSealedMutationAuthorized({
        guardOpts: opts,
        owner: rec.owner,
        sessionId: rec.sessionId,
        source: rec.source,
        ctxAllowSealedTestMutation: rec.allowSealedTestMutation,
        ctxPolicyGate: rec.policyGate,
      })
      return gitCommitWorktree(root, {
        branch: normalized.branch,
        files: normalized.files,
        message: normalized.message,
        requireLinkedWorktree: opts.requireWorktree,
        allowSealedTestMutation: allowSealed,
      })
    },
  }

  const gitSyncBranchTool: CodingPackTool<{
    workspaceRoot?: string
    remote?: string
    baseBranch: string
  }, GitSyncBranchResult> = {
    name: 'git_sync_branch',
    description: 'Fetch a configured remote baseBranch and rebase the current isolated worktree branch onto it.',
    readOnly: false,
    source: 'pack:coding',
    category: 'local_write',
    defaultPolicy: 'require_approval',
    sandboxRequirement: 'seatbelt_rw',
    replay: 'unsafe',
    groundingExtractor: (_args, res): readonly GroundingReceipt[] => [
      {
        kind: 'local_tool',
        ref: `git_sync_branch:${res.headSha}`,
        summary: `base=${res.baseSha};rebased=${String(res.rebased)}`,
      },
    ],
    inputSchema: z.object({
      remote: z.string().trim().min(1).max(64).optional(),
      baseBranch: z.string().trim().min(1).max(128),
      workspaceRoot: optionalWorkspaceRootField,
    }).strict(),
    execute(input, ctx) {
      const normalized = {
        ...input,
        remote: input.remote?.trim() || undefined,
        baseBranch: input.baseBranch.trim(),
        workspaceRoot: normalizeOptionalWorkspaceRoot(input.workspaceRoot),
      }
      const root = rootOf(normalized.workspaceRoot, ctx)
      assertWorktreeIfRequired(root, opts.requireWorktree)
      enforceCodingPolicyGate('git_sync_branch', 'write', root, normalized as unknown as Record<string, unknown>, ctx)
      return gitSyncBranch(root, {
        remote: normalized.remote,
        baseBranch: normalized.baseBranch,
        requireLinkedWorktree: opts.requireWorktree,
      })
    },
  }

  return [
    repoSearchTool as McpShapeTool,
    fileReadTool as McpShapeTool,
    gitStatusTool as McpShapeTool,
    gitDiffTool as McpShapeTool,
    gitLogTool as McpShapeTool,
    repoMapTool as McpShapeTool,
    fileEditTool as McpShapeTool,
    applyPatchTool as McpShapeTool,
    runInSandboxTool as McpShapeTool,
    gitCommitWorktreeTool as McpShapeTool,
    gitSyncBranchTool as McpShapeTool,
  ]
}
