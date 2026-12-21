import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import {
  type Change,
  formatRef,
  type McpShapeTool,
  parseRef,
  type Ref,
  type SourcePerception,
  type UserSessionConnector,
} from '../../core/sdk/index.ts'
import type { GitForgeTransport, PullRequestSummary } from './git-forge-types.ts'

type Pull = {
  id: number
  number: number
  title: string
  state: string
  merged: boolean
  mergeable?: boolean
  html_url: string
  head: { ref: string; sha: string }
  base: { ref: string; sha?: string }
  base_repo_id?: number
  merge_commit_sha?: string | null
  merged_at?: string | null
  updated_at?: string | null
  created_at?: string | null
  user?: { login?: string | null } | null
}

type RawReview = {
  id: number
  state?: string
  body?: string | null
  commit_id?: string | null
  submitted_at?: string | null
}

type RawReviewComment = {
  id: number
  path?: string | null
  position?: number | null
  old_position?: number | null
  line_num?: number | null
  old_line_num?: number | null
  body?: string | null
}

type RawIssueComment = {
  id: number
  body?: string | null
  html_url?: string | null
  created_at?: string | null
}

const issueSchema = z.object({
  number: z.number().int().positive(),
  title: z.string(),
  body: z.string().nullable(),
  state: z.enum(['open', 'closed']),
  html_url: z.string().url(),
  updated_at: z.string(),
  pull_request: z.null().optional(),
})

export interface GiteaPullReviewSnapshot {
  number: number
  title: string
  state: 'open' | 'closed' | 'merged'
  mergeable: boolean | null
  headBranch: string
  headSha: string
  baseBranch: string
  baseSha: string | null
  reviews: Array<{
    id: number
    state: string
    body: string
    commitId: string | null
    inlineComments: Array<{
      id: number
      path: string
      line: number | null
      oldLine: number | null
      body: string
    }>
  }>
  generalComments: Array<{
    id: number
    body: string
  }>
}

