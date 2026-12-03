import type {
  AutonomySettings,
  AutonomyTier,
  BootstrapPayload,
  ChiefCollisionItem,
  ChiefMessage,
  ChiefThreadCard,
  ClueMessageItem,
  ClueRecord,
  EpistemicProbeReceipt,
  FoldedExternalClue,
  InlineCodeDiff,
  SessionTrackingViewData,
} from './types';

async function jsonRequest<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    ...init,
    headers: {
      'Content-Type': 'application/json',
      ...(init?.headers ?? {}),
    },
  });
  const data = (await res.json()) as T & { ok?: boolean; error?: string };
  if (!res.ok) {
    throw new Error(data?.error || `HTTP ${res.status}`);
  }
  return data;
}

export interface ApiAuthorizedRepo {
  readonly id: string;
  readonly path: string;
  readonly branch: string;
  readonly exists: boolean;
}

export interface ApiDevPartnerTask {
  readonly id: string;
  readonly repoId: string;
  readonly repoPath?: string;
  readonly worktreePath?: string;
  readonly branchName: string;
  readonly title: string;
  readonly status:
    | 'running'
    | 'awaiting_diff_review'
    | 'applied_to_repo'
    | 'draft_mr_opened'
    | 'abandoned';
  readonly steps?: readonly string[];
  readonly changedFiles?: readonly string[];
  readonly rawUnifiedDiff?: string;
  readonly diffSummary: string;
  readonly diffPatch?: InlineCodeDiff;
  readonly draftMrUrl?: string;
  readonly contextTokens: number;
}

export interface ApiMeetingRecord {
  readonly id: string;
  readonly title: string;
  readonly stage: 'upcoming' | 'live' | 'ended';
  readonly scheduledStartAt: number;
  readonly postSummary?: string;
  readonly createdLoopIds: readonly string[];
}

