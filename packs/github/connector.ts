import { createHash, randomUUID } from 'node:crypto'
import {
  type Change,
  type Clock,
  type Conversation,
  formatRef,
  type Link,
  type Page,
  parseRef,
  type Participant,
  type Probe,
  type Ref,
  type SourcePerception,
  type UserSessionConnector,
  type WriteResult,
} from '../../core/sdk/index.ts'
import { buildGitHubSourceDeclaration, unifiedGitHubEntityKey } from './declarative.ts'
import { GitHubAuthError, GitHubRateLimited, type GitHubRest } from './rest.ts'
import { GitHubSearch } from './search.ts'

/**
 * Read-only GitHub source. Every issue or pull request the owner is involved in is one conversation
 * whose opening post is the native thread root: comments, reviews and inline review comments point at
 * it (`thread`), inline replies keep `replyTo`. State changes, commits and cross-references are
 * `source.observed` rows projected as artifacts whose explicit refs include that root, so the clue
 * engine joins them by anchor without a model.
 */
export const GITHUB_INITIAL_HISTORY_MS = 90 * 86_400_000
const TENANT = 'github.com'
const ME_TTL_MS = 60_000
const SEARCH_OVERLAP_MS = 5 * 60_000

type User = { login?: string | null, type?: string | null, id?: number }
type SearchItem = {
  number: number, title: string, state: 'open' | 'closed', html_url: string, repository_url: string,
  updated_at: string, created_at: string, body?: string | null, user?: User | null,
  pull_request?: { merged_at?: string | null } | null, assignees?: User[] | null,
}
type TimelineEvent = {
  event: string, id?: number, actor?: User | null, user?: User | null, created_at?: string, updated_at?: string, submitted_at?: string,
  body?: string | null, state?: string, html_url?: string, commit_id?: string | null, sha?: string, message?: string,
  committer?: { date?: string } | null, author?: { date?: string } | null,
  source?: { issue?: { number: number, html_url: string, title?: string, repository?: { full_name?: string } } } | null,
  requested_reviewer?: User | null, assignee?: User | null,
}
type ReviewComment = {
  id: number, in_reply_to_id?: number | null, user?: User | null, body?: string | null, path?: string | null,
  line?: number | null, original_line?: number | null, created_at: string, updated_at: string, html_url: string,
}
type Pull = { head: { ref: string, sha: string }, base: { ref: string }, merged_at: string | null, merge_commit_sha: string | null }

interface Item { repo: string, number: number, isPr: boolean, title: string, url: string, updatedAt: number, author: string }
export interface GitHubStatePayload {
  forge: 'github', repo: string, number: number, isPr: boolean, title: string, url: string,
  state: 'open' | 'updated' | 'merged' | 'closed', event: string, refs: string[],
  headSha?: string, headBranch?: string, mergeCommitSha?: string,
}

export interface GitHubReadConnectorOptions {
  login?: string
  rest: GitHubRest
  clock: Clock
  /** Optional `owner/repo` allowlist. Empty means everything the owner is involved in. */
  repositories?: readonly string[]
  /** Per-source local-only privacy switch (F7): defaults to false instead of blanket L4 lock. */
  localOnly?: boolean
}

const ref = (kind: 'conversation' | 'message' | 'participant', nativeId: string) =>
  formatRef({ platform: 'github', tenant: TENANT, kind, nativeId })
export const githubStreamRef = (repo: string, n: number) => ref('conversation', `${repo}#${n}`)
const personRef = (login: string) => ref('participant', login.toLowerCase())
const messageRef = (item: Pick<Item, 'repo' | 'number'>, suffix: string) => ref('message', `${item.repo}#${item.number}/${suffix}`)
const isBot = (u?: User | null) => !!u && (u.type === 'Bot' || !!u.login?.endsWith('[bot]'))
const text = (value: string) => ({ blocks: [{ type: 'text' as const, spans: [{ type: 'text' as const, text: value }] }] })
interface SearchScan {
  search: GitHubSearch
  grant: string
  next: string
  until: number
  archive: boolean
  seen: Set<Ref>
}

