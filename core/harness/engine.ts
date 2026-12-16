/**
 * Compatibility facade re-exporting `HarnessFacade` as `HarnessEngine`
 * so existing callers (`core/engine.ts`, `core/super-agent-api.ts`, tests) continue
 * compiling cleanly while implementation lives in modular `core/harness/*` files.
 */
import { HarnessFacade } from './facade.ts'

export * from './types.ts'
export {
  buildFinishToolParameters,
  configureSessionFinishContract,
  getSessionFinishContract,
  getSessionFinishedOutput,
  isSessionBlockedByUnmetFinishContract,
  validateAgainstJsonSchema,
  type JsonSchemaContract,
  type SessionFinishContractConfig,
  type SessionFinishContractState,
} from './finish-contract.ts'
export {
  assembleInheritedLcmPrefix,
  grepForkAwareTranscriptAndSummaries,
  recordZeroCopyLcmForkAnchor,
  resolveLcmForkAnchor,
  selectPinnedSummaryNodesUpToSeq,
  type LcmForkAnchorPayload,
  type LcmForkPrefixSegment,
} from './lcm-fork.ts'
export { VERIFIER_FINISH_SCHEMA, type VerifierFinishOutput } from './dag-auto-verifier.ts'
export { HarnessFacade } from './facade.ts'
export { SessionSpawner } from './spawner.ts'
export { SessionRunner } from './runner/lifecycle.ts'
export { MailboxRouter } from './mailbox.ts'
export { TaskDagScheduler } from './dag-scheduler.ts'
export { WorkflowExecutor } from './workflow.ts'

export class HarnessEngine extends HarnessFacade {}