export function createGiteaTransport(options: {
  origin: string
  repo: string
  authorization?: string
}): GitForgeTransport & {
  readIssue(number: number): Promise<z.infer<typeof issueSchema>>
  readPullReviews(number: number): Promise<GiteaPullReviewSnapshot>
} {
  const url = new URL(options.origin)
  if (
    url.origin !== options.origin
    || !(/^https:$/.test(url.protocol) || (url.protocol === 'http:' && url.hostname === '127.0.0.1'))
  ) {
    throw new Error('Gitea requires an HTTPS origin or local loopback')
  }
  if (!/^[\w-]+\/[\w.-]+$/.test(options.repo) || options.repo.split('/').some(p => p === '.' || p === '..')) {
    throw new Error('Invalid repository')
  }
  const deterministicGiteaError = (message: string) =>
    Object.assign(new Error(message), { deterministicFailure: true as const })

  const request = async (repo: string, path: string, body?: unknown) => {
    if (repo !== options.repo) throw deterministicGiteaError('Repository outside configured Gitea target')
    const maxAttempts = body !== undefined && path.endsWith('/merge') ? 10 : 1
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      const response = await fetch(url.origin + '/api/v1/repos/' + repo + path, {
        method: body === undefined ? 'GET' : 'POST',
        redirect: 'error',
        signal: AbortSignal.timeout(15000),
        headers: {
          ...(options.authorization ? { Authorization: options.authorization } : {}),
          'Content-Type': 'application/json',
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      })
      if (response.ok) return response
      if (attempt < maxAttempts && response.status === 405) {
        const errText = await response.text().catch(() => '')
        if (/try again later/iu.test(errText)) {
          await new Promise(resolve => setTimeout(resolve, Math.min(800, 150 * attempt)))
          continue
        }
      }
      const isDeterministic4xx =
        response.status >= 400
        && response.status < 500
        && response.status !== 408
        && response.status !== 429
      if (isDeterministic4xx) {
        throw deterministicGiteaError('Gitea returned HTTP ' + response.status)
      }
      throw new Error('Gitea returned HTTP ' + response.status)
    }
    throw new Error('Gitea merge retry exhausted')
  }
  async function getPullRequest(repo: string, number: number): Promise<PullRequestSummary> {
    if (!Number.isSafeInteger(number) || number < 1) throw deterministicGiteaError('Invalid pull request number')
    const p: Pull = await (await request(repo, '/pulls/' + number)).json()
    return {
      id: String(p.id),
      number: p.number,
      repo,
      title: p.title,
      state: p.merged ? 'merged' : p.state === 'open' ? 'open' : 'closed',
      headBranch: p.head.ref,
      baseBranch: p.base.ref,
      headSha: p.head.sha,
      url: p.html_url,
    }
  }
  async function readPullReviews(number: number): Promise<GiteaPullReviewSnapshot> {
    if (!Number.isSafeInteger(number) || number < 1) throw new Error('Invalid pull request number')
    const p: Pull = await (await request(options.repo, '/pulls/' + number)).json()
    const rawReviews = (await (await request(options.repo, '/pulls/' + number + '/reviews')).json()) as RawReview[]
    const reviews: GiteaPullReviewSnapshot['reviews'] = []
    for (const r of Array.isArray(rawReviews) ? rawReviews : []) {
      let rawComments: RawReviewComment[] = []
      try {
        rawComments = (await (
          await request(options.repo, `/pulls/${number}/reviews/${r.id}/comments`)
        ).json()) as RawReviewComment[]
      } catch {
        rawComments = []
      }
      reviews.push({
        id: Number(r.id),
        state: String(r.state ?? 'COMMENT'),
        body: String(r.body ?? ''),
        commitId: r.commit_id ? String(r.commit_id) : null,
        inlineComments: (Array.isArray(rawComments) ? rawComments : []).map(c => ({
          id: Number(c.id),
          path: String(c.path ?? ''),
          line: c.position ?? c.line_num ?? null,
          oldLine: c.old_position ?? c.old_line_num ?? null,
          body: String(c.body ?? ''),
        })),
      })
    }
    const rawIssueComments = (await (
      await request(options.repo, `/issues/${number}/comments`)
    ).json()) as RawIssueComment[]
    return {
      number: p.number,
      title: p.title,
      state: p.merged ? 'merged' : p.state === 'open' ? 'open' : 'closed',
      mergeable: typeof p.mergeable === 'boolean' ? p.mergeable : null,
      headBranch: p.head.ref,
      headSha: p.head.sha,
      baseBranch: p.base.ref,
      baseSha: p.base.sha ?? null,
      reviews,
      generalComments: (Array.isArray(rawIssueComments) ? rawIssueComments : []).map(c => ({
        id: Number(c.id),
        body: String(c.body ?? ''),
      })),
    }
  }
  return {
    getPullRequest,
    readPullReviews,
    async readIssue(number) {
      if (!Number.isSafeInteger(number) || number < 1) throw new Error('Invalid issue number')
      const issue = issueSchema.parse(await (await request(options.repo, '/issues/' + number)).json())
      if (issue.number !== number) throw new Error('Unexpected issue in Gitea response')
      return issue
    },
    async getPullRequestDiff(repo, number) {
      if (!Number.isSafeInteger(number) || number < 1) throw new Error('Invalid pull request number')
      return (await request(repo, '/pulls/' + number + '.diff')).text()
    },
    async getCiLogs() {
      throw new Error('Gitea CI log transport is not configured')
    },
    async executeWrite(intent) {
      const p = intent.payload
      if (intent.kind === 'open_pr') {
        if (
          !p
          || typeof p.expectedHeadSha !== 'string'
          || !p.expectedHeadSha
          || typeof p.headBranch !== 'string'
          || typeof p.baseBranch !== 'string'
        ) {
          throw Object.assign(new Error('Expected a SHA-bound PR draft'), { deterministicFailure: true })
        }
        const branch = await (await request(intent.target, '/branches/' + encodeURIComponent(p.headBranch))).json()
        if (branch.commit?.id !== p.expectedHeadSha) {
          throw Object.assign(new Error('Remote branch changed before opening PR'), { deterministicFailure: true })
        }
        const created: Pull = await (
          await request(intent.target, '/pulls', {
            title: p.title,
            body: p.body,
            head: p.headBranch,
            base: p.baseBranch,
          })
        ).json()
        const observed = await getPullRequest(intent.target, created.number)
        if (
          observed.headSha !== p.expectedHeadSha
          || observed.headBranch !== p.headBranch
          || observed.baseBranch !== p.baseBranch
          || observed.state !== 'open'
          || !observed.url
        ) {
          throw new Error('Created PR could not be verified against the approved snapshot')
        }
        return { receipt: observed.url }
      }
      if (intent.kind === 'pr_comment') {
        const prNum = Number(p?.number)
        if (!p || !Number.isSafeInteger(prNum) || prNum < 1 || typeof p.body !== 'string' || !p.body.trim()) {
          throw Object.assign(new Error('Expected PR number and non-empty comment body'), { deterministicFailure: true })
        }
        if (typeof p.expectedHeadSha === 'string' && p.expectedHeadSha) {
          const observed = await getPullRequest(intent.target, prNum)
          if (observed.headSha !== p.expectedHeadSha) {
            throw Object.assign(
              new Error(`PR head changed before posting comment: expected ${p.expectedHeadSha}, got ${observed.headSha}`),
              { deterministicFailure: true },
            )
          }
        }
        const created = (await (
          await request(intent.target, `/issues/${prNum}/comments`, { body: p.body })
        ).json()) as RawIssueComment
        return { receipt: created.html_url || `${url.origin}/${intent.target}/pulls/${prNum}#issuecomment-${created.id}` }
      }
      if (intent.kind === 'merge_pr') {
        const prNum = Number(p?.number)
        if (!p || !Number.isSafeInteger(prNum) || prNum < 1 || typeof p.expectedHeadSha !== 'string' || !p.expectedHeadSha) {
          throw Object.assign(new Error('Expected SHA-bound PR merge draft'), { deterministicFailure: true })
        }
        const observedBefore = await getPullRequest(intent.target, prNum)
        if (observedBefore.headSha !== p.expectedHeadSha) {
          throw Object.assign(
            new Error(`PR head changed before merge: expected ${p.expectedHeadSha}, got ${observedBefore.headSha}`),
            { deterministicFailure: true },
          )
        }
        const method = p.method === 'squash' || p.method === 'rebase' ? p.method : 'merge'
        await request(intent.target, `/pulls/${prNum}/merge`, {
          Do: method,
          head_commit_id: p.expectedHeadSha,
        })
        const observedAfter = await getPullRequest(intent.target, prNum)
        if (observedAfter.state !== 'merged') {
          throw new Error('PR merge could not be verified on Gitea')
        }
        return { receipt: observedAfter.url || `${url.origin}/${intent.target}/pulls/${prNum}` }
      }
      throw Object.assign(new Error(`Unsupported Gitea write intent kind '${intent.kind}'`), { deterministicFailure: true })
    },
  }
}