export class GitHubReadConnector implements UserSessionConnector {
  readonly readsConversation = true as const
  readonly archiveAccess = 'private' as const
  readonly canonicalSourceId = 'github.user' as const
  readonly declaration: ReturnType<typeof buildGitHubSourceDeclaration>
  readonly localOnly: boolean
  readonly deliveryMode = 'poll' as const
  readonly pollIntervalMs = 60_000
  readonly initialHistoryMs = GITHUB_INITIAL_HISTORY_MS
  private readonly rest: GitHubRest
  private readonly clock: Clock
  private readonly login?: string
  private readonly repositories: readonly string[]
  private member?: { login: string, owner: Ref, grantVersion: string, at: number }
  private items = new Map<Ref, Item>()
  private since?: number
  private liveBaselineMs?: number
  private historyLookbackOverrideMs?: number
  private archived = false
  private pending?: { since: number, archive: boolean }
  private scan?: SearchScan
  private revoked = false

  constructor(opts: GitHubReadConnectorOptions) {
    this.login = opts.login
    this.rest = opts.rest
    this.clock = opts.clock
    this.localOnly = Boolean(opts.localOnly)
    this.declaration = buildGitHubSourceDeclaration({ localOnly: this.localOnly })
    this.repositories = [...new Set(opts.repositories ?? [])].sort()
    for (const repo of this.repositories) {
      if (!this.permits(repo)) throw new Error('Invalid GitHub repository')
    }
  }

  /** B6 (#1/#8): Bound live-only stream discovery to baseline instead of scanning 90d/1970 without consent. */
  setLiveBaseline(atMs: number) {
    this.liveBaselineMs = this.liveBaselineMs === undefined ? atMs : Math.min(this.liveBaselineMs, atMs)
  }

  /** B6 (#1/#8): Bound approved historical discovery to owner-approved lookback window (clearing any prior decline baseline). */
  setHistoryLookbackMs(ms: number | undefined) {
    this.historyLookbackOverrideMs = ms
    if (ms !== undefined) this.liveBaselineMs = undefined
  }

  private permits(repo: string) {
    return /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/u.test(repo) && !repo.split('/').some(part => part === '.' || part === '..') &&
      (!this.repositories.length || this.repositories.some(item => item.toLowerCase() === repo.toLowerCase()))
  }

  async me() {
    if (this.revoked) throw new Error('Source access revoked')
    const now = this.clock.now().getTime()
    if (this.member && now - this.member.at < ME_TTL_MS) return { owner: this.member.owner, grantVersion: this.member.grantVersion }
    const user = await this.rest.get<User>('/user')
    if (this.login && user.login?.toLowerCase() !== this.login) throw new GitHubAuthError('GitHub login changed')
    if (!user.login) throw new GitHubAuthError('GitHub token has no user')
    const grantVersion = createHash('sha256').update(JSON.stringify([TENANT, user.id ?? user.login, this.repositories])).digest('hex').slice(0, 32)
    if (this.member && this.member.grantVersion !== grantVersion) {
      this.items.clear()
      this.since = undefined
      this.pending = this.scan = undefined
      this.archived = false
    }
    this.member = { login: user.login, owner: personRef(user.login), grantVersion, at: now }
    return { owner: this.member.owner, grantVersion }
  }

  async status(): Promise<{ link: Link }> {
    if (this.revoked) return { link: 'revoked' }
    try { await this.me(); return { link: 'online' } } catch (error) {
      return { link: error instanceof GitHubRateLimited ? 'degraded' : 'offline' }
    }
  }

  async probe(): Promise<Probe> { return { live: 'poll', history: 'range', actions: {} } }

  async resolve(alias: Ref): Promise<Ref | null> {
    try {
      const parts = parseRef(alias)
      return parts.platform === 'github' && parts.tenant === TENANT && parts.kind === 'conversation' ? alias : null
    } catch { return null }
  }

