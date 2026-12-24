import { createHmac, timingSafeEqual } from 'node:crypto'
import { z } from 'zod'
import {
  type CanonicalToolDescriptor,
  type Capability,
  type Clock,
  defaultSandboxCommandRunner,
  type EgressBroker,
  formatRef,
  type GroundingReceipt,
  type McpShapeTool,
  type Obligation,
  type Observation,
  parseRef,
  type ProjectedObligation,
  type ResponsibilityFact,
  runSandboxedCommand,
  type SandboxBinaryResolver,
  type SandboxCommandRunner,
  WebhookDeduplicator,
} from '../../core/sdk/index.ts'
import { createGitForgeChannelWriters, enhanceForgeChannelWriters, type GitForgeTransport } from '../coding/index.ts'
import type { ChannelWriter, BuiltinScenarioPack } from '../types.ts'
import { buildGitHubSourceDeclaration, mapGitHubStateToLifecycle, unifiedGitHubEntityKey, unifiedGitHubItemToObservation } from './declarative.ts'
import { githubScenario } from './scenario.ts'

export { GitHubReadConnector, githubStreamRef } from './connector.ts'
export { buildGitHubSourceDeclaration, mapGitHubStateToLifecycle, unifiedGitHubEntityKey, unifiedGitHubItemToObservation } from './declarative.ts'

export interface GitHubIssueOrPrItem {
  kind: 'pull_request' | 'issue'
  repo: string
  number: number
  title: string
  state: 'open' | 'closed' | 'merged'
  author: string
  assignees: string[]
  requestedReviewers: string[]
  updatedAt: string
  url?: string
  headBranch?: string
  baseBranch?: string
}

export interface GitHubCapabilityTransport {
  listPullRequests(repo: string, state?: 'open' | 'closed' | 'all'): Promise<GitHubIssueOrPrItem[]>
  listIssues(repo: string, state?: 'open' | 'closed' | 'all'): Promise<GitHubIssueOrPrItem[]>
  getPullRequest(repo: string, number: number): Promise<GitHubIssueOrPrItem>
  getIssue(repo: string, number: number): Promise<GitHubIssueOrPrItem>
}

function assertSafeRepo(repo: string): string {
  const trimmed = repo.trim()
  if (!trimmed || trimmed.startsWith('-') || !/^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/u.test(trimmed)) {
    throw new Error(`Invalid GitHub repository slug: '${repo}'`)
  }
  return trimmed
}

function normalizeRawGitHubItem(
  kind: 'pull_request' | 'issue',
  repo: string,
  raw: Record<string, unknown>,
  fallbackUpdatedAt: string,
): GitHubIssueOrPrItem {
  const rawState = String(raw.state ?? 'open').toLowerCase()
  const state: GitHubIssueOrPrItem['state'] =
    kind === 'pull_request' && (raw.merged === true || rawState === 'merged')
      ? 'merged'
      : rawState === 'closed' ? 'closed' : 'open'
  const authorObj = (raw.author ?? raw.user) as { login?: string } | undefined
  const assigneesArr = Array.isArray(raw.assignees) ? raw.assignees : []
  const revSource = raw.reviewRequests ?? raw.requested_reviewers
  const revArr = kind === 'pull_request' && Array.isArray(revSource) ? revSource : []
  const urlVal = typeof raw.url === 'string' ? raw.url : (typeof raw.html_url === 'string' ? raw.html_url : undefined)
  return {
    kind,
    repo,
    number: Number(raw.number ?? 0),
    title: String(raw.title ?? ''),
    state,
    author: String(authorObj?.login ?? ''),
    assignees: assigneesArr.map(a => String((a as { login?: string })?.login ?? '')).filter(Boolean),
    requestedReviewers: revArr.map(r => String((r as { login?: string; name?: string })?.login ?? (r as { name?: string })?.name ?? '')).filter(Boolean),
    updatedAt: String(raw.updatedAt ?? raw.updated_at ?? fallbackUpdatedAt),
    url: urlVal,
    ...(kind === 'pull_request' && typeof raw.headRefName === 'string' ? { headBranch: raw.headRefName } : {}),
    ...(kind === 'pull_request' && typeof raw.baseRefName === 'string' ? { baseBranch: raw.baseRefName } : {}),
  }
}

export const GITHUB_PACK_AUTHORIZED_DOMAINS: readonly string[] = [
  'api.github.com',
  'uploads.github.com',
]

