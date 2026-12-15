import { immutableSet } from '../../core/sdk/collections.ts'
import { existsSync } from 'node:fs'
import { basename, relative, resolve } from 'node:path'
import {
  type BeforeToolCallDecision,
  type BeforeToolCallPayload,
  type HookRegistration,
  type PolicyGatePort,
  ToolPolicyBlockedError,
} from '../../core/sdk/index.ts'

export type SealedTargetKind = 'sealed_test' | 'sealed_config'

export interface SealedMutationViolation {
  readonly kind: SealedTargetKind
  readonly relPath: string
  readonly toolName: string
  readonly reason: string
}

export interface SealedTestGuardOptions {
  readonly defaultWorkspaceRoot?: string
  readonly allowedWorkspaceRoots?: readonly string[]
  /** Host-level explicit unlock (never populated from untrusted LLM tool arguments). */
  readonly allowSealedTestMutation?: boolean
  /** Optional host-managed set of sessionIds explicitly authorized by the owner to edit sealed tests/configs. */
  readonly authorizedSealedSessionIds?: ReadonlySet<string>
  /** Optional PolicyGate lookup for explicit `targetPattern === 'sealed_test_mutation'` allow rules. */
  readonly policyGate?: PolicyGatePort
}

const SEALED_TEST_FILE_RE = /\.(?:test|spec)\.(?:[cm]?[jt]sx?)$/iu
const SEALED_TEST_DIR_RE = /(?:^|\/)__tests__\//u
const SEALED_CONFIG_BASENAME_RE =
  /^(?:tsconfig(?:\..+)?\.json|(?:vitest|jest|playwright)\.config\.(?:[cm]?[jt]s|json)|\.eslintrc(?:\..+)?|eslint\.config\.[cm]?[jt]s|biome\.jsonc?)$/iu

