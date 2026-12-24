import { sessionListedMigration } from './102-session-listed.ts'
import { appHostStorageMigration, ensureAppHostStorageSchema } from './101-app-host-storage.ts'
import { brainMemoryControlsMigration, ensureBrainMemoryControlsSchema } from './100-brain-memory-controls.ts'
import { ensureUnifiedMattersReviewerSchema, unifiedMattersReviewerMigration } from './099-unified-matters-reviewer.ts'
import { ensureUnifiedInboxTimersSourcesSchema, unifiedInboxTimersSourcesMigration } from './098-unified-inbox-timers-sources.ts'
import { readingDigestTriesMigration } from './097-reading-digest-tries.ts'
import { sessionAutonomyMigration } from './096-session-autonomy.ts'
import { taskFrameIndexMigration } from './095-task-frame-index.ts'
import { taskScheduleMigration } from './094-task-schedule.ts'
import { taskCanvasMigration } from './093-task-canvas.ts'
import { readingWakeMigration } from './092-reading-wake.ts'
import { aiLabelMigration } from './091-session-ai-label.ts'
import { missedRepliesMigration } from './090-session-missed-replies.ts'
import { cacheCounterMigration } from './089-cache-counter.ts'
import { sessionContextMigration } from './088-session-context.ts'
import { usageLatencyMigration } from './087-usage-latency.ts'
import { readingPartsMigration } from './086-reading-parts.ts'
import { routineWaitMigration } from './085-reading-routine-waits.ts'
import { readingHistoryMigration } from './084-reading-history.ts'
import { readingDepthMigration } from './083-reading-depth.ts'
import { readingLimitsMigration } from './082-reading-limits.ts'
import { readingPromotionMigration } from './081-reading-promotion.ts'
import { readingWorkMigration } from './080-reading-work.ts'
import { programAssistantsMigration } from './079-program-assistants.ts'
import { usageMigration } from './078-model-usage.ts'
import { learningLedgerMigration } from './057-learning-ledger.ts'
import { acpApprovalsMigration } from './055-acp-approvals.ts'
import { decisionBatchesMigration } from './054-decision-batches.ts'
import { cluesMigration } from './058-clues.ts'
import { eventErasureMigration } from './059-event-erasure.ts'
import { peopleUnifyMigration } from './060-people-unify.ts'
import { autonomyLevelsMigration } from './061-autonomy-levels.ts'
import { dropAttentionProposalsMigration } from './062-drop-attention-proposals.ts'
import { preferencesMigration } from './063-preferences.ts'
import { responsibilityLoopsMigration } from './064-responsibility-loops.ts'
import { remoteDevicesMigration } from './065-remote-devices.ts'
import { orchestrationMigration } from './066-orchestration.ts'
import { automationRunsMigration } from './067-automation-runs.ts'
import { workspaceCheckpointsMigration } from './068-workspace-checkpoints.ts'
import { sessionStateMigration } from './069-session-state.ts'
import { sourceInstallationsMigration } from './070-source-installations.ts'
import { automationResultsMigration } from './071-automation-results.ts'
import { sessionAttentionMigration } from './072-session-attention.ts'
import { computerAccessMigration } from './073-computer-access.ts'
import { workPeopleMigration } from './075-work-people.ts'
import { chiefConversationMigration } from './076-chief-conversation.ts'
import { replyReceiptsMigration } from './077-reply-receipts.ts'
import { observationRuntimeMigration } from './053-observation-runtime.ts'
import { ownerIdentitiesMigration } from './052-owner-identities.ts'
import {
  ensureRealFlowMailboxDelegationAndProvenanceSchema,
  REAL_FLOW_MAILBOX_DELEGATION_SQL,
  realFlowMailboxDelegationAndProvenanceMigration,
} from './051-real-flow-mailbox-delegation-and-provenance.ts'
import { convergePerception, perceptionConvergenceMigration } from './050-perception-convergence.ts'
import { delegationLifecycleMigration } from './049-delegation-lifecycle.ts'
import { legacyOutboundProofMigration } from './048-outbound-proof.ts'
import { inboundProjectionMigration } from './047-inbound-projections.ts'
import type { DatabaseSync } from 'node:sqlite'
import type { Migration } from './runner.ts'
import {
  briefingMigration,
  chatActionsMigration,
  chatLinksMigration,
  chatMigration,
  contextMigration,
  discoveryHints,
  discoveryMigration,
  documentMigration,
  ensurePrivateSourceArchiveSchema,
  ensureReplyWaitOutcomesSchema,
  ensureSyncCursorsV2Schema,
  ensureUnifiedBriefingsSchema,
  evidenceMigration,
  ignoreRuleMigration,
  intentMigration,
  knowledgeMigration,
  notificationMigration,
  personalMigrations,
  replyTablesSql,
  replyWaitMigration,
  responsibilityMigration,
  signalMigration,
  snoozeMigration,
  watchMigration,
} from './personal-domain.ts'
import {
  CHANNELS_AND_POLICY_TABLES_SQL,
  ensureAmbientEngagementSchema,
  ensureAttentionFeedbackSchema,
  ensureEchoRegistryFlexSchema,
  ensureOpenLoopsSchema,
  ensurePolicyAndChannelsSchema,
  ensureProactivitySchema,
  ensureRevokedTokensSchema,
  ensureRoutinesAndAttentionSchema,
  outboundMigration,
  outboundV2Migration,
  policyAndChannelsMigration,
  proactivityDeskMigration,
  REVOKED_TOKENS_TABLE_SQL,
  ROUTINES_AND_ATTENTION_SQL,
  routinesAndAttentionMigration,
} from './outbound-and-proactivity.ts'
import {
  ensureClaimsSchema,
  ensureKbClaimsV4Columns,
  ensureKbLegacyClaimColumn,
  ensureLivingKbSchema,
  ensureMemoryV3Schema,
  ensureReviewLearningsOriginSupport,
  livingKbMigration,
  MEMORY_V3_MIGRATION_SQL,
  memoryV3Migration,
  superAgentMigration,
} from './knowledge-v3.ts'
import {
  AGENT_SPEC_V3_COLUMNS,
  AGENT_SPEC_V4_COLUMNS,
  AGENT_SPEC_V5_COLUMNS,
  DURABLE_AGENT_LOOP_SQL,
  durableAgentLoopMigration,
  durableRequestBootEpochMigration,
  DYNAMIC_HARNESS_SQL,
  dynamicHarnessMigration,
  ensureAgentSpecsSchema,
  ensureDurableAgentLoopSchema,
  ensureDynamicHarnessSchema,
  ensureHarnessV3Schema,
  ensureHarnessV4Schema,
  ensureSummaryNodesAndWakeupQueueSchema,
  HARNESS_V3_FIXES_SQL,
  harnessV3FixesMigration,
  SESSIONS_V4_TABLE_SQL,
} from './harness.ts'
import {
  ensureLearningProposalsV4,
  ensureLegacyKnowledgeFkRemoved,
  SUPERAGENT_V4_TABLES_SQL,
  superAgentV4Migration,
  superAgentV5Migration,
} from './superagent-v4-v5.ts'
import {
  runSchemaUnificationUpgrades,
  SCHEMA_UNIFICATION_SQL,
  schemaUnificationMigration,
} from './039-schema-unification.ts'
import {
  ensureOpenLoopsUnifiedColumns,
  OPEN_LOOPS_TYPED_COLUMNS,
  runSingleTrackConvergenceBackfill,
  singleTrackConvergenceMigration,
} from './040-single-track-convergence.ts'
import {
  CODE_INTEL_SCHEMA_SQL,
  ensureCodeIntelSchema,
  ensureIsolatedBrainKbSchema,
  ensureVectorlessAndCodeIntelSchema,
  VECTORLESS_KB_SCHEMA_SQL,
  vectorlessAndCodeIntelMigration,
} from './041-vectorless-and-code-intel.ts'
import {
  ensurePerceptionFusionSchema,
  PERCEPTION_FUSION_INDEXES_SQL,
  perceptionFusionMigration,
} from './042-perception-fusion.ts'
import {
  ensureSelfEvolutionSchema,
  SELF_EVOLUTION_SCHEMA_SQL,
  selfEvolutionProbationMigration,
} from './043-self-evolution-probation.ts'
import {
  attributionAndEvolutionV5Migration,
  ensureAttributionV5Schema,
} from './044-attribution-and-evolution-v5.ts'
import {
  ensureV6SingleSourceConvergence,
  v6SingleSourceConvergenceMigration,
} from './045-v6-single-source-convergence.ts'
import {
  dreamLayerAndOpsMigration,
  ensureDreamLayerAndOpsSchema,
} from './046-dream-layer-and-ops.ts'

