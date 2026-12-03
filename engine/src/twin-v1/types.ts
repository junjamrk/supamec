import type {
  EpistemicProbeReceipt,
  FoldedExternalClue,
} from '../brain/epistemic-probes.js';
import type { UsedMemoryItem } from '../brain/reader.js';

export type AutonomyTierV1 = 'strict' | 'default' | 'auto' | 'bypass';

export type ClueActionCategory =
  | 'fact_query'
  | 'progress_check'
  | 'schedule_commitment'
  | 'code_review'
  | 'approval_change'
  | 'casual_confirm';

export type RuleScopeKindV1 =
  | 'clue'
  | 'person_category'
  | 'session_category'
  | 'person'
  | 'session'
  | 'category';

/** Priority rank: 1 (most specific) -> 7 (global fallback). */
export const RULE_SPECIFICITY_RANK: Record<RuleScopeKindV1, number> = {
  clue: 1,
  person_category: 2,
  session_category: 3,
  person: 4,
  session: 5,
  category: 6,
};

export type HardRedlineKind =
  | 'schedule_resource_commitment'
  | 'approval_prod_incident'
  | 'at_all_external_large_group'
  | 'cross_session_leak';

export interface AutonomyRuleV1 {
  id: string;
  scopeKind: RuleScopeKindV1;
  scopeTarget?: string; // clueId, openId/personName, or sessionKey
  scopeLabel?: string;
  category?: ClueActionCategory;
  tier: AutonomyTierV1;
  humanSummary: string;
  learnedVia: 'chat' | 'card_action' | 'approved_proposal';
  createdAt: number;
}

export interface AutonomyRuleProposalV1 {
  id: string;
  scopeKind: 'person_category' | 'session_category' | 'person';
  scopeTarget: string;
  scopeLabel: string;
  category?: ClueActionCategory;
  proposedTier: AutonomyTierV1;
  uneditedStreak: number;
  promptText: string;
  status: 'pending' | 'approved' | 'dismissed';
  createdAt: number;
}

export interface AutonomySettingsV1 {
  globalInitialTier: AutonomyTierV1; // Cold-start fallback in Settings (default: 'default')
  workWhileAway: boolean; // Single away toggle (default: true)
}

export interface AutonomyEvaluationResultV1 {
  resolvedTier: AutonomyTierV1;
  effectiveCanAutoInvestigate: boolean;
  effectiveCanAutoReplyOrDraftPr: boolean;
  clampedByRedline: boolean;
  clampedByAwaySwitch: boolean;
  redlineKinds: HardRedlineKind[];
  redlineReasons: string[];
  matchedRule?: AutonomyRuleV1;
  delaySeconds: number;
}

export type ClueStatusV1 =
  | 'needs_you'
  | 'processing'
  | 'delayed_send'
  | 'handled'
  | 'ignored';

export interface ClueMessageItemV1 {
  msgId: string;
  senderId?: string;
  senderName: string;
  senderRole: 'peer' | 'self' | 'twin_delegated' | 'bot';
  text: string;
  occurredAt: number;
  position?: number;
  replyToMsgId?: string;
  replyPreview?: { senderName: string; text: string };
  imageUrls?: string[];
  isSocBug?: boolean;
  ghostAnnotation?: string;
  ghostCitation?: string;
  isFoldedNoise?: boolean;
  canRecall?: boolean;
  countdownEndsAt?: number;
  recalled?: boolean;
  deliveryStatus?: 'countdown' | 'pending_ack' | 'sent' | 'send_failed' | 'recalled';
  feishuMsgId?: string;
  deliveryError?: string;
  outboundId?: string;
}

export interface ChiefCitationAnchorV1 {
  sessionKey: string;
  sessionTitle: string;
  msgId: string;
  position?: number;
  senderName: string;
  occurredAt: number;
  quoteSnapshot: string;
  tag?: 'soc_bug' | 'at_me' | 'dm' | 'active';
}

export interface ChiefCollisionItemV1 {
  msgId: string;
  senderName: string;
  isSelf: boolean;
  text: string;
  occurredAt?: number;
}

export type ChiefThreadCardStateV1 =
  | 'draft_ready'
  | 'needs_decision'
  | 'collision_paused'
  | 'action_only'
  | 'sent'
  | 'archived';

export interface ChiefThreadCardV1 {
  id: string;
  clueId?: string;
  sessionKey: string;
  sessionTitle: string;
  chatType: 'p2p' | 'group' | 'topic';
  triggerMsgId: string;
  triggerPosition?: number;
  triggerSenderName: string;
  triggerOccurredAt: number;
  triggerQuoteSnapshot: string;
  state: ChiefThreadCardStateV1;
  summary: string;
  basisLabel?: string;
  draftText?: string;
  decisionPrompt?: string;
  decisionOptions?: string[];
  selectedDecision?: string;
  canInvestigateCode?: boolean;
  investigatePrompt?: string;
  canMuteSession?: boolean;
  collisionMessages?: ChiefCollisionItemV1[];
}

export interface ClueRecordV1 {
  id: string;
  sessionKey: string;
  sessionTitle: string;
  chatType: 'p2p' | 'group' | 'topic';
  memberCount: number;
  isExternal: boolean;
  threadId?: string;
  triggerMsgId: string;
  triggerPosition?: number;
  triggerQuoteSnapshot?: string;
  triggerSenderId?: string;
  triggerSenderName: string;
  category: ClueActionCategory;
  status: ClueStatusV1;
  summary: string;
  crossSessionHint?: string;
  draftText?: string;
  decisionPrompt?: string;
  decisionOptions?: string[];
  collisionMessages?: ChiefCollisionItemV1[];
  draftUpdatedCount: number;
  effectiveTier: AutonomyTierV1;
  matchedRuleSummary?: string;
  redlineReasons: string[];
  usedMemories: UsedMemoryItem[];
  messages: ClueMessageItemV1[];
  isSocBug?: boolean;
  bugTicketUrl?: string;
  linkedPartnerTaskId?: string;
  feishuCardMsgId?: string;
  notifiedChannel?: InterruptionChannelV1;
  notifiedAt?: number;
  handledNote?: string;
  createdAt: number;
  updatedAt: number;
}