  /** A poll is committed only after the caller consumes every search page and backfills the resulting streams. */
  async streams(page?: string, allHistory = false): Promise<Page<Ref>> {
    const { grantVersion } = await this.me()
    if (page === undefined) {
      const until = this.clock.now().getTime()
      let from: number
      if (allHistory && !this.archived) {
        from = this.historyLookbackOverrideMs !== undefined ? Math.max(0, until - this.historyLookbackOverrideMs) : 0
      } else if (this.since !== undefined) {
        from = this.liveBaselineMs !== undefined ? Math.max(this.liveBaselineMs, this.since) : this.since
      } else if (this.liveBaselineMs !== undefined) {
        from = this.liveBaselineMs
      } else {
        from = until - this.initialHistoryMs
      }
      if (!this.member) throw new GitHubAuthError('GitHub account unavailable')
      this.pending = undefined
      if (from >= until) {
        // Initial live-only baseline established at `until` — skip historical GitHub search API call (#1)!
        this.pending = { since: until, archive: false }
        return { items: [], gaps: [] }
      }
      this.scan = {
        search: new GitHubSearch({ login: this.member.login, repositories: this.repositories, from, until }),
        grant: grantVersion, next: '', until, archive: allHistory, seen: new Set(),
      }
    }
    const scan = this.scan
    if (!scan || scan.grant !== grantVersion || (page !== undefined && (!page || page !== scan.next))) {
      throw new Error('Invalid GitHub directory continuation')
    }
    scan.next = ''
    const { hits, gaps, more } = await scan.search.read(this.rest)
    if ((await this.me()).grantVersion !== scan.grant || this.scan !== scan) throw new GitHubAuthError('GitHub account changed')
    const refs: Ref[] = []
    for (const hit of hits) {
      const repo = hit.repository_url.replace(/^https:\/\/api\.github\.com\/repos\//u, '')
      if (!this.permits(repo)) continue
      const stream = githubStreamRef(repo, hit.number)
      if (scan.seen.has(stream)) continue
      scan.seen.add(stream)
      this.items.set(stream, {
        repo, number: hit.number, isPr: !!hit.pull_request, title: hit.title, url: hit.html_url,
        updatedAt: Date.parse(hit.updated_at), author: hit.user?.login ?? 'ghost',
      })
      refs.push(stream)
    }
    if (more) {
      scan.next = randomUUID()
      return { items: refs, gaps, next: scan.next }
    }
    this.scan = undefined
    this.pending = { since: scan.until - SEARCH_OVERLAP_MS, archive: scan.archive }
    return { items: refs, gaps }
  }

  commitPoll() {
    if (!this.pending) return
    this.since = this.pending.since
    this.archived ||= this.pending.archive
    this.pending = undefined
  }

  async conversation(stream: Ref): Promise<Conversation | null> {
    const item = this.items.get(stream)
    return item ? { ref: stream, kind: 'group', title: `${item.repo}#${item.number} ${item.title}` } : null
  }

  async participant(person: Ref): Promise<Participant | null> {
    const parts = parseRef(person)
    if (parts.platform !== 'github' || parts.kind !== 'participant') return null
    return { ref: person, displayName: parts.nativeId, kind: parts.nativeId.endsWith('[bot]') ? 'bot' : 'human' }
  }

  async *watch(): AsyncIterable<Change> {
    // Poll mode: the source runner drives streams() + backfill().
  }

  async backfill(stream: Ref, from: string, to: string): Promise<Page<Change>> {
    await this.me()
    const item = this.items.get(stream) ?? await this.lookup(stream)
    const fromMs = Date.parse(from), toMs = Date.parse(to)
    if (!item || item.updatedAt < fromMs) return { items: [], gaps: [] }
    const base = `/repos/${item.repo}/issues/${item.number}`
    const [issue, timeline] = await Promise.all([
      this.rest.get<SearchItem>(base),
      this.rest.paginate<TimelineEvent>(`${base}/timeline`),
    ])
    const pull = item.isPr ? await this.rest.get<Pull>(`/repos/${item.repo}/pulls/${item.number}`) : undefined
    const reviewComments = item.isPr ? await this.rest.paginate<ReviewComment>(`/repos/${item.repo}/pulls/${item.number}/comments`) : []
    const rows = [
      ...this.opening(item, issue, pull),
      ...timeline.flatMap(event => this.fromTimeline(item, issue, pull, event)),
      ...reviewComments.flatMap(comment => this.fromReviewComment(item, comment)),
    ].filter(row => { const t = Date.parse(row.occurredAt); return t >= fromMs && t <= toMs })
    rows.sort((a, b) => Date.parse(a.occurredAt) - Date.parse(b.occurredAt) || (a.id < b.id ? -1 : 1))
    return { items: rows, gaps: [] }
  }

  projectPerception(change: Readonly<Change>): SourcePerception | null {
    const block = change.content?.blocks[0]
    if (change.kind !== 'source.observed' || block?.type !== 'system') return null
    let payload: GitHubStatePayload
    try { payload = JSON.parse(block.text) as GitHubStatePayload } catch { return null }
    if (payload.forge !== 'github' || !Number.isSafeInteger(payload.number)) return null
    const key = `${payload.repo}#${payload.number}`
    return {
      kind: 'artifact',
      artifactKind: payload.isPr ? 'pr' : 'ticket',
      artifactKey: payload.url,
      title: `${key}: ${payload.title}`,
      summary: `${key} ${payload.event} (${payload.state})`,
      state: payload.state,
      audienceScope: `repo:${payload.repo}`,
      authorId: change.author,
      explicitRefs: [...new Set([payload.url, key, messageRef(payload, 'opened'), ...payload.refs])],
      projectHint: payload.repo,
      sensitivity: this.localOnly ? 'l4' : 'normal',
      attributes: {
        forge: 'github', repo: payload.repo, number: payload.number, event: payload.event, localOnly: this.localOnly,
        entityKey: unifiedGitHubEntityKey(payload.repo, payload.isPr ? 'pr' : 'issue', payload.number),
        ...this.ownerAction(payload.event, change.isSelf),
        ...(payload.headSha ? { headSha: payload.headSha } : {}),
        ...(payload.headBranch ? { headBranch: payload.headBranch } : {}),
        ...(payload.mergeCommitSha ? { mergeCommitSha: payload.mergeCommitSha } : {}),
        ...(!payload.isPr && payload.event === 'closed' && payload.refs.length === 1 &&
          payload.refs[0] ? { closingCommitSha: payload.refs[0] } : {}),
      },
    }
  }

  /** The timeline names who was asked, so only requests aimed at this account become the owner's to-do. */
  private ownerAction(event: string, isSelf: boolean | undefined): { ownerAction?: 'review_requested' | 'assigned' | 'reviewed' | 'released' } {
    if (isSelf && event.startsWith('review_') && !event.includes(':')) return { ownerAction: 'reviewed' }
    const [kind, subject] = event.split(':')
    if (!subject || subject !== this.member?.login.toLowerCase()) return {}
    if (kind === 'review_requested' || kind === 'assigned') return { ownerAction: kind }
    return kind === 'review_request_removed' || kind === 'unassigned' ? { ownerAction: 'released' } : {}
  }

  async write(): Promise<WriteResult> { return { state: 'unsupported' } }
  async reconcile(): Promise<WriteResult> { return { state: 'unsupported' } }
  async revoke() {
    this.revoked = true
    this.items.clear()
    this.member = undefined
    this.pending = this.scan = undefined
  }

  private async lookup(stream: Ref): Promise<Item | null> {
    const match = /^([^/]+\/[^#]+)#(\d+)$/u.exec(parseRef(stream).nativeId)
    if (!match || !match[1] || !this.permits(match[1])) return null
    const hit = await this.rest.get<SearchItem>(`/repos/${match[1]}/issues/${match[2]}`)
    const item: Item = { repo: match[1]!, number: hit.number, isPr: !!hit.pull_request, title: hit.title, url: hit.html_url,
      updatedAt: Date.parse(hit.updated_at), author: hit.user?.login ?? 'ghost' }
    this.items.set(stream, item)
    return item
  }

  private row(item: Item, suffix: string, author: User | null | undefined, at: string | undefined,
    body: Omit<Change, 'id' | 'stream' | 'author' | 'occurredAt' | 'isSelf' | 'authorKind'>): Change[] {
    if (!at || !Number.isFinite(Date.parse(at))) return []
    const login = author?.login ?? 'ghost'
    return [{
      id: messageRef(item, suffix), stream: githubStreamRef(item.repo, item.number), author: personRef(login),
      occurredAt: new Date(Date.parse(at)).toISOString(), isSelf: login.toLowerCase() === this.member?.login.toLowerCase(),
      authorKind: isBot(author) ? 'bot' : 'human', conversationKind: 'group', ...body,
    }]
  }

  private state(item: Item, suffix: string, actor: User | null | undefined, at: string | undefined, event: string,
    state: GitHubStatePayload['state'], refs: string[], pull?: Pull): Change[] {
    const payload: GitHubStatePayload = {
      forge: 'github', repo: item.repo, number: item.number, isPr: item.isPr, title: item.title, url: item.url, state, event, refs,
      ...(pull ? { headSha: pull.head.sha, headBranch: pull.head.ref, ...(pull.merge_commit_sha ? { mergeCommitSha: pull.merge_commit_sha } : {}) } : {}),
    }
    return this.row(item, suffix, actor, at, { kind: 'source.observed', content: { blocks: [{ type: 'system', text: JSON.stringify(payload) }] } })
  }

  private opening(item: Item, issue: SearchItem, pull?: Pull): Change[] {
    const body = issue.body?.trim()
    return [
      ...this.row(item, 'opened', issue.user, issue.created_at, {
        kind: 'message.created', content: text(body ? `${issue.title}\n\n${body}` : issue.title),
      }),
      ...this.state(item, 'opened/state', issue.user, issue.created_at, 'opened', 'open', [], pull),
    ]
  }

  private fromTimeline(item: Item, issue: SearchItem, pull: Pull | undefined, e: TimelineEvent): Change[] {
    const actor = e.actor ?? e.user
    switch (e.event) {
      case 'commented': {
        if (!e.id || !e.body?.trim()) return []
        return this.withEdit(item, `comment/${e.id}`, actor, e.created_at, e.updated_at, text(e.body), { thread: messageRef(item, 'opened') })
      }
      case 'reviewed': {
        const verdict = (e.state ?? 'commented').toLowerCase()
        if (!e.id || (verdict === 'commented' && !e.body?.trim())) return []
        const label = verdict === 'approved' ? 'Approved' : verdict === 'changes_requested' ? 'Changes requested' : 'Reviewed'
        return [
          ...this.row(item, `review/${e.id}`, actor, e.submitted_at, {
            kind: 'message.created', content: text(e.body?.trim() ? `${label}: ${e.body.trim()}` : label), thread: messageRef(item, 'opened'),
          }),
          ...this.state(item, `review/${e.id}/state`, actor, e.submitted_at, `review_${verdict}`, 'updated', [], pull),
        ]
      }
      case 'committed': {
        if (!e.sha) return []
        const at = e.committer?.date ?? e.author?.date
        return this.state(item, `commit/${e.sha}`, { login: item.author }, at, 'committed', 'updated', [e.sha], pull)
      }
      case 'referenced': {
        if (!e.id || !e.commit_id) return []
        return this.state(item, `event/${e.id}`, actor, e.created_at, 'referenced_by_commit', 'updated', [e.commit_id], pull)
      }
      case 'cross-referenced': {
        const source = e.source?.issue
        const repo = source?.repository?.full_name
        if (!source || !repo) return []
        return this.state(item, `xref/${repo}#${source.number}`, actor, e.created_at, 'cross_referenced', 'updated',
          [source.html_url, `${repo}#${source.number}`], pull)
      }
      case 'merged': case 'closed': case 'reopened': {
        if (!e.id) return []
        const state = e.event === 'merged' ? 'merged' : e.event === 'reopened' ? 'open'
          : issue.pull_request?.merged_at ? 'merged' : 'closed'
        return this.state(item, `event/${e.id}`, actor, e.created_at, e.event, state, e.commit_id ? [e.commit_id] : [], pull)
      }
      case 'review_requested': case 'review_request_removed': case 'assigned': case 'unassigned': case 'ready_for_review': case 'convert_to_draft': case 'head_ref_force_pushed': {
        if (!e.id) return []
        const subject = e.requested_reviewer?.login ?? e.assignee?.login
        return this.state(item, `event/${e.id}`, actor, e.created_at, subject ? `${e.event}:${subject.toLowerCase()}` : e.event, 'updated', [], pull)
      }
      default:
        return []
    }
  }

  private fromReviewComment(item: Item, c: ReviewComment): Change[] {
    if (!c.body?.trim()) return []
    const line = c.line ?? c.original_line
    const where = c.path ? `${c.path}${line ? `:${line}` : ''}\n` : ''
    return this.withEdit(item, `review-comment/${c.id}`, c.user, c.created_at, c.updated_at, text(`${where}${c.body}`), {
      thread: messageRef(item, 'opened'),
      ...(c.in_reply_to_id ? { replyTo: messageRef(item, `review-comment/${c.in_reply_to_id}`) } : {}),
    })
  }

  /** The current body is all GitHub keeps; a later edit is recorded as a revision of the original id. */
  private withEdit(item: Item, suffix: string, author: User | null | undefined, created: string | undefined,
    updated: string | undefined, content: Change['content'], threading: Pick<Change, 'thread' | 'replyTo'>): Change[] {
    const rows = this.row(item, suffix, author, created, { kind: 'message.created', content, ...threading })
    const editedAt = updated ? Date.parse(updated) : NaN
    if (!created || !rows.length || !Number.isFinite(editedAt) || editedAt <= Date.parse(created)) return rows
    return [...rows, ...this.row(item, `${suffix}@${editedAt}`, author, updated, {
      kind: 'message.edited', target: messageRef(item, suffix), rev: updated, content,
    })]
  }
}