export {
  AGENT_SPEC_V3_COLUMNS,
  AGENT_SPEC_V4_COLUMNS,
  AGENT_SPEC_V5_COLUMNS,
  CHANNELS_AND_POLICY_TABLES_SQL,
  CODE_INTEL_SCHEMA_SQL,
  DURABLE_AGENT_LOOP_SQL,
  DYNAMIC_HARNESS_SQL,
  HARNESS_V3_FIXES_SQL,
  MEMORY_V3_MIGRATION_SQL,
  OPEN_LOOPS_TYPED_COLUMNS,
  PERCEPTION_FUSION_INDEXES_SQL,
  REAL_FLOW_MAILBOX_DELEGATION_SQL,
  REVOKED_TOKENS_TABLE_SQL,
  ROUTINES_AND_ATTENTION_SQL,
  SCHEMA_UNIFICATION_SQL,
  SELF_EVOLUTION_SCHEMA_SQL,
  SESSIONS_V4_TABLE_SQL,
  SUPERAGENT_V4_TABLES_SQL,
  VECTORLESS_KB_SCHEMA_SQL,
  briefingMigration,
  chatActionsMigration,
  chatLinksMigration,
  chatMigration,
  contextMigration,
  discoveryHints,
  discoveryMigration,
  documentMigration,
  durableAgentLoopMigration,
  durableRequestBootEpochMigration,
  dynamicHarnessMigration,
  ensureAgentSpecsSchema,
  ensureAmbientEngagementSchema,
  ensureAttentionFeedbackSchema,
  ensureAttributionV5Schema,
  ensureClaimsSchema,
  ensureCodeIntelSchema,
  ensureDurableAgentLoopSchema,
  ensureIsolatedBrainKbSchema,
  ensureOpenLoopsUnifiedColumns,
  ensureDynamicHarnessSchema,
  ensureEchoRegistryFlexSchema,
  ensureHarnessV3Schema,
  ensureHarnessV4Schema,
  ensureKbClaimsV4Columns,
  ensureKbLegacyClaimColumn,
  ensureLearningProposalsV4,
  ensureLegacyKnowledgeFkRemoved,
  ensureLivingKbSchema,
  ensureMemoryV3Schema,
  ensureOpenLoopsSchema,
  ensurePerceptionFusionSchema,
  ensurePolicyAndChannelsSchema,
  ensurePrivateSourceArchiveSchema,
  ensureProactivitySchema,
  ensureRealFlowMailboxDelegationAndProvenanceSchema,
  ensureReplyWaitOutcomesSchema,
  ensureReviewLearningsOriginSupport,
  ensureRevokedTokensSchema,
  ensureRoutinesAndAttentionSchema,
  ensureSelfEvolutionSchema,
  ensureSummaryNodesAndWakeupQueueSchema,
  ensureSyncCursorsV2Schema,
  ensureUnifiedBriefingsSchema,
  ensureUnifiedInboxTimersSourcesSchema,
  ensureUnifiedMattersReviewerSchema,
  ensureBrainMemoryControlsSchema,
  ensureAppHostStorageSchema,
  appHostStorageMigration,
  sessionListedMigration,
  brainMemoryControlsMigration,
  unifiedInboxTimersSourcesMigration,
  unifiedMattersReviewerMigration,
  ensureV6SingleSourceConvergence,
  ensureDreamLayerAndOpsSchema,
  ensureVectorlessAndCodeIntelSchema,
  evidenceMigration,
  harnessV3FixesMigration,
  ignoreRuleMigration,
  intentMigration,
  knowledgeMigration,
  livingKbMigration,
  memoryV3Migration,
  notificationMigration,
  outboundMigration,
  outboundV2Migration,
  perceptionFusionMigration,
  personalMigrations,
  policyAndChannelsMigration,
  proactivityDeskMigration,
  realFlowMailboxDelegationAndProvenanceMigration,
  replyTablesSql,
  replyWaitMigration,
  responsibilityMigration,
  routinesAndAttentionMigration,
  runSchemaUnificationUpgrades,
  runSingleTrackConvergenceBackfill,
  schemaUnificationMigration,
  selfEvolutionProbationMigration,
  attributionAndEvolutionV5Migration,
  singleTrackConvergenceMigration,
  signalMigration,
  snoozeMigration,
  superAgentMigration,
  superAgentV4Migration,
  superAgentV5Migration,
  v6SingleSourceConvergenceMigration,
  dreamLayerAndOpsMigration,
  vectorlessAndCodeIntelMigration,
  watchMigration,
}

