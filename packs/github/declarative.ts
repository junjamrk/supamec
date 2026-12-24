import { formatRef, type Observation, type SourceAdapter } from '../../core/sdk/index.ts'

export type GitHubItemStatus = 'new' | 'progressed' | 'resolved'

export interface UnifiedGitHubItem {
  readonly kind: 'pull_request' | 'issue'
  readonly repo: string
  readonly number: number
  readonly title: string
  readonly state: 'open' | 'closed' | 'merged'
  readonly lifecycleStatus: GitHubItemStatus
  readonly author: string
  readonly assignees: readonly string[]
  readonly requestedReviewers: readonly string[]
  readonly updatedAt: string
  readonly url?: string
  readonly headBranch?: string
  readonly baseBranch?: string
}

/**
 * Single unified declarative GitHub source specification (F7).
 * Replaces the 3 fragmented GitHub implementations (CLI capability, webhook-only normalizer,
 * and hardcoded private-only REST connector) with one declarative schema and per-source `localOnly` switch.
 */
export function buildGitHubSourceDeclaration(opts: { readonly localOnly?: boolean; readonly trusted?: boolean } = {}): NonNullable<SourceAdapter['declaration']> {
  return {
    id: 'github.user',
    platform: 'github',
    name: 'GitHub',
    version: '2.0.0',
    origin: 'builtin',
    transport: 'builtin_connector',
    configFields: [
      {
        key: 'token',
        label: 'GitHub personal access token',
        description: 'Leave blank to reuse an authenticated local gh CLI session.',
        kind: 'secret',
        required: false,
        secret: true,
        placeholder: 'ghp_… or github_pat_…',
      },
      {
        key: 'repositories',
        label: 'Repositories (optional owner/repo allowlist)',
        kind: 'text',
        required: false,
        secret: false,
        placeholder: 'owner/repo1, owner/repo2',
      },
      {
        key: 'localOnly',
        label: 'Local-only reading (never send GitHub content to cloud models)',
        kind: 'boolean',
        required: false,
        secret: false,
        defaultValue: false,
      },
    ],
    itemSchema: {
      idField: 'identifier',
      statusField: 'lifecycleStatus',
      refField: 'url',
      titleField: 'title',
      bodyField: 'summary',
      occurredAtField: 'updatedAt',
      sessionKeyField: 'repo',
      counterpartField: 'author',
      ownerAction: { field: 'ownerAction', opens: ['review_requested', 'assigned'], closes: ['reviewed', 'released'] },
    },
    risk: {
      level: 'low',
      readOnly: true,
      allowedDomains: ['api.github.com', 'uploads.github.com'],
      identityMode: 'owner',
      note: 'Reads your issues, pull requests, review comments and timelines.',
    },
    trusted: opts.trusted ?? true,
    localOnly: opts.localOnly ?? false,
    pollIntervalMs: 60_000,
    sessionProjection: {
      unit: 'per-connection',
      surface: 'builtin:review',
      supportsOutboundReply: false,
      supportedActions: ['review'],
    },
    initialHistoryBudget: {
      maxLookbackDays: 14,
      maxItems: 500,
      estimatedEventQuotaCost: 50,
      requiresExplicitOwnerConsent: true,
    },
  }
}

export function mapGitHubStateToLifecycle(state: 'open' | 'closed' | 'merged', isUpdate = false): GitHubItemStatus {
  if (state === 'merged' || state === 'closed') return 'resolved'
  return isUpdate ? 'progressed' : 'new'
}

export function unifiedGitHubEntityKey(repo: string, kind: 'pr' | 'issue', number: number): string {
  return formatRef({
    platform: 'github',
    tenant: 'repo',
    kind: 'entity',
    nativeId: `${repo}#${kind}:${number}`,
  })
}

export function unifiedGitHubItemToObservation(item: Omit<UnifiedGitHubItem, 'lifecycleStatus'> & { lifecycleStatus?: GitHubItemStatus }, observedAtIso: string): Observation {
  const kindTag = item.kind === 'pull_request' ? 'pr' : 'issue'
  const entityType = item.kind === 'pull_request' ? 'github.pull_request' : 'github.issue'
  const entityKey = unifiedGitHubEntityKey(item.repo, kindTag, item.number)
  const updatedMs = Date.parse(item.updatedAt) || Date.parse(observedAtIso)
  const lifecycleStatus = item.lifecycleStatus ?? mapGitHubStateToLifecycle(item.state)
  return {
    status: 'ok',
    entityKey,
    entityType,
    observedAt: observedAtIso,
    evidenceVersion: '2',
    source: {
      capability: 'github',
      command: item.kind === 'pull_request' ? 'pr' : 'issue',
      args: [item.repo, String(item.number)],
    },
    freshness: {
      maxAgeSec: item.state === 'open' ? 600 : 86_400,
      swrSec: 60,
      sieSec: 3600,
    },
    fields: {
      repo: item.repo,
      number: item.number,
      identifier: `${item.repo}#${item.number}`,
      kind: item.kind,
      title: item.title,
      state: item.state,
      lifecycleStatus,
      author: item.author,
      assignees: [...item.assignees],
      requestedReviewers: [...item.requestedReviewers],
      updatedAt: updatedMs,
      ...(item.url ? { url: item.url } : {}),
    },
  }
}