const SEALED_INLINE_TOKEN_RE =
  /(?:[A-Za-z0-9_./-]+\.(?:test|spec)\.(?:[cm]?[jt]sx?)|(?:^|[\s'"/])__tests__\/[A-Za-z0-9_./-]+|\btsconfig(?:\.[A-Za-z0-9_.-]+)?\.json\b|\b(?:vitest|jest|playwright)\.config\.(?:[cm]?[jt]s|json)\b)/iu

const DIRECT_DESTRUCTIVE_BINS = immutableSet(['rm', 'unlink', 'mv', 'cp', 'truncate', 'dd', 'tee'])
const SHELL_OR_SCRIPT_BINS = immutableSet(['sh', 'bash', 'zsh', 'dash', 'ksh', 'python', 'python3', 'node', 'ruby', 'perl'])
const SCRIPT_MUTATION_PRIMITIVE_RE =
  /(?:writeFileSync|writeFile|appendFileSync|appendFile|unlinkSync|unlink|rmSync|\brm\s+|\bmv\s+|\bcp\s+|\btee\s+|\bsed\s+-i|\bperl\s+-[a-z]*i|open\s*\([^)]*['"][wa]['"]|>>?)/u

export function classifySealedRelativePath(relPath: string): SealedTargetKind | null {
  const normalized = relPath.replace(/\\/g, '/').replace(/^\.\/+/u, '').trim()
  if (!normalized || normalized === '/dev/null') return null
  const base = basename(normalized)
  if (SEALED_CONFIG_BASENAME_RE.test(base)) {
    return 'sealed_config'
  }
  if (SEALED_TEST_FILE_RE.test(base) || SEALED_TEST_DIR_RE.test(normalized)) {
    return 'sealed_test'
  }
  return null
}

function stripUnifiedDiffPath(raw: string): string | null {
  const token = raw.trim().split('\t')[0]?.trim() ?? ''
  if (!token || token === '/dev/null') return null
  if (token.startsWith('a/') || token.startsWith('b/')) return token.slice(2)
  return token
}

export function extractUnifiedDiffCandidatePaths(patchText: string): Array<{
  oldPath: string | null
  newPath: string | null
}> {
  const lines = patchText.replace(/\r\n/g, '\n').split('\n')
  const entries: Array<{ oldPath: string | null; newPath: string | null }> = []
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!
    if (!line.startsWith('--- ')) continue
    const next = lines[i + 1] ?? ''
    if (!next.startsWith('+++ ')) continue
    entries.push({
      oldPath: stripUnifiedDiffPath(line.slice(4)),
      newPath: stripUnifiedDiffPath(next.slice(4)),
    })
    i += 1
  }
  return entries
}

function formatSealedViolationReason(kind: SealedTargetKind, relPath: string): string {
  const label = kind === 'sealed_test' ? 'existing test file' : 'existing build/test config'
  return `SEALED_TEST_GUARD: Modifying or deleting ${label} '${relPath}' is forbidden without explicit owner authorization ('sealed_test_mutation'). Fix the production implementation instead of altering existing tests or compiler configuration.`
}

function hasExplicitPolicyAllowRule(policyGate: PolicyGatePort | undefined, owner: string): boolean {
  if (!policyGate) return false
  const maybeWithList = policyGate as PolicyGatePort & {
    listToolRules?: (
      ownerId: string,
      scopeLevel?: string,
    ) => ReadonlyArray<{ targetPattern: string; effect: string }>
  }
  if (typeof maybeWithList.listToolRules !== 'function') return false
  try {
    return maybeWithList
      .listToolRules(owner, 'tool')
      .some((r) => r.targetPattern === 'sealed_test_mutation' && r.effect === 'always_allow')
  } catch {
    return false
  }
}

export function isSealedMutationAuthorized(params: {
  guardOpts?: SealedTestGuardOptions
  owner?: string
  sessionId?: string
  source?: string
  ctxAllowSealedTestMutation?: boolean
  ctxPolicyGate?: PolicyGatePort
}): boolean {
  if (params.guardOpts?.allowSealedTestMutation === true) return true
  if (params.ctxAllowSealedTestMutation === true) return true
  if (params.source === 'owner_ui' || params.source === 'owner_local') return true
  if (params.sessionId && params.guardOpts?.authorizedSealedSessionIds?.has(params.sessionId)) {
    return true
  }
  const owner = params.owner ?? 'owner'
  if (hasExplicitPolicyAllowRule(params.ctxPolicyGate ?? params.guardOpts?.policyGate, owner)) {
    return true
  }
  return false
}

function checkExistingSealedPath(
  workspaceRoot: string | undefined,
  rawCandidatePath: string,
  toolName: string,
): SealedMutationViolation | null {
  const cleaned = rawCandidatePath.trim()
  if (!cleaned) return null
  const baseRoot = workspaceRoot ? resolve(workspaceRoot) : process.cwd()
  const fullPath = resolve(baseRoot, cleaned)
  const relPath = relative(baseRoot, fullPath).replace(/\\/g, '/')
  const effectiveRel = relPath.startsWith('..') ? cleaned.replace(/\\/g, '/') : relPath
  const kind = classifySealedRelativePath(effectiveRel)
  if (!kind) return null
  if (!existsSync(fullPath)) {
    // Creating a brand-new test file (TDD) is permitted; only existing sealed files are write-protected.
    return null
  }
  return {
    kind,
    relPath: effectiveRel,
    toolName,
    reason: formatSealedViolationReason(kind, effectiveRel),
  }
}

export function inspectToolForSealedViolation(params: {
  toolName: string
  args: Record<string, unknown>
  workspaceRoot?: string
}): SealedMutationViolation | null {
  const { toolName, args } = params
  const argRoot = typeof args.workspaceRoot === 'string' && args.workspaceRoot.trim()
    ? args.workspaceRoot.trim()
    : params.workspaceRoot

  if (toolName === 'file_edit' || toolName === 'edit_file' || toolName === 'write_file') {
    const rawPath =
      (typeof args.path === 'string' && args.path)
      || (typeof args.filePath === 'string' && args.filePath)
      || (typeof args.target_file === 'string' && args.target_file)
      || ''
    if (!rawPath) return null
    return checkExistingSealedPath(argRoot, rawPath, toolName)
  }

  if (toolName === 'apply_patch') {
    const patch = typeof args.patch === 'string' ? args.patch : ''
    if (!patch) return null
    for (const entry of extractUnifiedDiffCandidatePaths(patch)) {
      if (entry.oldPath) {
        const vOld = checkExistingSealedPath(argRoot, entry.oldPath, toolName)
        if (vOld) return vOld
      }
      if (entry.newPath) {
        const vNew = checkExistingSealedPath(argRoot, entry.newPath, toolName)
        if (vNew) return vNew
      }
    }
    return null
  }

  if (toolName === 'run_in_sandbox') {
    if (args.readOnly === true) return null
    const rawCommand = typeof args.command === 'string' ? args.command.trim() : ''
    if (!rawCommand) return null
    const bin = basename(rawCommand).toLowerCase()
    const argv = Array.isArray(args.args) ? args.args.map((a) => String(a)) : []

    if (DIRECT_DESTRUCTIVE_BINS.has(bin)) {
      for (const arg of argv) {
        if (arg.startsWith('-')) continue
        const v = checkExistingSealedPath(argRoot, arg, toolName)
        if (v) return v
        const kind = classifySealedRelativePath(arg)
        if (kind) {
          return {
            kind,
            relPath: arg,
            toolName,
            reason: formatSealedViolationReason(kind, arg),
          }
        }
      }
    }

    if ((bin === 'sed' || bin === 'perl') && argv.some((a) => /^-[A-Za-z]*i/u.test(a))) {
      for (const arg of argv) {
        if (arg.startsWith('-')) continue
        const v = checkExistingSealedPath(argRoot, arg, toolName)
        if (v) return v
      }
    }

    const joined = `${rawCommand} ${argv.join(' ')}`
    if (SHELL_OR_SCRIPT_BINS.has(bin) && SCRIPT_MUTATION_PRIMITIVE_RE.test(joined)) {
      const m = SEALED_INLINE_TOKEN_RE.exec(joined)
      if (m) {
        const token = m[0].trim().replace(/^['"]+|['"]+$/gu, '')
        const v = checkExistingSealedPath(argRoot, token, toolName)
        if (v) return v
        const kind = classifySealedRelativePath(token)
        if (kind) {
          return {
            kind,
            relPath: token,
            toolName,
            reason: formatSealedViolationReason(kind, token),
          }
        }
      }
    }
  }

  return null
}

export function enforceSealedCodingToolGuard(
  toolName: string,
  workspaceRoot: string,
  args: Record<string, unknown>,
  ctx: unknown,
  guardOpts?: SealedTestGuardOptions,
): void {
  const rec = (ctx && typeof ctx === 'object' ? ctx : {}) as {
    owner?: string
    sessionId?: string
    source?: string
    isAgentTurn?: boolean
    role?: string
    agentSpecId?: string
    allowSealedTestMutation?: boolean
    policyGate?: PolicyGatePort
  }
  // Enforce on agent turns (`isAgentTurn: true`, `source: 'agent'`, `coding-worker`, or explicit coder role)
  const isAgentExecution =
    rec.isAgentTurn === true
    || rec.source === 'agent'
    || rec.agentSpecId === 'coding-worker'
    || rec.role === 'coder'
  if (!isAgentExecution) return

  if (
    isSealedMutationAuthorized({
      guardOpts,
      owner: rec.owner,
      sessionId: rec.sessionId,
      source: rec.source,
      ctxAllowSealedTestMutation: rec.allowSealedTestMutation,
      ctxPolicyGate: rec.policyGate,
    })
  ) {
    return
  }

  const violation = inspectToolForSealedViolation({
    toolName,
    args,
    workspaceRoot,
  })
  if (violation) {
    throw new ToolPolicyBlockedError('policy_denied', toolName, violation.reason)
  }
}

export function createSealedTestGuardHook(
  guardOpts?: SealedTestGuardOptions,
): HookRegistration<'beforeToolCall'> {
  const defaultRoot =
    guardOpts?.defaultWorkspaceRoot
    ?? guardOpts?.allowedWorkspaceRoots?.[0]

  return {
    id: 'coding:sealed-test-and-config-guard',
    event: 'beforeToolCall',
    priority: 20,
    failMode: 'closed',
    kind: 'in_process',
    handler: (payload: BeforeToolCallPayload): BeforeToolCallDecision | void => {
      if (
        isSealedMutationAuthorized({
          guardOpts,
          owner: payload.owner,
          sessionId: payload.sessionId,
          source: payload.source,
        })
      ) {
        return undefined
      }
      const violation = inspectToolForSealedViolation({
        toolName: payload.toolName,
        args: payload.args ?? {},
        workspaceRoot: payload.cwd ?? defaultRoot,
      })
      if (!violation) return undefined
      return {
        decision: 'deny',
        block: true,
        reason: violation.reason,
      }
    },
  }
}