export const MIGRATIONS: readonly Migration[] = [
  signalMigration,
  contextMigration,
  evidenceMigration,
  discoveryMigration,
  discoveryHints,
  responsibilityMigration,
  snoozeMigration,
  replyWaitMigration,
  chatMigration,
  chatActionsMigration,
  chatLinksMigration,
  briefingMigration,
  ignoreRuleMigration,
  ...personalMigrations,
  outboundMigration,
  outboundV2Migration,
  superAgentMigration,
  proactivityDeskMigration,
  dynamicHarnessMigration,
  livingKbMigration,
  durableAgentLoopMigration,
  durableRequestBootEpochMigration,
  harnessV3FixesMigration,
  memoryV3Migration,
  policyAndChannelsMigration,
  routinesAndAttentionMigration,
  superAgentV4Migration,
  superAgentV5Migration,
  schemaUnificationMigration,
  singleTrackConvergenceMigration,
  vectorlessAndCodeIntelMigration,
  perceptionFusionMigration,
  selfEvolutionProbationMigration,
  attributionAndEvolutionV5Migration,
  v6SingleSourceConvergenceMigration,
  dreamLayerAndOpsMigration,
  inboundProjectionMigration,
  legacyOutboundProofMigration,
  delegationLifecycleMigration,
  perceptionConvergenceMigration,
  realFlowMailboxDelegationAndProvenanceMigration,
  ownerIdentitiesMigration,
  observationRuntimeMigration,
  decisionBatchesMigration,
  acpApprovalsMigration,
  learningLedgerMigration,
  cluesMigration,
  eventErasureMigration,
  peopleUnifyMigration,
  autonomyLevelsMigration,
  dropAttentionProposalsMigration,
  preferencesMigration,
  responsibilityLoopsMigration,
  remoteDevicesMigration,
  orchestrationMigration,
  automationRunsMigration,
  workspaceCheckpointsMigration,
  sessionStateMigration,
  sourceInstallationsMigration,
  automationResultsMigration,
  sessionAttentionMigration,
  computerAccessMigration,
  workPeopleMigration,
  chiefConversationMigration,
  replyReceiptsMigration,
  usageMigration,
  programAssistantsMigration,
  readingWorkMigration,
  readingPromotionMigration,
  readingLimitsMigration,
  readingDepthMigration,
  readingHistoryMigration,
  routineWaitMigration,
  readingPartsMigration,
  usageLatencyMigration,
  sessionContextMigration,
  cacheCounterMigration,
  missedRepliesMigration,
  aiLabelMigration,
  readingWakeMigration,
  taskCanvasMigration,
  taskScheduleMigration,
  taskFrameIndexMigration,
  sessionAutonomyMigration,
  readingDigestTriesMigration,
  unifiedInboxTimersSourcesMigration,
  unifiedMattersReviewerMigration,
  brainMemoryControlsMigration,
  appHostStorageMigration,
  sessionListedMigration,
] as const