export const api = {
  bootstrap: () => jsonRequest<BootstrapPayload>('/api/v1/bootstrap?checkBriefing=1'),

  syncFeishuNow: () =>
    jsonRequest<{
      ok: boolean;
      caughtUp: number;
      activeClues: BootstrapPayload['activeClues'];
      pinnedSessions: BootstrapPayload['pinnedSessions'];
      recentFeishuSessions: BootstrapPayload['recentFeishuSessions'];
      moreFeishuSessions?: BootstrapPayload['moreFeishuSessions'];
      feishuIngress: BootstrapPayload['feishuIngress'];
    }>('/api/v1/feishu/sync', { method: 'POST', body: JSON.stringify({}) }),

  reconnectFeishu: () =>
    jsonRequest<{
      ok: boolean;
      feishuIngress?: BootstrapPayload['feishuIngress'];
      activeClues?: BootstrapPayload['activeClues'];
      pinnedSessions?: BootstrapPayload['pinnedSessions'];
      recentFeishuSessions?: BootstrapPayload['recentFeishuSessions'];
      moreFeishuSessions?: BootstrapPayload['moreFeishuSessions'];
    }>('/api/v1/feishu/reconnect', { method: 'POST', body: JSON.stringify({}) }),

  cleanupSessions: (payload: {
    mode: 'more_all' | 'selected' | 'stale_clues';
    sessionKeys?: readonly string[];
  }) =>
    jsonRequest<{
      ok: boolean;
      cleanedCount: number;
      activeClues: BootstrapPayload['activeClues'];
      pinnedSessions: BootstrapPayload['pinnedSessions'];
      recentFeishuSessions: BootstrapPayload['recentFeishuSessions'];
      moreFeishuSessions: BootstrapPayload['moreFeishuSessions'];
    }>('/api/v1/sessions/cleanup', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  reportWindowFocus: (focused: boolean) =>
    jsonRequest<{ ok: boolean; focused: boolean }>('/api/v1/presence/focus', {
      method: 'POST',
      body: JSON.stringify({ focused }),
    }),

  sendChief: (text: string) =>
    jsonRequest<{
      ok: boolean;
      userMsg: BootstrapPayload['chiefMessages'][number];
      twinMsg: BootstrapPayload['chiefMessages'][number];
      activeClues: BootstrapPayload['activeClues'];
      pinnedSessions: BootstrapPayload['pinnedSessions'];
      recentFeishuSessions?: BootstrapPayload['recentFeishuSessions'];
      moreFeishuSessions?: BootstrapPayload['moreFeishuSessions'];
      autonomyRules: BootstrapPayload['autonomyRules'];
    }>('/api/v1/chief/send', {
      method: 'POST',
      body: JSON.stringify({ text, via: 'desktop' }),
    }),

  synthesizeCardDraft: (payload: {
    messageId?: string;
    cardId?: string;
    clueId?: string;
    sessionKey: string;
    triggerMsgId: string;
    decisionText: string;
  }) =>
    jsonRequest<{
      ok: boolean;
      draftText: string;
      card?: ChiefThreadCard;
      clue?: ClueRecord;
      activeClues?: readonly ClueRecord[];
    }>('/api/v1/chief/cards/synthesize-draft', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  actClue: (
    clueId: string,
    action: 'send_draft' | 'ignore' | 'mark_self_replied' | 'teach_auto_similar',
    opts?: string | { readonly editedDraftText?: string; readonly forceAfterCollision?: boolean },
  ) => {
    const editedDraftText = typeof opts === 'string' ? opts : opts?.editedDraftText;
    const forceAfterCollision =
      typeof opts === 'object' && opts !== null ? opts.forceAfterCollision : undefined;
    return jsonRequest<{
      ok: boolean;
      collision?: boolean;
      collisionMessages?: readonly ChiefCollisionItem[];
      card?: ChiefThreadCard;
      clue?: ClueRecord;
      activeClues?: readonly ClueRecord[];
    }>('/api/v1/clues/act', {
      method: 'POST',
      body: JSON.stringify({
        clueId,
        action,
        editedDraftText,
        forceAfterCollision,
        via: 'desktop',
      }),
    });
  },

  getSessionView: (sessionKey: string, anchorMsgId?: string) =>
    jsonRequest<{ ok: boolean; view: SessionTrackingViewData }>(
      `/api/v1/sessions/${encodeURIComponent(sessionKey)}${
        anchorMsgId ? `?anchorMsgId=${encodeURIComponent(anchorMsgId)}` : ''
      }`,
    ),

  loadOlderHistory: (sessionKey: string, beforePosition: number) =>
    jsonRequest<{ ok: boolean; messages: ClueMessageItem[] }>(
      `/api/v1/sessions/${encodeURIComponent(sessionKey)}/history?beforePosition=${beforePosition}&limit=25`,
    ),

  pinSession: (
    sessionKey: string,
    payload: { isPinned: boolean; title?: string; chatType?: string; watchCondition?: string },
  ) =>
    jsonRequest<{ ok: boolean; pinnedSessions: BootstrapPayload['pinnedSessions'] }>(
      `/api/v1/sessions/${encodeURIComponent(sessionKey)}/pin`,
      { method: 'POST', body: JSON.stringify(payload) },
    ),

  unpinAllSessions: () =>
    jsonRequest<{
      ok: boolean;
      cleared: number;
      pinnedSessions: BootstrapPayload['pinnedSessions'];
      recentFeishuSessions: BootstrapPayload['recentFeishuSessions'];
    }>('/api/v1/sessions/unpin-all', {
      method: 'POST',
      body: JSON.stringify({}),
    }),

  setSessionTier: (sessionKey: string, tier: AutonomyTier | 'inherit', title?: string) =>
    jsonRequest<{
      ok: boolean;
      effectiveTier: AutonomyTier;
      view: SessionTrackingViewData;
      rules: BootstrapPayload['autonomyRules'];
    }>(`/api/v1/sessions/${encodeURIComponent(sessionKey)}/tier`, {
      method: 'POST',
      body: JSON.stringify({ tier, title }),
    }),

  whisperSession: (sessionKey: string, text: string, clueId?: string) =>
    jsonRequest<{
      ok: boolean;
      reply: string;
      updatedDraft?: string;
      learnedRule?: string;
      view: SessionTrackingViewData;
    }>(`/api/v1/sessions/${encodeURIComponent(sessionKey)}/whisper`, {
      method: 'POST',
      body: JSON.stringify({ text, clueId }),
    }),

  sendSelfInSession: (sessionKey: string, text: string, replyToMsgId?: string) =>
    jsonRequest<{ ok: boolean; view: SessionTrackingViewData }>(
      `/api/v1/sessions/${encodeURIComponent(sessionKey)}/send-self`,
      { method: 'POST', body: JSON.stringify({ text, replyToMsgId }) },
    ),

  recallOutbound: (outboundId: string) =>
    jsonRequest<{ ok: boolean; reason: string }>('/api/v1/outbound/recall', {
      method: 'POST',
      body: JSON.stringify({ outboundId }),
    }),

  amendOutbound: (outboundId: string, text: string) =>
    jsonRequest<{ ok: boolean }>('/api/v1/outbound/amend', {
      method: 'POST',
      body: JSON.stringify({ outboundId, text }),
    }),

  retryOutbound: async (outboundId: string): Promise<{
    readonly ok: boolean;
    readonly feishuMsgId?: string;
    readonly view?: SessionTrackingViewData;
    readonly error?: string;
    readonly fallback?: boolean;
  }> => {
    try {
      return await jsonRequest<{
        readonly ok: boolean;
        readonly feishuMsgId?: string;
        readonly view?: SessionTrackingViewData;
        readonly error?: string;
      }>('/api/v1/outbound/retry', {
        method: 'POST',
        body: JSON.stringify({ outboundId }),
      });
    } catch (err) {
      return {
        ok: false,
        fallback: true,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  },

  verifyEpistemicNow: async (
    clueIds?: readonly string[],
  ): Promise<{
    readonly ok: boolean;
    readonly receipts?: readonly EpistemicProbeReceipt[];
    readonly foldedExternalClues?: readonly FoldedExternalClue[];
    readonly autoSettledClueIds?: readonly string[];
    readonly tokensUsed?: number;
    readonly fallback?: boolean;
  }> => {
    try {
      return await jsonRequest<{
        readonly ok: boolean;
        readonly receipts?: readonly EpistemicProbeReceipt[];
        readonly foldedExternalClues?: readonly FoldedExternalClue[];
        readonly autoSettledClueIds?: readonly string[];
        readonly tokensUsed?: number;
      }>('/api/v1/epistemic/verify', {
        method: 'POST',
        body: JSON.stringify({ clueIds }),
      });
    } catch {
      return { ok: false, fallback: true };
    }
  },

  restoreFoldedClue: async (
    clueId: string,
  ): Promise<{
    readonly ok: boolean;
    readonly activeClues?: BootstrapPayload['activeClues'];
    readonly foldedExternalClues?: readonly FoldedExternalClue[];
    readonly fallback?: boolean;
  }> => {
    try {
      return await jsonRequest<{
        readonly ok: boolean;
        readonly activeClues?: BootstrapPayload['activeClues'];
        readonly foldedExternalClues?: readonly FoldedExternalClue[];
      }>('/api/v1/epistemic/restore', {
        method: 'POST',
        body: JSON.stringify({ clueId }),
      });
    } catch {
      return { ok: false, fallback: true };
    }
  },

  memoryFeedback: (memoryId: string, feedback: 'wrong' | 'forget' | 'irrelevant') =>
    jsonRequest<{ ok: boolean; message: string }>('/api/v1/memory/feedback', {
      method: 'POST',
      body: JSON.stringify({ memoryId, feedback }),
    }),

  updateAutonomySettings: (patch: Partial<AutonomySettings>) =>
    jsonRequest<{ ok: boolean; settings: AutonomySettings }>('/api/v1/autonomy/settings', {
      method: 'POST',
      body: JSON.stringify(patch),
    }),

  deleteRule: (ruleId: string) =>
    jsonRequest<{ ok: boolean; rules: BootstrapPayload['autonomyRules'] }>(
      `/api/v1/autonomy/rules/${encodeURIComponent(ruleId)}`,
      { method: 'DELETE' },
    ),

  decideProposal: (proposalId: string, approve: boolean) =>
    jsonRequest<{
      ok: boolean;
      proposals: BootstrapPayload['pendingProposals'];
      rules: BootstrapPayload['autonomyRules'];
    }>('/api/v1/autonomy/proposals/decide', {
      method: 'POST',
      body: JSON.stringify({ proposalId, approve }),
    }),

  getDevPartner: () =>
    jsonRequest<{
      ok: boolean;
      repos?: ApiAuthorizedRepo[];
      tasks: ApiDevPartnerTask[];
      messages: Array<ChiefMessage & { rawUnifiedDiff?: string }>;
    }>('/api/v1/partner/dev'),

  addDevRepo: (repoPath: string, repoId?: string) =>
    jsonRequest<{ ok: boolean; repos: ApiAuthorizedRepo[] }>('/api/v1/partner/dev/repos', {
      method: 'POST',
      body: JSON.stringify({ repoPath, repoId }),
    }),

  sendDevPartner: (text: string, opts?: { repoId?: string; mode?: 'ask' | 'worktree' }) =>
    jsonRequest<{
      ok: boolean;
      userMsg: ChiefMessage;
      partnerMsg: ChiefMessage & { rawUnifiedDiff?: string };
      tasks: ApiDevPartnerTask[];
      repos?: ApiAuthorizedRepo[];
    }>('/api/v1/partner/dev/send', {
      method: 'POST',
      body: JSON.stringify({ text, repoId: opts?.repoId, mode: opts?.mode }),
    }),

  actDevPartnerTask: (
    taskId: string,
    action: 'apply_to_repo' | 'open_draft_mr' | 'request_revision' | 'abandon',
    revisionInstruction?: string,
  ) =>
    jsonRequest<{ ok: boolean; tasks: ApiDevPartnerTask[]; message: string }>(
      '/api/v1/partner/dev/act',
      {
        method: 'POST',
        body: JSON.stringify({ taskId, action, revisionInstruction }),
      },
    ),

  buildDevContextPack: (taskPrompt: string, repoId?: string) =>
    jsonRequest<{
      ok: boolean;
      estimatedTokens: number;
      shadowMemoriesDisabled: boolean;
      threadMemoryMode: string;
    }>('/api/v1/partner/dev/context-pack', {
      method: 'POST',
      body: JSON.stringify({ taskPrompt, repoId }),
    }),

  getMeetingPartner: () =>
    jsonRequest<{ ok: boolean; meetings: ApiMeetingRecord[]; messages: ChiefMessage[] }>(
      '/api/v1/partner/meeting',
    ),

  askMeetingPartner: (text: string) =>
    jsonRequest<{ ok: boolean; userMsg: ChiefMessage; advisorMsg: ChiefMessage }>(
      '/api/v1/partner/meeting/ask',
      {
        method: 'POST',
        body: JSON.stringify({ text }),
      },
    ),
};