export function giteaIssueTool(transport: ReturnType<typeof createGiteaTransport>): McpShapeTool {
  const inputSchema = z.object({ number: z.number().int().positive().safe() }).strict()
  return {
    name: 'forge_read_issue',
    description: 'Read an issue and its acceptance criteria from the configured repository.',
    inputSchema,
    readOnly: true,
    execute: input => transport.readIssue(inputSchema.parse(input).number),
  }
}

export function giteaPrReviewsTool(transport: ReturnType<typeof createGiteaTransport>): McpShapeTool {
  const inputSchema = z.object({ number: z.number().int().positive().safe() }).strict()
  return {
    name: 'forge_read_pr_reviews',
    description: 'Read pull request review verdicts, inline file/line review comments, and current head/base SHAs.',
    inputSchema,
    readOnly: true,
    execute: input => transport.readPullReviews(inputSchema.parse(input).number),
  }
}

export interface GiteaPullsConnectorOptions {
  origin: string
  repo: string
  authorization?: string
  pollIntervalMs?: number
  fetchImpl?: typeof fetch
}

interface GiteaPullEventPayload {
  forge: 'gitea'
  kind: 'pull_request'
  ref: string
  repo: string
  number: number
  title: string
  state: 'open' | 'closed' | 'merged'
  merged: boolean
  url: string
  headBranch: string
  headSha: string
  baseBranch: string
  mergeCommitSha: string | null
  author: string
  updatedAt: string
}

