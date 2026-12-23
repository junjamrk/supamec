import { createReadStream, existsSync, statSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { extname, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { immutableMap, immutableSet } from '../sdk/collections.ts'

/**
 * Static files of the web client (`clients/supamec-web`). The same site is served by the local web
 * server and by the remote-access listener, where the phone opens `/mobile` before it has any
 * credentials. Nothing here reads or needs a token: only files of the listed kinds, from fixed
 * directories, are served, never a dotfile or a path outside them, with a strict CSP.
 */

const REPO_ROOT = fileURLToPath(new URL('../../', import.meta.url))

export interface WebClientDirs {
  /** HTML, CSS and JS of the client. */
  readonly public: string
  /** Shared artwork, referenced from the Mac client rather than copied. */
  readonly assets: string
  /** Brand collateral: sprites, motion CSS, logo. */
  readonly brand: string
}

export const WEB_CLIENT_DIRS: WebClientDirs = Object.freeze({
  public: join(REPO_ROOT, 'clients/supamec-web/public'),
  assets: join(REPO_ROOT, 'clients/supamec-mac/Resources/assets'),
  brand: join(REPO_ROOT, 'resources/brand'),
})

const CONTENT_TYPES = immutableMap<string, string>([
  ['.html', 'text/html; charset=utf-8'],
  ['.js', 'text/javascript; charset=utf-8'],
  ['.css', 'text/css; charset=utf-8'],
  ['.json', 'application/json; charset=utf-8'],
  ['.png', 'image/png'],
  ['.gif', 'image/gif'],
  ['.svg', 'image/svg+xml'],
  ['.ttf', 'font/ttf'],
  ['.woff2', 'font/woff2'],
])

const CSP = [
  "default-src 'self'", "script-src 'self'", "style-src 'self' 'unsafe-inline'", "img-src 'self' data: blob:",
  "font-src 'self' data:", "connect-src 'self'", "frame-ancestors 'none'", "base-uri 'none'", "form-action 'none'",
].join('; ')

interface Mount {
  readonly prefix: string
  readonly dir: string
  /** Extensions served from this mount. */
  readonly kinds: ReadonlySet<string>
}

export interface StaticSite {
  /** Exact paths mapped to one file, e.g. `/mobile` → `mobile.html`. */
  readonly pages: ReadonlyMap<string, string>
  readonly mounts: readonly Mount[]
}

const CODE = immutableSet(['.html', '.js', '.css'])
const ART = immutableSet(['.png', '.gif', '.svg', '.ttf', '.woff2'])
const BRAND = immutableSet([...ART, '.css', '.json'])

function site(dirs: WebClientDirs, rootPage: string): StaticSite {
  const page = (dir: string, file: string) => join(dir, file)
  return Object.freeze({
    pages: immutableMap([
      ['/', page(dirs.public, rootPage)],
      ['/mobile', page(dirs.public, 'mobile.html')],
      ['/mobile/', page(dirs.public, 'mobile.html')],
      ['/logo.svg', page(dirs.brand, 'logo.svg')],
      ['/loading', page(dirs.brand, 'loading-page.html')],
    ]),
    mounts: Object.freeze([
      { prefix: '/assets/', dir: dirs.assets, kinds: ART },
      { prefix: '/sprites/', dir: join(dirs.brand, 'sprites'), kinds: ART },
      { prefix: '/brand/', dir: dirs.brand, kinds: BRAND },
      { prefix: '/', dir: dirs.public, kinds: CODE },
    ]),
  })
}

/** The local web server: the desk at `/`, the mobile companion at `/mobile`. */
export function webSite(dirs: WebClientDirs = WEB_CLIENT_DIRS): StaticSite {
  return site(dirs, 'index.html')
}

/** The remote-access listener: only the mobile companion has a page there. Null when the client is not installed. */
export function mobileSite(dirs: WebClientDirs = WEB_CLIENT_DIRS): StaticSite | null {
  return existsSync(join(dirs.public, 'mobile.html')) ? site(dirs, 'mobile.html') : null
}

function inside(dir: string, relative: string): string | null {
  const segments = relative.split('/')
  if (segments.some(s => s === '' || s.startsWith('.') || s.includes('\\') || s.includes('\0'))) return null
  const root = resolve(dir)
  const file = resolve(root, ...segments)
  return file.startsWith(root + sep) ? file : null
}

/** The file a GET for `pathname` would return, or null. */
export function resolveStatic(target: StaticSite, pathname: string): string | null {
  let path: string
  try {
    path = decodeURIComponent(pathname)
  } catch {
    return null
  }
  const candidates = [target.pages.get(path)]
  for (const mount of target.mounts) {
    if (!path.startsWith(mount.prefix) || !mount.kinds.has(extname(path).toLowerCase())) continue
    candidates.push(inside(mount.dir, path.slice(mount.prefix.length)) ?? undefined)
    break
  }
  for (const file of candidates) {
    if (!file) continue
    try {
      if (statSync(file).isFile()) return file
    } catch {
      // Missing: try the next candidate.
    }
  }
  return null
}

/** Serves a GET or HEAD for a static file. Returns false, without answering, when there is none. */
export function serveStatic(req: IncomingMessage, res: ServerResponse, target: StaticSite, pathname: string): boolean {
  const method = (req.method ?? 'GET').toUpperCase()
  if (method !== 'GET' && method !== 'HEAD') return false
  const file = resolveStatic(target, pathname)
  if (!file) return false
  res.writeHead(200, {
    'Content-Type': CONTENT_TYPES.get(extname(file).toLowerCase()) ?? 'application/octet-stream',
    'Cache-Control': 'no-cache',
    'Content-Security-Policy': CSP,
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'Cross-Origin-Resource-Policy': 'same-origin',
  })
  if (method === 'HEAD') {
    res.end()
    return true
  }
  createReadStream(file).on('error', () => res.destroy()).pipe(res)
  return true
}
