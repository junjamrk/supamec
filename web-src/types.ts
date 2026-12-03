export type AutonomyTier = 'strict' | 'default' | 'auto' | 'bypass';

export type ClueStatus = 'needs_you' | 'processing' | 'delayed_send' | 'handled' | 'ignored';

export type OutboundDeliveryStatus =
  | 'countdown'
  | 'pending_ack'
  | 'sent'
  | 'send_failed'
  | 'recalled';

export type EpistemicAdapterKind =
  | 'bytedcli'
  | 'lark-cli'
  | 'git'
  | 'lark_im_message'
  | 'lark_thread'
  | 'lark_p2p_contact'
  | 'meego_workitem'
  | 'codebase_mr'
  | 'lark_approval'
  | 'git_ref';

export interface EpistemicProbeReceipt {
  readonly id: string;
  readonly probeId?: string;
  readonly clueId?: string;
  readonly sessionKey?: string;
  readonly adapter: EpistemicAdapterKind | string;
  readonly title: string;
  readonly summary: string;
  readonly statusTone?: 'mint' | 'amber' | 'vermilion' | 'neutral';
  readonly statusBadge?: string;
  readonly resolutionNote?: string;
  readonly externalUrl?: string;
  readonly observedAt: number;
  readonly tokensUsed?: number;
  readonly evidenceGrade?: 'strong' | 'weak' | 'insufficient';
}

export interface FoldedExternalClue {
  readonly clueId: string;
  readonly sessionKey: string;
  readonly sessionTitle: string;
  readonly summary: string;
  readonly reason: string;
  readonly adapter?: EpistemicAdapterKind | string;
  readonly evidenceGrade?: 'strong' | 'weak';
  readonly externalUrl?: string;
  readonly foldedAt: number;
  readonly canRestore?: boolean;
}

export interface UsedMemoryItem {
  readonly id: string;
  readonly kind: 'claim' | 'episode' | 'decision';
  readonly summary: string;
  readonly trustTier: string;
  readonly occurredAt: number;
  readonly verifyState?: 'ok' | 'healed' | 'stale' | 'broken';
  readonly citations: readonly string[];
}

export interface ClueMessageItem {
  readonly msgId: string;
  readonly senderId?: string;
  readonly senderName: string;
  readonly senderRole: 'peer' | 'self' | 'twin_delegated' | 'bot';
  readonly text: string;
  readonly occurredAt: number;
  readonly position?: number;
  readonly replyToMsgId?: string;
  readonly replyPreview?: { readonly senderName: string; readonly text: string };
  readonly imageUrls?: readonly string[];
  readonly isSocBug?: boolean;
  readonly isAtMe?: boolean;
  readonly topicTag?: string;
  readonly ghostAnnotation?: string;
  readonly ghostCitation?: string;
  readonly isFoldedNoise?: boolean;
  readonly canRecall?: boolean;
  readonly countdownEndsAt?: number;
  readonly deliveryStatus?: OutboundDeliveryStatus;
  readonly feishuMsgId?: string;
  readonly deliveryError?: string;
  readonly outboundId?: string;
}

export interface ChiefCollisionItem {
  readonly msgId: string;
  readonly senderName: string;
  readonly isSelf: boolean;
  readonly text: string;
  readonly occurredAt?: number;
}

