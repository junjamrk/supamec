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

export type SkillSource = 'shared' | 'cli' | 'workspace' | 'builtin' | 'pack' | 'learned'

export interface SkillSummary extends SkillEntryLike {
  readonly name: string
  readonly description: string
  readonly layer: 'workspace' | 'user' | 'builtin'
  readonly source: SkillSource
  readonly sourceId?: string
  readonly revision: string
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

export interface SkillRoot {
  readonly dir: string
  readonly layer: SkillSummary['layer']
  readonly source?: Exclude<SkillSource, 'learned'>
  readonly sourceId?: string
}

export interface PackSkill {
  readonly path: string
  readonly sourceId: string
  /** A manifest grant covers this exact SKILL.md revision only. */
  readonly revision?: string
}

export interface SkillLoaderOptions {
  home?: string
  stateDir?: string
  workspaceDir?: string
  userSkillsDir?: string
  builtinPlaybooksDir?: string
  /** Include global `~/.agents/skills` and CLI skill roots (defaults to `true`). */
  includeGlobalRoots?: boolean
  roots?: readonly SkillRoot[]
  additionalRoots?: readonly SkillRoot[]
  packSkills?: readonly PackSkill[]
  watch?: boolean
  debounceMs?: number
  onChange?: (skills: readonly SkillSummary[]) => void
  onError?: (err: unknown) => void
  /** Test-only injectable command runner exclusively for NESTED_SEATBELT test environments. */
  commandRunner?: SkillScriptCommandRunner
  binaryResolver?: SandboxBinaryResolver
}