export interface GitHubCliTransportOptions {
  cwd?: string
  homeDir?: string
  timeoutMs?: number
  egressBroker?: EgressBroker
  egressSessionToken?: string
  vaultKey?: string
  placeholderToken?: string
  commandRunner?: SandboxCommandRunner
  binaryResolver?: SandboxBinaryResolver
}

export function createDefaultGitHubCliTransport(
  opts: GitHubCliTransportOptions = {},
): GitHubCapabilityTransport {
  const placeholder = opts.placeholderToken ?? 'mec-placeholder-github-cli'
  const vaultKey = opts.vaultKey ?? 'github/token'
  if (opts.egressBroker) {
    for (const host of GITHUB_PACK_AUTHORIZED_DOMAINS) {
      opts.egressBroker.registerCredentialRule({
        id: `github-cli-${host}`,
        hostPattern: host,
        vaultKey,
        placeholderValue: placeholder,
        sourceHeader: 'authorization',
        targetHeader: 'authorization',
        headerPrefix: 'Bearer ',
      })
    }
  }

  const runGh = async (args: readonly string[]): Promise<string> => {
    const broker = opts.egressBroker
    let token = opts.egressSessionToken
    if (!token && broker) {
      try {
        token = broker.mintSessionToken({
          toolName: 'pack:github',
          allowedDomains: GITHUB_PACK_AUTHORIZED_DOMAINS,
          egressAllowedSecrets: [vaultKey],
          ttlMs: 30_000,
        })
      } catch {
        // Broker without sessionTokenSecret
      }
    }
    const baseRunner = opts.commandRunner ?? defaultSandboxCommandRunner
    const wrappedRunner: SandboxCommandRunner = async (bin, argv, runOpts) => {
      const childEnv: Record<string, string> = {
        ...runOpts.env,
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_TERMINAL_PROMPT: '0',
        GH_TOKEN: placeholder,
      }
      if (token) {
        childEnv.MEC_EGRESS_TOKEN = token
      }
      return baseRunner(bin, argv, { ...runOpts, env: childEnv })
    }
    const res = await runSandboxedCommand({
      cwd: opts.cwd ?? process.cwd(),
      command: 'gh',
      args: [...args],
      homeDir: opts.homeDir,
      readOnly: true,
      allowNetwork: false,
      loopbackProxyPort: broker?.loopbackPort ?? undefined,
      udsProxySocketPath: broker?.socketPath,
      caCertPath: broker?.caCertPath ?? undefined,
      egressSessionToken: token,
      ...(token ? { envAllowlist: { MEC_SESSION_TOKEN: token } } : {}),
      runtimeId: 'github-cap',
      timeoutMs: opts.timeoutMs ?? 15_000,
      binaryResolver: opts.binaryResolver,
      commandRunner: wrappedRunner,
    })
    if (!res.ok) {
      throw new Error(`gh CLI failed: ${res.stderr || `exit ${res.exitCode}`}`)
    }
    return res.stdout
  }

  const mapPr = (repo: string, raw: Record<string, unknown>): GitHubIssueOrPrItem =>
    normalizeRawGitHubItem('pull_request', repo, raw, new Date().toISOString())
  const mapIssue = (repo: string, raw: Record<string, unknown>): GitHubIssueOrPrItem =>
    normalizeRawGitHubItem('issue', repo, raw, new Date().toISOString())

  return {
    async listPullRequests(repo, state = 'open') {
      const safeRepo = assertSafeRepo(repo)
      const list = JSON.parse(await runGh([
        'pr', 'list', '--repo', safeRepo, '--state', state,
        '--json', 'number,title,state,author,assignees,reviewRequests,updatedAt,url,headRefName,baseRefName',
      ])) as Array<Record<string, unknown>>
      return list.map(item => mapPr(safeRepo, item))
    },
    async listIssues(repo, state = 'open') {
      const safeRepo = assertSafeRepo(repo)
      const list = JSON.parse(await runGh([
        'issue', 'list', '--repo', safeRepo, '--state', state,
        '--json', 'number,title,state,author,assignees,updatedAt,url',
      ])) as Array<Record<string, unknown>>
      return list.map(item => mapIssue(safeRepo, item))
    },
    async getPullRequest(repo, number) {
      const safeRepo = assertSafeRepo(repo)
      const raw = JSON.parse(await runGh([
        'pr', 'view', String(number), '--repo', safeRepo,
        '--json', 'number,title,state,author,assignees,reviewRequests,updatedAt,url,headRefName,baseRefName',
      ])) as Record<string, unknown>
      return mapPr(safeRepo, raw)
    },
    async getIssue(repo, number) {
      const safeRepo = assertSafeRepo(repo)
      const raw = JSON.parse(await runGh([
        'issue', 'view', String(number), '--repo', safeRepo,
        '--json', 'number,title,state,author,assignees,updatedAt,url',
      ])) as Record<string, unknown>
      return mapIssue(safeRepo, raw)
    },
  }
}