export interface ClueRecord {
  readonly id: string;
  readonly sessionKey: string;
  readonly sessionTitle: string;
  readonly chatType: 'p2p' | 'group' | 'topic';
  readonly memberCount: number;
  readonly isExternal: boolean;
  readonly threadId?: string;
  readonly topicLabel?: string;
  readonly triggerMsgId: string;
  readonly triggerPosition?: number;
  readonly triggerQuoteSnapshot?: string;
  readonly triggerSenderId?: string;
  readonly triggerSenderName: string;
  readonly category: string;
  readonly status: ClueStatus;
  readonly summary: string;
  readonly crossSessionHint?: string;
  readonly draftText?: string;
  readonly decisionPrompt?: string;
  readonly decisionOptions?: readonly string[];
  readonly collisionMessages?: readonly ChiefCollisionItem[];
  readonly draftUpdatedCount: number;
  readonly effectiveTier: AutonomyTier;
  readonly matchedRuleSummary?: string;
  readonly redlineReasons: readonly string[];
  readonly usedMemories: readonly UsedMemoryItem[];
  readonly messages: readonly ClueMessageItem[];
  readonly linkedPartnerTaskId?: string;
  readonly handledNote?: string;
  readonly isSocBug?: boolean;
  readonly bugTicketUrl?: string;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface SessionMission {
  readonly id: string;
  readonly sessionKey: string;
  readonly sessionTitle: string;
  readonly chatType: 'p2p' | 'group' | 'topic';
  readonly goal: string;
  readonly tier: 'auto' | 'bypass';
  readonly leaseState: 'active' | 'paused_by_self' | 'paused_needs_user' | 'completed';
  readonly pauseReason?: string;
  readonly turnsSent: number;
  readonly maxTurns: number;
  readonly expiresAt: number;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface ChiefToolStep {
  readonly id: string;
  readonly toolName: string;
  readonly label: string;
  readonly detail?: string;
  readonly status: 'running' | 'done' | 'error';
  readonly durationMs?: number;
}

export interface ChiefProactiveQuestionOption {
  readonly id: string;
  readonly label: string;
  readonly commandText: string;
  readonly tone?: 'mint' | 'amber' | 'neutral';
}

export interface ChiefProactiveQuestion {
  readonly id: string;
  readonly sessionKey?: string;
  readonly sessionTitle?: string;
  readonly missionId?: string;
  readonly prompt: string;
  readonly options: readonly ChiefProactiveQuestionOption[];
}

export interface TrackedSession {
  readonly sessionKey: string;
  readonly title: string;
  readonly chatType: 'p2p' | 'group' | 'topic';
  readonly memberCount: number;
  readonly isExternal: boolean;
  readonly isPinned: boolean;
  readonly watchCondition?: string;
  readonly lastViewedAt: number;
  readonly lastClueAt: number;
  readonly suggestUnpin: boolean;
  readonly badgeLabel?: string;
  readonly badgeTone?: 'mint' | 'amber' | 'neutral';
  readonly lastMessagePreview?: string;
  readonly myActivityAt?: number;
  readonly hasUnviewedActivity?: boolean;
  readonly effectiveTier?: AutonomyTier;
  readonly activeMission?: SessionMission;
  readonly sessionTag?: 'at_me' | 'soc_bug' | 'dm' | 'active';
  readonly aliasSessionKeys?: readonly string[];
  readonly updatedAt: number;
}

export interface AutonomyRule {
  readonly id: string;
  readonly scopeKind: string;
  readonly scopeTarget?: string;
  readonly scopeLabel?: string;
  readonly category?: string;
  readonly tier: AutonomyTier;
  readonly humanSummary: string;
  readonly learnedVia: string;
  readonly createdAt: number;
}

export interface AutonomyRuleProposal {
  readonly id: string;
  readonly promptText: string;
  readonly proposedTier: AutonomyTier;
  readonly uneditedStreak: number;
}

export interface AutonomySettings {
  readonly globalInitialTier: AutonomyTier;
  readonly workWhileAway: boolean;
}

export interface InlineCodeDiff {
  readonly filePath: string;
  readonly hunkHeader: string;
  readonly contextComment: string;
  readonly removedLine: string;
  readonly addedLine: string;
}

export interface ChiefSourceRef {
  readonly sessionKey: string;
  readonly title: string;
  readonly clueId?: string;
  readonly tag?: 'soc_bug' | 'at_me' | 'dm' | 'active' | 'bot_notice';
  readonly preview?: string;
}

export type ChiefActionKind =
  | 'peek_source'
  | 'send_reply'
  | 'investigate_code'
  | 'mute_session'
  | 'dismiss_clue';

export interface ChiefActionRecommendation {
  readonly id: string;
  readonly kind: ChiefActionKind;
  readonly label: string;
  readonly description?: string;
  readonly sessionKey: string;
  readonly sessionTitle: string;
  readonly clueId?: string;
  readonly draftText?: string;
  readonly investigatePrompt?: string;
}

export interface ChiefCitationAnchor {
  readonly sessionKey: string;
  readonly sessionTitle: string;
  readonly msgId: string;
  readonly position?: number;
  readonly senderName: string;
  readonly occurredAt: number;
  readonly quoteSnapshot: string;
  readonly tag?: 'soc_bug' | 'at_me' | 'dm' | 'active';
}

export type ChiefThreadCardState =
  | 'draft_ready'
  | 'needs_decision'
  | 'collision_paused'
  | 'action_only'
  | 'sent'
  | 'archived';

export interface ChiefThreadCard {
  readonly id: string;
  readonly clueId?: string;
  readonly sessionKey: string;
  readonly sessionTitle: string;
  readonly chatType: 'p2p' | 'group' | 'topic';
  readonly triggerMsgId: string;
  readonly triggerPosition?: number;
  readonly triggerSenderName: string;
  readonly triggerOccurredAt: number;
  readonly triggerQuoteSnapshot: string;
  readonly state: ChiefThreadCardState;
  readonly summary: string;
  readonly basisLabel?: string;
  readonly draftText?: string;
  readonly decisionPrompt?: string;
  readonly decisionOptions?: readonly string[];
  readonly selectedDecision?: string;
  readonly canInvestigateCode?: boolean;
  readonly investigatePrompt?: string;
  readonly canMuteSession?: boolean;
  readonly collisionMessages?: readonly ChiefCollisionItem[];
}

export interface ChiefMessage {
  readonly id: string;
  readonly role: 'user' | 'twin' | 'briefing' | 'receipt_summary';
  readonly authorLabel?: string;
  readonly modelTag?: string;
  readonly content: string;
  readonly via: 'desktop' | 'feishu_dm' | 'system';
  readonly usedMemories: readonly UsedMemoryItem[];
  readonly ruleAppliedSummary?: string;
  readonly citations?: readonly ChiefCitationAnchor[];
  readonly threadCards?: readonly ChiefThreadCard[];
  readonly sourceRefs?: readonly ChiefSourceRef[];
  readonly toolSteps?: readonly ChiefToolStep[];
  readonly proactiveQuestion?: ChiefProactiveQuestion;
  readonly recommendedActions?: readonly ChiefActionRecommendation[];
  readonly codeDiff?: InlineCodeDiff;
  readonly createdAt: number;
}

export interface PersonHoverSummary {
  readonly personId: string;
  readonly displayName: string;
  readonly roleSummary: string;
  readonly ownedModules: readonly string[];
  readonly activeStatusLabel?: string;
  readonly lastActiveAt?: number;
  readonly isOnline?: boolean;
  readonly openCommitments: ReadonlyArray<{
    readonly id: string;
    readonly kind: string;
    readonly summary: string;
    readonly dueAt: number | null;
  }>;
}

export interface SessionTrackingViewData {
  readonly session: TrackedSession;
  readonly effectiveTier: AutonomyTier;
  readonly sessionRules: readonly AutonomyRule[];
  readonly feishuDeepLink: string;
  readonly topDeltaSummary: {
    readonly unviewedTopicCount: number;
    readonly deltaWindowLabel?: string;
    readonly topicBadges: ReadonlyArray<{
      readonly clueId: string;
      readonly title: string;
      readonly status: ClueStatus;
    }>;
    readonly unfulfilledCommitments: ReadonlyArray<{
      readonly id: string;
      readonly summary: string;
      readonly openedAt: number;
      readonly dueAt: number | null;
    }>;
    readonly delegatedActions: ReadonlyArray<{
      readonly outboundId: string;
      readonly msgId?: string;
      readonly text: string;
      readonly status: OutboundDeliveryStatus;
      readonly deliveryStatus?: OutboundDeliveryStatus;
      readonly feishuMsgId?: string;
      readonly deliveryError?: string;
      readonly countdownEndsAt?: number;
      readonly canRecall: boolean;
      readonly sentAt: number;
    }>;
  };
  readonly clues: readonly ClueRecord[];
  readonly foldedChatterCount: number;
  readonly foldedChatterSummary: string;
  readonly foldedPreviewLines?: readonly string[];
  readonly timelineMessages: readonly ClueMessageItem[];
  readonly peopleDirectory: Readonly<Record<string, PersonHoverSummary>>;
  readonly anchorCitation?: {
    readonly msgId: string;
    readonly position?: number;
    readonly senderName: string;
    readonly occurredAt: number;
    readonly quoteSnapshot: string;
    readonly foundInTimeline: boolean;
  };
  readonly epistemicReceipts?: readonly EpistemicProbeReceipt[];
  readonly foldedExternalClues?: readonly FoldedExternalClue[];
}

export interface WorktreeTaskItem {
  readonly id: string;
  readonly branchName: string;
  readonly title: string;
  readonly status: 'review_diff' | 'running' | 'merged';
  readonly statusLabel: string;
  readonly metaTag: string;
  readonly worktreePath?: string;
  readonly changedFiles?: readonly string[];
  readonly steps?: readonly string[];
  readonly rawUnifiedDiff?: string;
  readonly diffPreview?: InlineCodeDiff;
}

export interface FeishuIngressStatus {
  readonly mode: 'lark_chat_ops_ws' | 'lark_cli_poll' | 'needs_login' | 'lock_conflict' | 'missing_venv' | 'error';
  readonly connected: boolean;
  readonly detail: string;
  readonly loginCommand?: string;
  readonly lockConflictPid?: number | null;
  readonly lastError?: string | null;
  readonly canForceReconnect?: boolean;
  readonly syncedChatsCount: number;
  readonly lastEventAt: number | null;
}

export interface BootstrapPayload {
  readonly ok: boolean;
  readonly twinName: string;
  readonly avatarUrl: string;
  readonly invertAvatarForTwin: boolean;
  readonly counts: { readonly needsYou: number; readonly processing: number };
  readonly chiefMessages: readonly ChiefMessage[];
  readonly activeClues: readonly ClueRecord[];
  readonly pinnedSessions: readonly TrackedSession[];
  readonly recentFeishuSessions?: readonly TrackedSession[];
  readonly moreFeishuSessions?: readonly TrackedSession[];
  readonly feishuIngress?: FeishuIngressStatus;
  readonly autonomySettings: AutonomySettings;
  readonly autonomyRules: readonly AutonomyRule[];
  readonly pendingProposals: readonly AutonomyRuleProposal[];
  readonly epistemicReceipts?: readonly EpistemicProbeReceipt[];
  readonly foldedExternalClues?: readonly FoldedExternalClue[];
  readonly epistemicStats?: {
    readonly l0ProbeLatencyMs?: number;
    readonly savedTokenPercent?: number;
    readonly activeProbesCount?: number;
    readonly dailyL1TokensUsed?: number;
  };
  readonly providers?: {
    readonly activeProviderId: string;
    readonly activeModel: string;
    readonly providers: ReadonlyArray<{
      readonly id: string;
      readonly name: string;
      readonly health: { readonly status: string; readonly detail: string };
    }>;
  } | null;
  readonly connections: Readonly<Record<string, { readonly ok: boolean; readonly detail: string }>>;
}
