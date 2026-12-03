import { readFileSync } from 'node:fs';
import type { ProviderManager } from './registry.js';
import type { CodexLaunchPlan, ProviderHealth } from './types.js';

export interface CodingWorkspacePrepareOptions {
  worktreePath: string;
  modelOverride?: string;
  developerInstructions?: string;
}

export interface PreparedCodingLaunch {
  runtimeId: string;
  worktreePath: string;
  launchPlan: CodexLaunchPlan;
  shadowMemoriesDisabled: boolean;
  developerInstructions?: string;
}

/**
 * Pluggable Coding Agent Runtime Plane (`CodingRuntimeAdapter`), decoupled from the LLM Provider Plane.
 *
 * Default implementation drives `codex-app-server` with isolated `$CODEX_HOME` and
 * `[features] memories = false` so twin-spawned coding tasks NEVER build shadow memories.
 * Future adapters (Claude Code SDK, OpenCode Runtime, native AI SDK tool loop) implement this same contract.
 */
export interface CodingRuntimeAdapter {
  readonly id: string;
  readonly name: string;
  checkHealth(): Promise<ProviderHealth>;
  prepareLaunch(opts: CodingWorkspacePrepareOptions): Promise<PreparedCodingLaunch>;
}

export class CodexAppServerCodingRuntime implements CodingRuntimeAdapter {
  readonly id = 'codex-app-server';
  readonly name = 'Codex App-Server Isolated Worktree Runtime';
  private readonly providerManager: ProviderManager;

  constructor(providerManager: ProviderManager) {
    this.providerManager = providerManager;
  }

  async checkHealth(): Promise<ProviderHealth> {
    return this.providerManager.getActiveAdapter().checkHealth();
  }

  async prepareLaunch(opts: CodingWorkspacePrepareOptions): Promise<PreparedCodingLaunch> {
    const plan = await this.providerManager.materializeActiveLaunchPlan();
    const effectivePlan: CodexLaunchPlan = opts.modelOverride?.trim()
      ? { ...plan, model: opts.modelOverride.trim() }
      : plan;
    const tomlRaw = readFileSync(effectivePlan.configTomlPath, 'utf8');
    const shadowMemoriesDisabled = /^\s*memories\s*=\s*false\s*$/m.test(tomlRaw);

    return {
      runtimeId: this.id,
      worktreePath: opts.worktreePath,
      launchPlan: effectivePlan,
      shadowMemoriesDisabled,
      developerInstructions: opts.developerInstructions,
    };
  }
}