export function githubEntityKey(repo: string, kind: 'pr' | 'issue', number: number): string {
  return unifiedGitHubEntityKey(repo, kind, number)
}

export function itemToObservation(item: GitHubIssueOrPrItem, observedAtIso: string): Observation {
  return unifiedGitHubItemToObservation(item, observedAtIso)
}

export function projectGitHubObligation(
  entity: Observation,
  selfId: string,
  _prev?: Obligation | null,
): ProjectedObligation | null {
  if (entity.status !== 'ok') return null
  const fields = entity.fields
  const state = String(fields.state ?? 'open')
  const identifier = String(fields.identifier ?? entity.entityKey)
  const title = String(fields.title ?? '')
  const author = String(fields.author ?? '')
  const assignees = Array.isArray(fields.assignees) ? fields.assignees.map(String) : []
  const reviewers = Array.isArray(fields.requestedReviewers) ? fields.requestedReviewers.map(String) : []
  const updatedAt = typeof fields.updatedAt === 'number' ? fields.updatedAt : Date.parse(entity.observedAt)
  const isPr = entity.entityType === 'github.pull_request'
  const category = isPr ? 'mr' : 'request'

  if (state === 'merged' || state === 'closed') {
    return {
      phase: 'done',
      direction: 'waiting_on',
      revision: updatedAt,
      policy: 'github:v1',
      conclusion: `${identifier} · ${state === 'merged' ? 'Merged' : 'Closed'}`,
      conclusionEn: `${identifier} · ${state === 'merged' ? 'Merged' : 'Closed'}`,
      category,
      entityKey: entity.entityKey,
    }
  }

  const normalizedSelf = selfId.trim()
  const needsMyReview = normalizedSelf !== '' && reviewers.includes(normalizedSelf)
  const assignedToMe = normalizedSelf !== '' && assignees.includes(normalizedSelf)
  if (needsMyReview || assignedToMe) {
    const label = needsMyReview ? 'Review requested' : 'Assigned'
    return {
      phase: 'pending_me',
      direction: 'i_owe',
      revision: updatedAt,
      policy: 'github:v1',
      conclusion: `${identifier} · ${label}${title ? `: ${title.slice(0, 40)}` : ''}`,
      conclusionEn: `${identifier} · ${label}`,
      category,
      entityKey: entity.entityKey,
    }
  }

  if (normalizedSelf !== '' && author === normalizedSelf && reviewers.length > 0) {
    return {
      phase: 'waiting_other',
      direction: 'owed_to_me',
      revision: updatedAt,
      policy: 'github:v1',
      conclusion: `${identifier} · Waiting for review (${reviewers.join(', ')})`,
      conclusionEn: `${identifier} · Waiting for review`,
      category,
      entityKey: entity.entityKey,
    }
  }

  return {
    phase: 'released',
    direction: 'waiting_on',
    revision: updatedAt,
    policy: 'github:v1',
    conclusion: `${identifier} · Open`,
    conclusionEn: `${identifier} · Open`,
    category,
    entityKey: entity.entityKey,
  }
}

export class GitHubCapability implements Capability {
  readonly descriptor: Capability['descriptor']
  private readonly repositories: readonly string[]
  private readonly selfId: string
  private readonly clock: Clock
  private readonly transport: GitHubCapabilityTransport

  constructor(opts: {
    repositories: readonly string[]
    selfId?: string
    clock: Clock
    transport?: GitHubCapabilityTransport
  }) {
    this.repositories = opts.repositories.map(assertSafeRepo)
    this.selfId = opts.selfId?.trim() ?? ''
    this.clock = opts.clock
    this.transport = opts.transport ?? createDefaultGitHubCliTransport()
    this.descriptor = {
      name: 'github',
      entityTypes: ['github.pull_request', 'github.issue'],
      queries: [
        { name: 'prs', intervalSec: 300, freshness: { maxAgeSec: 600, swrSec: 60, sieSec: 3600 } },
        { name: 'issues', intervalSec: 600, freshness: { maxAgeSec: 900, swrSec: 60, sieSec: 3600 } },
      ],
      lookupRoutes: this.repositories.map(repo => ({
        platform: 'github',
        tenant: 'repo',
        nativeIdPrefix: `${repo}#`,
        entityType: 'github.pull_request',
        freshness: { maxAgeSec: 600, swrSec: 60, sieSec: 3600 },
      })),
    }
  }

