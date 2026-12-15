import type { SandboxBinaryResolver } from '../runtime/sandbox.ts'
import type { SkillEntryLike } from '../tools/registry.ts'

export type SkillScriptCommandRunner = (
  command: string,
  args: readonly string[],
  opts: {
    cwd: string
    env: Record<string, string>
    timeoutMs: number
    sandbox: 'seatbelt' | 'bwrap'
    profilePath?: string
    profile?: string
  },
) => { exitCode: number; stdout: string; stderr: string }

export interface SkillSummary extends SkillEntryLike {
  readonly name: string
  readonly description: string
  readonly layer: 'workspace' | 'user' | 'builtin'
  readonly path: string
  readonly dir: string
  readonly tags: readonly string[]
  readonly version?: string
  readonly license?: string
  readonly compatibility?: string
  readonly metadata?: Readonly<Record<string, string>>
  readonly allowedTools?: readonly string[]
  readonly updatedAt: number
}

export type SkillEntry = SkillSummary

export interface SkillScriptEntry {
  readonly name: string
  readonly relPath: string
  readonly fullPath: string
  readonly executable: boolean
}

export interface SkillActivation extends SkillSummary {
  readonly content: string
  readonly body: string
  readonly frontmatter: Record<string, unknown>
  readonly references: readonly string[]
  readonly scripts: readonly SkillScriptEntry[]
}

export interface SkillLoaderOptions {
  workspaceDir?: string
  userSkillsDir?: string
  builtinPlaybooksDir?: string
  roots?: ReadonlyArray<{ dir: string; layer: 'workspace' | 'user' | 'builtin' }>
  watch?: boolean
  debounceMs?: number
  onChange?: (skills: readonly SkillSummary[]) => void
  onError?: (err: unknown) => void
  /** Test-only injectable command runner exclusively for NESTED_SEATBELT test environments. */
  commandRunner?: SkillScriptCommandRunner
  binaryResolver?: SandboxBinaryResolver
}
