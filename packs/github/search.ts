import { z } from 'zod'
import type { Gap } from '../../core/sdk/index.ts'
import type { GitHubPage, GitHubRest } from './rest.ts'

const pageSize = 100
const searchLimit = 1000
const second = (ms: number) => Math.floor(ms / 1000) * 1000
const stamp = (ms: number) => new Date(ms).toISOString().replace(/\.000Z$/u, 'Z')
const gap = (from: number, to: number, reason: string): Gap => ({
  from: new Date(from).toISOString(), to: new Date(to + 999).toISOString(), reason,
})
const hit = z.object({
  number: z.number().int().positive(),
  title: z.string(),
  html_url: z.string(),
  repository_url: z.string().regex(/^https:\/\/api\.github\.com\/repos\/[\w.-]+\/[\w.-]+$/u),
  updated_at: z.string().datetime(),
  user: z.object({ login: z.string().nullish() }).nullish(),
  pull_request: z.object({}).nullish(),
})

/** GitHub caps each search, even when the response advertises a higher total.
 * Roll the inclusive upper bound back to the last second reached. The caller
 * deduplicates that boundary. Never skip the older range when a second is full. */
export class GitHubSearch {
  private readonly from: number
  private upper: number
  private page = 1
  private newest?: number
  private received = 0
  private readonly windowIds = new Set<string>()
  private readonly qualifiers: readonly string[]

  constructor(options: { login: string, repositories: readonly string[], from: number, until: number }) {
    this.from = second(Math.max(0, options.from))
    this.upper = second(options.until)
    this.qualifiers = [`involves:${options.login}`, ...options.repositories.map(repo => `repo:${repo}`)]
  }

  private async request(rest: GitHubRest, from: number, until: number, page: number, size: number) {
    const q = [...this.qualifiers, `updated:${stamp(from)}..${stamp(until)}`].join(' ')
    const metadata: GitHubPage[] = []
    const raw = await rest.paginate<unknown>('/search/issues', {
      q, sort: 'updated', order: 'desc', per_page: size, page,
    }, { itemsKey: 'items', maxPages: 1, onPage: page => metadata.push(page) })
    return { hits: z.array(hit).max(size).parse(raw), info: metadata[0] }
  }

  async read(rest: GitHubRest) {
    const { hits, info } = await this.request(rest, this.from, this.upper, this.page, pageSize)
    const gaps: Gap[] = []
    const first = hits.at(0), last = hits.at(-1)
    if (first) this.newest ??= second(Date.parse(first.updated_at))
    this.received += hits.length
    for (const item of hits) this.windowIds.add(`${item.repository_url}#${item.number}`)
    const more = info?.more || (info?.total !== undefined ? this.received < info.total : hits.length === pageSize)
    if (info?.incomplete || (more && !last) || this.windowIds.size !== this.received) {
      gaps.push(gap(this.from, this.upper, 'github_search_incomplete'))
    }
    if (!more || !last) return { hits, gaps, more: false }
    if (this.page * pageSize < searchLimit) {
      this.page++
      return { hits, gaps, more: true }
    }
    const oldest = second(Date.parse(last.updated_at))
    if (oldest < this.from || oldest > this.upper) throw new Error('Invalid GitHub search boundary')
    if (this.newest === oldest || oldest === this.upper) {
      // A full second plus older issues need not be missing any records in that second.
      const exact = oldest === this.from && oldest === this.upper
        ? info : (await this.request(rest, oldest, oldest, 1, 1)).info
      if (exact?.incomplete || exact?.total === undefined || exact.total > this.windowIds.size) {
        gaps.push(gap(oldest, oldest, 'github_search_cap'))
      }
      this.upper = oldest - 1000
    } else {
      this.upper = oldest
    }
    this.page = 1
    this.newest = undefined
    this.received = 0
    this.windowIds.clear()
    return { hits, gaps, more: this.upper >= this.from }
  }
}