  async discover(queryName: string): Promise<Observation[]> {
    const nowIso = this.clock.now().toISOString()
    const out: Observation[] = []
    for (const repo of this.repositories) {
      if (queryName === 'issues') {
        const issues = await this.transport.listIssues(repo, 'open')
        for (const item of issues) out.push(itemToObservation(item, nowIso))
      } else {
        const prs = await this.transport.listPullRequests(repo, 'open')
        for (const item of prs) out.push(itemToObservation(item, nowIso))
      }
    }
    return out
  }

  async get(entityKey: string): Promise<Observation> {
    const parts = parseRef(entityKey)
    if (parts.platform !== 'github' || parts.kind !== 'entity') {
      throw new Error(`Invalid GitHub entityKey: ${entityKey}`)
    }
    const m = /^([^#]+)#(pr|issue):(\d+)$/u.exec(parts.nativeId)
    if (!m) {
      throw new Error(`Malformed GitHub entity nativeId: ${parts.nativeId}`)
    }
    const repo = assertSafeRepo(m[1]!)
    const kind = m[2]!
    const num = Number(m[3]!)
    const nowIso = this.clock.now().toISOString()
    const item = kind === 'pr'
      ? await this.transport.getPullRequest(repo, num)
      : await this.transport.getIssue(repo, num)
    return itemToObservation(item, nowIso)
  }

  responsibility(item: Observation): ResponsibilityFact | null {
    const projected = projectGitHubObligation(item, this.selfId)
    if (!projected) return null
    return {
      phase: projected.phase,
      revision: projected.revision,
      policy: projected.policy,
      conclusion: projected.conclusion,
      conclusionEn: projected.conclusionEn,
      category: projected.category,
    }
  }

  projectObligation(entity: Observation, selfId: string, prev?: Obligation | null): ProjectedObligation | null {
    return projectGitHubObligation(entity, selfId || this.selfId, prev)
  }
}

export interface VerifyGitHubWebhookInput {
  secret: string
  rawBody: string | Buffer
  signature256Header?: string | null
  deliveryId?: string | null
  eventType?: string | null
  selfId?: string
  nowMs?: number
  deduplicator?: WebhookDeduplicator
}

export interface VerifiedGitHubWebhookResult {
  ok: boolean
  eventType?: string
  deliveryId?: string
  duplicate?: boolean
  observation?: Observation
  projectedObligation?: ProjectedObligation | null
  reason?:
    | 'missing_secret'
    | 'missing_signature'
    | 'invalid_signature'
    | 'duplicate_replay'
    | 'invalid_payload'
}

export function verifyGitHubWebhook(input: VerifyGitHubWebhookInput): VerifiedGitHubWebhookResult {
  if (!input.secret) {
    return { ok: false, reason: 'missing_secret' }
  }
  const sig = input.signature256Header?.trim()
  if (!sig) {
    return { ok: false, reason: 'missing_signature' }
  }
  const match = /^sha256=([a-f0-9]{64})$/iu.exec(sig)
  if (!match) {
    return { ok: false, reason: 'invalid_signature' }
  }
  const actualBuf = Buffer.from(match[1]!.toLowerCase(), 'hex')
  const expectedHex = createHmac('sha256', input.secret).update(input.rawBody).digest('hex')
  const expectedBuf = Buffer.from(expectedHex, 'hex')
  if (actualBuf.length !== expectedBuf.length || !timingSafeEqual(actualBuf, expectedBuf)) {
    return { ok: false, reason: 'invalid_signature' }
  }

  const nowMs = input.nowMs ?? Date.now()
  const deliveryId = input.deliveryId?.trim() || undefined
  if (input.deduplicator && deliveryId) {
    if (!input.deduplicator.checkAndRecord(`gh:${deliveryId}`, nowMs)) {
      return { ok: false, deliveryId, duplicate: true, reason: 'duplicate_replay' }
    }
  }

  let payload: Record<string, unknown>
  try {
    const str = typeof input.rawBody === 'string' ? input.rawBody : input.rawBody.toString('utf8')
    const parsed = JSON.parse(str) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ok: false, reason: 'invalid_payload' }
    }
    payload = parsed as Record<string, unknown>
  } catch {
    return { ok: false, reason: 'invalid_payload' }
  }