const pullLimit = 50
const revision = z.object({ ref: z.string().nullish(), sha: z.string().nullish() })
const pullPage = z.array(z.object({
  number: z.number().int().positive(), title: z.string().nullish(), state: z.string(), merged: z.boolean().optional(),
  merged_at: z.string().nullish(), updated_at: z.string().nullish(), created_at: z.string().nullish(),
  user: z.object({ login: z.string().nullish() }).nullish(), merge_commit_sha: z.string().nullish(),
  head: revision.nullish(), base: revision.nullish(), html_url: z.string().nullish(),
})).max(pullLimit)

interface PullScan {
  from: string
  until: string
  page: number
  token: string
  seen: Set<number>
}

/** Never send the authorization header to a URL supplied by the server. */
function pullContinuation(headers: Headers, endpoint: string, scan: PullScan, count: number) {
  const link = headers.get('link')
  const next = link?.split(',').find(value => /\brel\s*=\s*"?next\b/iu.test(value))
  const total = headers.get('x-total-count')
  if (total !== null && !/^\d+$/u.test(total)) return 'incomplete'
  if (next) {
    const target = /<([^>]+)>/u.exec(next)?.[1]
    if (!target || !URL.canParse(target, endpoint)) return 'incomplete'
    const url = new URL(target, endpoint)
    if (url.origin + url.pathname !== endpoint || url.username || url.password ||
        url.searchParams.get('page') !== String(scan.page + 1)) return 'incomplete'
    return count ? 'more' : 'incomplete'
  }
  if (total !== null) {
    if (scan.seen.size >= Number(total)) return 'done'
    return count ? 'more' : 'incomplete'
  }
  // Servers may clamp the page size without reporting a total. Only an empty page establishes the end.
  return link || !count ? 'done' : 'more'
}

export function createGiteaPullsConnector(options: GiteaPullsConnectorOptions): UserSessionConnector {
  const url = new URL(options.origin)
  if (
    url.origin !== options.origin
    || !(/^https:$/.test(url.protocol) || (url.protocol === 'http:' && url.hostname === '127.0.0.1'))
  ) {
    throw new Error('Gitea requires an HTTPS origin or local loopback')
  }
  if (!/^[\w-]+\/[\w.-]+$/.test(options.repo) || options.repo.split('/').some(p => p === '.' || p === '..')) {
    throw new Error('Invalid repository')
  }
  const fetchFn = options.fetchImpl ?? fetch
  const endpoint = `${url.origin}/api/v1/repos/${options.repo}/pulls`
  let continuation: PullScan | undefined
  const pollIntervalMs = Math.max(250, Math.floor(options.pollIntervalMs ?? 2_000))
  const streamRef = formatRef({
    platform: 'gitea',
    tenant: 'forge',
    kind: 'conversation',
    nativeId: options.repo,
  })
  const sessionOwnerRef = formatRef({
    platform: 'gitea',
    tenant: 'forge',
    kind: 'participant',
    nativeId: 'gitea-forge',
  })

  return {
    deliveryMode: 'poll',
    pollIntervalMs,
    async me() {
      return { owner: sessionOwnerRef, grantVersion: 'gitea-v1' }
    },
    async resolve(alias: Ref) {
      return alias === streamRef ? streamRef : null
    },
    async streams() {
      return { items: [streamRef], gaps: [] }
    },
    async conversation(ref: Ref) {
      return ref === streamRef
        ? { ref: streamRef, kind: 'group', title: `Gitea ${options.repo}` }
        : null
    },
    async participant(ref: Ref) {
      try {
        const parts = parseRef(ref)
        return {
          ref,
          displayName: parts.nativeId,
          kind: parts.nativeId === 'gitea-forge' ? 'bot' : 'human',
        }
      } catch {
        return null
      }
    },
    async probe() {
      return { live: 'poll', history: 'range', actions: {} }
    },
    async status() {
      return { link: 'online' }
    },
    async *watch() {
      // Poll-mode connector uses backfill() via SourceRunner.pollSync().
    },
    async backfill(stream: Ref, from: string, until: string, token?: string) {
      const scan: PullScan | undefined = token === undefined
        ? { from, until, page: 1, token: '', seen: new Set() } : continuation
      if (stream !== streamRef || !scan || scan.from !== from || scan.until !== until || (token !== undefined && token !== scan.token)) {
        throw new Error('Invalid Gitea history continuation')
      }
      continuation = undefined
      const gap = { from, to: until, reason: 'Gitea pull request history incomplete' }
      const authHeader = options.authorization ?? process.env.SUPAMEC_GITEA_AUTHORIZATION
      const response = await fetchFn(`${endpoint}?state=all&limit=${pullLimit}&page=${scan.page}`, {
        method: 'GET',
        redirect: 'error',
        signal: AbortSignal.timeout(15000),
        headers: {
          ...(authHeader ? { Authorization: authHeader } : {}),
          Accept: 'application/json',
        },
      })
      if (response.status === 404) {
        return { items: [], gaps: [gap] }
      }
      if (!response.ok) {
        throw new Error('Gitea pulls feed returned HTTP ' + response.status)
      }
      const pulls = pullPage.safeParse(await response.json())
      if (!pulls.success) return { items: [], gaps: [gap] }
      const fromMs = Date.parse(from)
      const untilMs = Date.parse(until)
      const items: Change[] = []

      const before = scan.seen.size
      for (const p of pulls.data) {
        if (scan.seen.has(p.number)) continue
        scan.seen.add(p.number)
        const state: 'open' | 'closed' | 'merged' = p.merged
          ? 'merged'
          : p.state === 'open'
            ? 'open'
            : 'closed'
        const rawTs = (p.merged ? p.merged_at : null) ?? p.updated_at ?? p.created_at ?? until
        const parsedMs = Date.parse(rawTs)
        const eventMs = Number.isFinite(parsedMs) ? parsedMs : untilMs
        if (Number.isFinite(fromMs) && eventMs < fromMs) continue
        if (Number.isFinite(untilMs) && eventMs > untilMs + 2_000) continue
        const clampedIso = new Date(
          Number.isFinite(untilMs) ? Math.min(eventMs, untilMs) : eventMs,
        ).toISOString()
        const authorLogin = p.user?.login?.trim() || 'maintainer'
        const authorRef = formatRef({
          platform: 'gitea',
          tenant: 'forge',
          kind: 'participant',
          nativeId: authorLogin,
        })
        const revNativeId = `${options.repo}#pr:${p.number}:${state}:${p.merge_commit_sha || p.head?.sha || clampedIso}`
        const payload: GiteaPullEventPayload = {
          forge: 'gitea',
          kind: 'pull_request',
          ref: `${options.repo}#${p.number}`,
          repo: options.repo,
          number: p.number,
          title: String(p.title ?? ''),
          state,
          merged: Boolean(p.merged),
          url: String(p.html_url ?? `${url.origin}/${options.repo}/pulls/${p.number}`),
          headBranch: String(p.head?.ref ?? ''),
          headSha: String(p.head?.sha ?? ''),
          baseBranch: String(p.base?.ref ?? ''),
          mergeCommitSha: p.merge_commit_sha ? String(p.merge_commit_sha) : null,
          author: authorLogin,
          updatedAt: clampedIso,
        }
        items.push({
          id: formatRef({
            platform: 'gitea',
            tenant: 'forge',
            kind: 'message',
            nativeId: revNativeId,
          }),
          kind: 'source.observed',
          stream: streamRef,
          author: authorRef,
          occurredAt: clampedIso,
          isSelf: false,
          authorKind: 'human',
          content: {
            blocks: [
              {
                type: 'system',
                text: JSON.stringify(payload),
              },
            ],
          },
        })
      }

      items.sort((a, b) => Date.parse(a.occurredAt) - Date.parse(b.occurredAt))
      const count = scan.seen.size - before
      const result = pullContinuation(response.headers, endpoint, scan, count)
      const gaps = result === 'incomplete' || count !== pulls.data.length ? [gap] : []
      if (result !== 'more') return { items, gaps }
      continuation = { ...scan, page: scan.page + 1, token: randomUUID() }
      return { items, gaps, next: continuation.token }
    },
    projectPerception(change: Readonly<Change>): SourcePerception | null {
      const firstBlock = change.content?.blocks?.[0]
      if (!firstBlock || firstBlock.type !== 'system' || typeof firstBlock.text !== 'string') {
        return null
      }
      try {
        const parsed = JSON.parse(firstBlock.text) as Partial<GiteaPullEventPayload>
        const repo = typeof parsed.repo === 'string' && parsed.repo.trim() ? parsed.repo.trim() : options.repo
        const num = typeof parsed.number === 'number' && Number.isSafeInteger(parsed.number) ? parsed.number : 0
        if (num < 1) return null
        const state: 'open' | 'closed' | 'merged' =
          parsed.state === 'merged' || parsed.merged === true
            ? 'merged'
            : parsed.state === 'closed'
              ? 'closed'
              : 'open'
        const htmlUrl = typeof parsed.url === 'string' && parsed.url.trim()
          ? parsed.url.trim()
          : `${url.origin}/${repo}/pulls/${num}`
        const prRef = `${repo}#${num}`
        const titleText = typeof parsed.title === 'string' && parsed.title.trim()
          ? `${prRef}: ${parsed.title.trim()}`
          : prRef
        return {
          kind: 'artifact',
          artifactKind: 'pr',
          artifactKey: htmlUrl,
          title: titleText,
          summary: `${prRef} (${state}) ${htmlUrl}`,
          state,
          audienceScope: `repo:${repo}`,
          authorId: change.author,
          explicitRefs: [
            htmlUrl,
            prRef,
            `${repo}/pulls/${num}`,
            ...(typeof parsed.mergeCommitSha === 'string' && parsed.mergeCommitSha ? [parsed.mergeCommitSha] : []),
          ],
          attributes: {
            forge: 'gitea',
            entityType: 'pull_request',
            repo,
            number: num,
            url: htmlUrl,
            ...(typeof parsed.headSha === 'string' && parsed.headSha ? { headSha: parsed.headSha } : {}),
            ...(typeof parsed.mergeCommitSha === 'string' && parsed.mergeCommitSha
              ? { mergeCommitSha: parsed.mergeCommitSha }
              : {}),
          },
        }
      } catch {
        return null
      }
    },
    async write() {
      return { state: 'unsupported' }
    },
    async reconcile() {
      return { state: 'unsupported' }
    },
    async revoke() {},
  }
}
