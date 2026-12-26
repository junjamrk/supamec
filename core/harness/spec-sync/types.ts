import type { AgentSessionLevel } from '../../policy/autonomy.ts'
import type { SandboxTier } from '../../runtime/adapter.ts'
import type { AgentEffort, AgentSpecEgress, AgentSpecSeed, WorkspaceMode as WorkspaceModeV4 } from '../agent-spec.ts'
import type { AgentSpec, AgentSpecBudget, ProviderCeiling, WorkspaceMode } from '../schema.ts'
import type { HarnessStore } from '../store/harness-store.ts'

export class AgentSpecValidationError extends Error {
  readonly specId: string

  constructor(specId: string, message: string) {
    super(message)
    this.name = 'AgentSpecValidationError'
    this.specId = specId
  }
}

export interface ParsedAgentSpecFile {
  specId: string
  owner: string
  name: string
  role: string
  runtimeId: string
  model: string
  sandboxTier: SandboxTier
  maxSensitivity: ProviderCeiling
  systemPrompt: string
  tools: string[]
  avatar: string | null
  description: string | null
  command: string | null
  args: string[]
  workspaceMode: WorkspaceMode | WorkspaceModeV4
  defaultCwd: string | null
  workspacePermission: string
  memoryScope: string
  autonomy: AgentSessionLevel
  budget: AgentSpecBudget | null
  toolsDeny: string[]
  mcpServers: unknown[]
  skills: string[]
  triggers: unknown[]
  dailyCheckins: boolean
  effort: AgentEffort
  enabled: boolean
  egress: AgentSpecEgress | null
  deletedAt: number | null
  updatedAt: number
  contentSha256: string
}

export interface AgentSpecSyncItemResult {
  specId: string
  action: 'unchanged' | 'file_to_db' | 'db_to_file' | 'deleted_db' | 'deleted_file' | 'preset_seeded' | 'skipped'
  conflict: boolean
  conflictPath?: string
  winner?: 'file' | 'db'
  spec?: AgentSpec | null
}

export interface AgentSpecSyncReport {
  synced: AgentSpecSyncItemResult[]
  conflicts: Array<{ specId: string; conflictPath: string; winner: 'file' | 'db' }>
  errors: Array<{ filePath: string; error: string }>
}

export interface AgentSpecRoutineSchedulerLike {
  getRoutine(routineId: string): { routineId: string; owner: string; state: string; kind: string } | null
  listRoutines(
    owner: string,
    opts?: { kind?: 'cron' | 'event' | 'watch_diff' | 'sla_due' | 'daily_checkin'; state?: 'active' | 'paused' | 'parked' },
  ): Array<{ routineId: string; agentSpecId: string | null; state: string }>
  createRoutine(input: {
    routineId?: string
    owner: string
    agentSpecId?: string | null
    kind: 'cron' | 'event' | 'watch_diff' | 'sla_due' | 'daily_checkin'
    title: string
    scheduleExpr?: string | null
    match?: Record<string, unknown> | null
    state?: 'active' | 'paused' | 'parked'
    nowMs?: number
  }): unknown
  updateRoutine(
    routineId: string,
    patch: {
      title?: string
      agentSpecId?: string | null
      scheduleExpr?: string | null
      match?: Record<string, unknown> | null
      state?: 'active' | 'paused' | 'parked'
      nowMs?: number
    },
  ): unknown
  deleteRoutine(owner: string, routineId: string): boolean
}

export interface AgentSpecSyncOptions {
  store: HarnessStore
  agentsDir?: string
  workspaceDir?: string
  packPresets?: readonly AgentSpecSeed[]
  defaultOwner?: string
  debounceMs?: number
  pollIntervalMs?: number
  nowMs?: () => number
  routineScheduler?: AgentSpecRoutineSchedulerLike
  onSyncTriggers?: (spec: AgentSpec | null, specId: string) => void
  onConflict?: (info: { specId: string; conflictPath: string; winner: 'file' | 'db' }) => void
  onError?: (error: unknown) => void
  /** Removes an assistant's notes. Called when the assistant is deleted, before its row is. */
  clearNotes?: (owner: string, specId: string) => void
}