  const eventType = input.eventType?.trim() || 'unknown'
  const repoObj = payload.repository as { full_name?: string } | undefined
  const repo = typeof repoObj?.full_name === 'string' ? repoObj.full_name : undefined
  const prObj = payload.pull_request as Record<string, unknown> | undefined
  const issueObj = payload.issue as Record<string, unknown> | undefined
  const observedAt = new Date(nowMs).toISOString()

  let observation: Observation | undefined
  if (repo && prObj && typeof prObj.number === 'number') {
    observation = itemToObservation(normalizeRawGitHubItem('pull_request', repo, prObj, observedAt), observedAt)
  } else if (repo && issueObj && typeof issueObj.number === 'number') {
    observation = itemToObservation(normalizeRawGitHubItem('issue', repo, issueObj, observedAt), observedAt)
  }

  const projectedObligation = observation && input.selfId
    ? projectGitHubObligation(observation, input.selfId)
    : undefined

  return {
    ok: true,
    eventType,
    ...(deliveryId ? { deliveryId } : {}),
    duplicate: false,
    ...(observation ? { observation, projectedObligation } : {}),
  }
}

type GitHubPackTool<I, O> = McpShapeTool<I, O> &
  Pick<
    CanonicalToolDescriptor<I, O>,
    'source' | 'category' | 'defaultPolicy' | 'sandboxRequirement' | 'replay' | 'groundingExtractor'
  >

export function createGitHubPackTools(transport?: GitHubCapabilityTransport): readonly McpShapeTool[] {
  const activeTransport = transport ?? createDefaultGitHubCliTransport()

  const githubPrStatus: GitHubPackTool<
    { repo: string; number: number },
    { ok: true; pullRequest: GitHubIssueOrPrItem }
  > = {
    name: 'github_pr_status',
    description: 'Read-only GitHub PR status and requested reviewers via gh CLI or injected transport.',
    readOnly: true,
    source: 'pack:github',
    category: 'read',
    defaultPolicy: 'always_allow',
    sandboxRequirement: 'in_process_safe',
    replay: 'safe',
    groundingExtractor: (_args, res): readonly GroundingReceipt[] => [
      {
        kind: 'entity',
        ref: githubEntityKey(res.pullRequest.repo, 'pr', res.pullRequest.number),
        summary: `github_pr:${res.pullRequest.repo}#${res.pullRequest.number}:${res.pullRequest.state}`,
      },
    ],
    inputSchema: z.object({
      repo: z.string().trim().min(1),
      number: z.number().int().positive(),
    }).strict(),
    async execute(input) {
      const pr = await activeTransport.getPullRequest(assertSafeRepo(input.repo), input.number)
      return { ok: true, pullRequest: pr }
    },
  }

  const githubPrView: GitHubPackTool<
    { repo: string; number: number },
    { ok: true; pullRequest: GitHubIssueOrPrItem }
  > = {
    name: 'github_pr_view',
    description: 'Read-only GitHub PR view (status, title, reviewers, branches) via gh CLI or injected transport.',
    readOnly: true,
    source: 'pack:github',
    category: 'read',
    defaultPolicy: 'always_allow',
    sandboxRequirement: 'in_process_safe',
    replay: 'safe',
    groundingExtractor: (_args, res): readonly GroundingReceipt[] => [
      {
        kind: 'entity',
        ref: githubEntityKey(res.pullRequest.repo, 'pr', res.pullRequest.number),
        summary: `github_pr:${res.pullRequest.repo}#${res.pullRequest.number}:${res.pullRequest.state}`,
      },
    ],
    inputSchema: z.object({
      repo: z.string().trim().min(1),
      number: z.number().int().positive(),
    }).strict(),
    async execute(input) {
      const pr = await activeTransport.getPullRequest(assertSafeRepo(input.repo), input.number)
      return { ok: true, pullRequest: pr }
    },
  }

  const githubIssueList: GitHubPackTool<
    { repo: string; state?: 'open' | 'closed' | 'all' },
    { ok: true; count: number; issues: GitHubIssueOrPrItem[] }
  > = {
    name: 'github_issue_list',
    description: 'Read-only GitHub issues list for a repository.',
    readOnly: true,
    source: 'pack:github',
    category: 'read',
    defaultPolicy: 'always_allow',
    sandboxRequirement: 'in_process_safe',
    replay: 'safe',
    groundingExtractor: (args, res): readonly GroundingReceipt[] =>
      res.issues.slice(0, 10).map(issue => ({
        kind: 'entity' as const,
        ref: githubEntityKey(issue.repo, 'issue', issue.number),
        summary: `github_issue:${issue.repo}#${issue.number}:${issue.state}`,
      })).concat(
        res.issues.length === 0
          ? [{ kind: 'entity' as const, ref: `github:${args.repo}:issues`, summary: 'count=0' }]
          : [],
      ),
    inputSchema: z.object({
      repo: z.string().trim().min(1),
      state: z.enum(['open', 'closed', 'all']).optional(),
    }).strict(),
    async execute(input) {
      const issues = await activeTransport.listIssues(assertSafeRepo(input.repo), input.state ?? 'open')
      return { ok: true, count: issues.length, issues }
    },
  }

  return [
    githubPrStatus as McpShapeTool,
    githubPrView as McpShapeTool,
    githubIssueList as McpShapeTool,
  ]
}