export type InterruptionChannelV1 =
  | 'silent_tray'
  | 'macos_notification'
  | 'feishu_mobile_card'
  | 'briefing_batch'
  | 'suppress_until_after_meeting';

export type SessionMissionLeaseStateV1 =
  | 'active'
  | 'paused_by_self'
  | 'awaiting_user'
  | 'completed';

export interface SessionMissionV1 {
  id: string;
  sessionKey: string;
  sessionTitle: string;
  chatType: 'p2p' | 'group' | 'topic';
  goal: string;
  tier: 'auto' | 'bypass';
  leaseState: SessionMissionLeaseStateV1;
  pauseReason?: string;
  turnCount: number;
  lastActionSummary?: string;
  createdAt: number;
  updatedAt: number;
}

export interface ChiefToolStepV1 {
  id: string;
  toolName: string;
  label: string;
  detail?: string;
  status: 'running' | 'done' | 'error';
  durationMs?: number;
}

export interface ChiefProactiveQuestionOptionV1 {
  id: string;
  label: string;
  commandText: string;
  tone?: 'mint' | 'amber' | 'neutral';
}

export interface ChiefProactiveQuestionV1 {
  id: string;
  sessionKey?: string;
  sessionTitle?: string;
  missionId?: string;
  prompt: string;
  options: ChiefProactiveQuestionOptionV1[];
  resolvedOptionId?: string;
}

export interface TrackedSessionV1 {
  sessionKey: string;
  title: string;
  chatType: 'p2p' | 'group' | 'topic';
  memberCount: number;
  isExternal: boolean;
  isPinned: boolean;
  watchCondition?: string;
  effectiveTier?: AutonomyTierV1;
  activeMission?: SessionMissionV1;
  lastViewedAt: number;
  lastClueAt: number;
  suggestUnpin: boolean;
  badgeLabel?: string;
  badgeTone?: 'mint' | 'amber' | 'neutral';
  lastMessagePreview?: string;
  myActivityAt?: number;
  hasUnviewedActivity?: boolean;
  sessionTag?: 'at_me' | 'soc_bug' | 'dm' | 'active';
  aliasSessionKeys?: string[];
  updatedAt: number;
}

export interface PersonHoverSummaryV1 {
  personId: string;
  displayName: string;
  roleSummary: string;
  ownedModules: string[];
  openCommitments: Array<{ id: string; kind: string; summary: string; dueAt: number | null }>;
}

export interface SessionTrackingViewPayloadV1 {
  session: TrackedSessionV1;
  effectiveTier: AutonomyTierV1;
  sessionRules: AutonomyRuleV1[];
  feishuDeepLink: string;
  topDeltaSummary: {
    unviewedTopicCount: number;
    topicBadges: Array<{ clueId: string; title: string; status: ClueStatusV1 }>;
    unfulfilledCommitments: Array<{ id: string; summary: string; openedAt: number; dueAt: number | null }>;
    delegatedActions: Array<{
      outboundId: string;
      msgId?: string;
      feishuMsgId?: string;
      text: string;
      status: 'countdown' | 'pending_ack' | 'sent' | 'send_failed' | 'recalled';
      deliveryStatus?: 'countdown' | 'pending_ack' | 'sent' | 'send_failed' | 'recalled';
      deliveryError?: string;
      countdownEndsAt?: number;
      canRecall: boolean;
      sentAt: number;
    }>;
  };
  clues: ClueRecordV1[];
  foldedChatterCount: number;
  foldedChatterSummary: string;
  timelineMessages: ClueMessageItemV1[];
  peopleDirectory: Record<string, PersonHoverSummaryV1>;
  epistemicReceipts?: EpistemicProbeReceipt[];
  foldedExternalClues?: FoldedExternalClue[];
  anchorCitation?: {
    msgId: string;
    position?: number;
    senderName: string;
    occurredAt: number;
    quoteSnapshot: string;
    foundInTimeline: boolean;
  };
}

export interface ChiefSourceRefV1 {
  sessionKey: string;
  title: string;
  clueId?: string;
  tag?: 'soc_bug' | 'at_me' | 'dm' | 'active' | 'bot_notice';
  preview?: string;
}

export type ChiefActionKindV1 =
  | 'peek_source'
  | 'send_reply'
  | 'investigate_code'
  | 'mute_session'
  | 'dismiss_clue';

export interface ChiefActionRecommendationV1 {
  id: string;
  kind: ChiefActionKindV1;
  label: string;
  description?: string;
  sessionKey: string;
  sessionTitle: string;
  clueId?: string;
  draftText?: string;
  investigatePrompt?: string;
}

export interface ChiefStreamMessageV1 {
  id: string;
  role: 'user' | 'twin' | 'briefing' | 'receipt_summary';
  content: string;
  via: 'desktop' | 'feishu_dm' | 'system';
  usedMemories: UsedMemoryItem[];
  ruleAppliedSummary?: string;
  citations?: ChiefCitationAnchorV1[];
  threadCards?: ChiefThreadCardV1[];
  sourceRefs?: ChiefSourceRefV1[];
  recommendedActions?: ChiefActionRecommendationV1[];
  toolSteps?: ChiefToolStepV1[];
  proactiveQuestion?: ChiefProactiveQuestionV1;
  createdAt: number;
}
