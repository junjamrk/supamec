import { execFileSync } from 'node:child_process'
import type { SecretVault } from '../../core/sdk/index.ts'

export const GITHUB_API_ORIGIN = 'https://api.github.com'
const API_VERSION = '2022-11-28'

export class GitHubAuthError extends Error {}
export class GitHubRateLimited extends Error {
  readonly resetAt: number
  constructor(resetAt: number) {
    super(`GitHub rate limit until ${new Date(resetAt).toISOString()}`)
    this.resetAt = resetAt
  }
}

export interface GitHubRest {
  get<T>(path: string, query?: Readonly<Record<string, string | number>>): Promise<T>
  /** Follows `Link: rel="next"`. `itemsKey` unwraps search-style envelopes. */
  paginate<T>(path: string, query?: Readonly<Record<string, string | number>>, opts?: { itemsKey?: string, maxPages?: number }): Promise<T[]>
}

/** Vault `github/token`, then GH_TOKEN / GITHUB_TOKEN, then the gh CLI login if gh is installed. */
export function resolveGitHubToken(vault?: Pick<SecretVault, 'getSecret'>, env: NodeJS.ProcessEnv = process.env): string | null {
  const fromVault = vault?.getSecret('github/token')?.trim()
  if (fromVault) return fromVault
  const fromEnv = env.GH_TOKEN?.trim() || env.GITHUB_TOKEN?.trim()
  if (fromEnv) return fromEnv
  try {
    const out = execFileSync('gh', ['auth', 'token'], { encoding: 'utf8', timeout: 5_000, stdio: ['ignore', 'pipe', 'ignore'] }).trim()
    return out || null
  } catch {
    return null
  }
}

function nextLink(header: string | null): string | null {
  if (!header) return null
  for (const part of header.split(',')) {
    const match = /<([^>]+)>\s*;\s*rel="next"/u.exec(part)
    if (match) return match[1]!
  }
  return null
}

export function createGitHubRest(opts: {
  token: () => string | null
  origin?: string
  fetchFn?: typeof fetch
  timeoutMs?: number
}): GitHubRest {
  const origin = new URL(opts.origin ?? GITHUB_API_ORIGIN).origin
  const fetchFn = opts.fetchFn ?? fetch
  const timeoutMs = opts.timeoutMs ?? 20_000

  const request = async (url: string): Promise<Response> => {
    if (new URL(url).origin !== origin) throw new Error('GitHub pagination left the API origin')
    const token = opts.token()
    if (!token) throw new GitHubAuthError('No GitHub token: add github/token to the vault, set GH_TOKEN, or run `gh auth login`')
    const response = await fetchFn(url, {
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: `Bearer ${token}`,
        'X-GitHub-Api-Version': API_VERSION,
        'User-Agent': 'supamec',
      },
    })
    if (response.ok) return response
    if (response.status === 401) throw new GitHubAuthError('GitHub rejected the token')
    const remaining = response.headers.get('x-ratelimit-remaining')
    const retryAfter = Number(response.headers.get('retry-after'))
    if (response.status === 429 || (response.status === 403 && (remaining === '0' || Number.isFinite(retryAfter) && retryAfter > 0))) {
      const reset = Number(response.headers.get('x-ratelimit-reset'))
      throw new GitHubRateLimited(Number.isFinite(retryAfter) && retryAfter > 0 ? Date.now() + retryAfter * 1000
        : Number.isFinite(reset) && reset > 0 ? reset * 1000 : Date.now() + 60_000)
    }
    throw new Error(`GitHub ${new URL(url).pathname} returned HTTP ${response.status}`)
  }

  const urlFor = (path: string, query?: Readonly<Record<string, string | number>>) => {
    const url = new URL(path.startsWith('/') ? path : `/${path}`, origin)
    for (const [key, value] of Object.entries(query ?? {})) url.searchParams.set(key, String(value))
    return url.toString()
  }

  return {
    async get<T>(path: string, query?: Readonly<Record<string, string | number>>) {
      return await (await request(urlFor(path, query))).json() as T
    },
    async paginate<T>(path: string, query?: Readonly<Record<string, string | number>>, o?: { itemsKey?: string, maxPages?: number }) {
      const items: T[] = []
      let url: string | null = urlFor(path, { per_page: 100, ...query })
      for (let page = 0; url && page < (o?.maxPages ?? 50); page++) {
        const response = await request(url)
        const body = await response.json() as unknown
        const list = o?.itemsKey ? (body as Record<string, unknown>)[o.itemsKey] : body
        if (Array.isArray(list)) items.push(...list as T[])
        url = nextLink(response.headers.get('link'))
      }
      return items
    },
  }
}