export function createGitHubPack(opts?: {
  repositories?: readonly string[]
  selfId?: string
  capabilityTransport?: GitHubCapabilityTransport
  forgeTransport?: GitForgeTransport
}): BuiltinScenarioPack {
  const writers: ChannelWriter[] = enhanceForgeChannelWriters(
    createGitForgeChannelWriters({
      githubTransport: opts?.forgeTransport,
    }).filter(w => w.channelId === 'github_pr'),
  )

  return {
    id: githubScenario.id, manifest: githubScenario,
    displayName: 'GitHub Collaboration Pack',
    version: '4.0.0',
    description: 'Domain-agnostic GitHub PR/Issue capability with projectObligation, HMAC-SHA256 webhook normalizer, and R3-gated gh ChannelWriter.',
    packAuthorizedDomains: GITHUB_PACK_AUTHORIZED_DOMAINS,
    channels: [
      {
        channelId: 'github_pr',
        kind: 'git_forge',
        displayName: 'GitHub PR / Issue',
        requiresRedlineCheck: true,
      },
    ],
    channelWriters: writers,
    categories: [
      { id: 'mr', label: 'Pull Request', description: 'GitHub PR reviews and checks' },
      { id: 'request', label: 'Issue', description: 'GitHub assigned issues and mentions' },
      { id: 'build', label: 'GitHub Actions', description: 'CI workflows and check runs' },
    ],
    recognizers: [],
    capabilities: [
      {
        id: 'github',
        entityTypes: ['github.pull_request', 'github.issue'],
        create: (clock, capOpts) => new GitHubCapability({
          repositories: (capOpts?.repositories as string[]) ?? opts?.repositories ?? [],
          selfId: typeof capOpts?.selfId === 'string' ? capOpts.selfId : opts?.selfId,
          clock,
          transport: opts?.capabilityTransport,
        }),
      },
    ],
    connectors: [
      {
        id: 'github-read',
        displayName: 'GitHub (read-only)',
        kind: 'forge',
        requireExplicitMount: true,
      },
    ],
    tools: createGitHubPackTools(opts?.capabilityTransport),
    agentPresets: [
      {
        specId: 'github-maintainer',
        name: 'GitHub Maintainer Assistant',
        role: 'reviewer',
        runtimeId: 'internal',
        model: '',
        sandboxTier: 'seatbelt_ro',
        maxSensitivity: 'normal',
        workspaceMode: 'inherit',
        workspacePermission: 'read_only',
        memoryScope: 'work',
        autonomy: 'observe',
        effort: 'medium',
        systemPrompt: 'Track GitHub PR review requests and issue assignments, keeping all writes behind R3 approval.',
        tools: ['github_pr_status', 'github_issue_list', 'repo_search', 'file_read'],
      },
    ],
    routines: [
      {
        routineId: 'github.pr_sla',
        kind: 'sla_due',
        title: 'Check open GitHub PR review SLAs',
        scheduleExpr: '*/30 * * * *',
        match: { source: 'github', category: 'mr' },
        agentSpecId: 'github-maintainer',
        enabled: true,
      },
    ],
    policyDefaults: {
      allowedActionProtocols: ['https:'],
    },
    uiLabels: {
      'pack.github.name': 'GitHub',
      'channel.github_pr': 'GitHub PR / Issue',
      'category.mr': 'Pull Requests',
    },
  }
}

export const githubPack: BuiltinScenarioPack = createGitHubPack()
