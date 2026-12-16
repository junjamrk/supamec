/**
 * Compatibility facade re-exporting `HarnessFacade` as `HarnessEngine`
 * so existing callers (`core/engine.ts`, `core/super-agent-api.ts`, tests) continue
 * compiling cleanly while implementation lives in modular `core/harness/*` files.
 */
import { HarnessFacade } from './facade.ts'

export * from './types.ts'
export { HarnessFacade } from './facade.ts'
export { SessionSpawner } from './spawner.ts'
export { SessionRunner } from './runner.ts'
export { MailboxRouter } from './mailbox.ts'
export { TaskDagScheduler } from './dag-scheduler.ts'
export { WorkflowExecutor } from './workflow.ts'

export class HarnessEngine extends HarnessFacade {}