export function applyUnifiedSchemaModules(db: DatabaseSync): void {
  const fkRow = db.prepare('PRAGMA foreign_keys').get() as { foreign_keys?: number } | undefined
  const fkWasOn = Number(fkRow?.foreign_keys ?? 0) === 1
  const inTx = db.isTransaction
  if (!inTx && fkWasOn) {
    db.exec('PRAGMA foreign_keys = OFF;')
  }
  try {
    if (!inTx) {
      db.exec('BEGIN IMMEDIATE;')
    } else {
      db.exec('SAVEPOINT apply_unified_schema_modules;')
    }
    try {
      db.exec(SCHEMA_UNIFICATION_SQL)
      ensureMemoryV3Schema(db)
      ensureLivingKbSchema(db)
      ensureDynamicHarnessSchema(db)
      ensurePolicyAndChannelsSchema(db)
      runSchemaUnificationUpgrades(db)
      runSingleTrackConvergenceBackfill(db)
      ensureVectorlessAndCodeIntelSchema(db)
      ensurePerceptionFusionSchema(db)
      ensureSelfEvolutionSchema(db)
      ensureAttributionV5Schema(db)
      ensureV6SingleSourceConvergence(db)
      ensureDreamLayerAndOpsSchema(db)
      db.exec(inboundProjectionMigration.sql)
      convergePerception(db)
      ensureRealFlowMailboxDelegationAndProvenanceSchema(db)
      ownerIdentitiesMigration.run!(db)
      db.exec(observationRuntimeMigration.sql)
      db.exec(decisionBatchesMigration.sql)
      db.exec(acpApprovalsMigration.sql)
      db.exec(learningLedgerMigration.sql)
      db.exec(cluesMigration.sql)
      db.exec(eventErasureMigration.sql)
      peopleUnifyMigration.run!(db)
      autonomyLevelsMigration.run!(db)
      db.exec(dropAttentionProposalsMigration.sql)
      db.exec(preferencesMigration.sql)
      responsibilityLoopsMigration.run!(db)
      db.exec(remoteDevicesMigration.sql)
      orchestrationMigration.run!(db)
      automationRunsMigration.run!(db)
      db.exec(workspaceCheckpointsMigration.sql)
      db.exec(sessionStateMigration.sql)
      db.exec(sourceInstallationsMigration.sql)
      db.exec(automationResultsMigration.sql)
      sessionAttentionMigration.run!(db)
      db.exec(computerAccessMigration.sql)
      db.exec(workPeopleMigration.sql)
      chiefConversationMigration.run!(db)
      db.exec(replyReceiptsMigration.sql)
      db.exec(usageMigration.sql)
      db.exec(programAssistantsMigration.sql)
      db.exec(readingWorkMigration.sql)
      db.exec(readingPromotionMigration.sql)
      readingLimitsMigration.run!(db)
      db.exec(readingDepthMigration.sql)
      readingHistoryMigration.run!(db)
      db.exec(routineWaitMigration.sql)
      readingPartsMigration.run!(db)
      usageLatencyMigration.run!(db)
      sessionContextMigration.run!(db)
      cacheCounterMigration.run!(db)
      db.exec(missedRepliesMigration.sql)
      aiLabelMigration.run!(db)
      readingWakeMigration.run!(db)
      db.exec(taskCanvasMigration.sql)
      taskScheduleMigration.run!(db)
      db.exec(taskFrameIndexMigration.sql)
      sessionAutonomyMigration.run!(db)
      readingDigestTriesMigration.run!(db)
      unifiedInboxTimersSourcesMigration.run!(db)
      unifiedMattersReviewerMigration.run!(db)
      brainMemoryControlsMigration.run!(db)
      appHostStorageMigration.run!(db)
      sessionListedMigration.run!(db)
      const fkViolations = db.prepare('PRAGMA foreign_key_check').all()
      if (fkViolations.length > 0) {
        throw new Error(`Foreign key check failed during applyUnifiedSchemaModules: ${JSON.stringify(fkViolations[0])}`)
      }
      if (!inTx) {
        db.exec('COMMIT;')
      } else {
        db.exec('RELEASE SAVEPOINT apply_unified_schema_modules;')
      }
    } catch (err) {
      if (!inTx) {
        try { db.exec('ROLLBACK;') } catch { /* ignore */ }
      } else {
        try {
          db.exec('ROLLBACK TO SAVEPOINT apply_unified_schema_modules; RELEASE SAVEPOINT apply_unified_schema_modules;')
        } catch { /* ignore */ }
      }
      throw err
    }
  } finally {
    if (!inTx && fkWasOn) {
      db.exec('PRAGMA foreign_keys = ON;')
    }
  }
}
