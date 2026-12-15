import type { StyleLearningHistory } from './knowledge/curator/style-learner.ts'
import { ExecCommands } from './adapters/exec.ts'
import { BrainGitLocks } from './knowledge/memfs-guards.ts'
import { RouterBudgetPool } from './model/router/budget.ts'
import { ScenarioPackRegistry } from './pack-ports.ts'
import { RuntimeServices } from './runtime-services.ts'
import { SourceHooks } from './connectors/source-hooks.ts'

export class CoreContext {
  readonly styleLearningHistory: StyleLearningHistory = new Map()
  readonly brainGitLocks = new BrainGitLocks()
  readonly routerBudgets = new RouterBudgetPool()
  readonly services = new RuntimeServices()
  readonly commands = new ExecCommands()
  readonly sourceHooks = new SourceHooks()
  readonly packRegistry: ScenarioPackRegistry

  constructor(packRegistry = new ScenarioPackRegistry()) {
    this.packRegistry = packRegistry
  }
}
