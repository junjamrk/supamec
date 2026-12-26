import { existsSync, readFileSync } from 'node:fs'
import { stripTypeScriptTypes } from 'node:module'
import { dirname, posix, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { AppPermissionManifest, DirectoryAppManifest } from '../contracts/plan-to-nine.ts'
import { collectAppDirectoryFiles, resolveDefaultTab } from './directory-app-manifest.ts'

const GUEST_SDK_TS_PATH = resolve(
  dirname(fileURLToPath(import.meta.url)),
  '../../clients/web-sdk/src/app-guest-sdk.ts',
)

const BROWSER_GUEST_SDK_ESM = `${stripTypeScriptTypes(readFileSync(GUEST_SDK_TS_PATH, 'utf8'), { mode: 'strip' })}\nexport default { createAppSdk };\n`

/**
 * Single-source-of-truth browser ES module derived directly from
 * `clients/web-sdk/src/app-guest-sdk.ts` via Node 24's built-in `stripTypeScriptTypes`.
 */
export function getBrowserGuestSdkEsm(): string {
  return BROWSER_GUEST_SDK_ESM
}

export function buildAppSandboxCsp(permissions: AppPermissionManifest): string {
  const connectSources = permissions.egressDomains.length > 0
    ? permissions.egressDomains.map((d) => `https://${d} wss://${d}`).join(' ')
    : "'none'"
  return [
    "default-src 'none'",
    "script-src 'unsafe-inline' data:",
    "style-src 'unsafe-inline'",
    "img-src data:",
    "font-src data:",
    `connect-src ${connectSources}`,
    "form-action 'none'",
    "base-uri 'none'",
  ].join('; ')
}

export interface BundledDirectoryAppTab {
  readonly appId: string
  readonly tabId: string
  readonly resource: string
  readonly html: string
  readonly csp: string
}

function toDataJsUrl(source: string): string {
  return `data:text/javascript;base64,${Buffer.from(source, 'utf8').toString('base64')}`
}

/**
 * Rewrites relative ES module import/export specifiers (`./x.mjs`, `../y.mjs`) inside a module
 * to canonical bare specifiers (`@supamec-app/ui/...`) registered in the page's `<script type="importmap">`.
 * This allows arbitrary transitive ES module graphs inside `data:` module URLs within opaque
 * `sandbox="allow-scripts"` iframes and macOS WKWebViews with zero build step and zero npm.
 */
function rewriteRelativeModuleSpecifiers(
  source: string,
  fromRelPath: string,
  knownModules: ReadonlySet<string>,
): string {
  const baseDir = posix.dirname(fromRelPath)
  const resolveTarget = (spec: string): string | null => {
    if (!spec.startsWith('./') && !spec.startsWith('../')) return null
    const clean = spec.split(/[?#]/)[0] ?? ''
    const joined = posix.normalize(baseDir === '.' ? clean : `${baseDir}/${clean}`)
    if (joined.startsWith('..') || !knownModules.has(joined)) return null
    return `@supamec-app/${joined}`
  }

  return source
    // Handles both spaced (`export { a } from './c.mjs'`) and compact (`export{a}from'./c.mjs'`, `import*as x from'./c.mjs'`) ESM forms.
    .replace(
      /(\b(?:import|export)(?:\s+[\w$]+\s*,\s*(?:\{[^}]*\}|\*\s*as\s+[\w$]+)|\s+[\w$,*\s{}]+|\s*\{[^}]*\}|\s*\*(?:\s*as\s+[\w$]+)?)\s*from\s*)['"](\.\.?\/[^'"]+)['"]/g,
      (match, prefix: string, spec: string) => {
        const mapped = resolveTarget(spec)
        return mapped ? `${prefix}'${mapped}'` : match
      },
    )
    // Side-effect imports: `import './side.mjs'` or `import'./side.mjs'`
    .replace(
      /(\bimport\s*)['"](\.\.?\/[^'"]+)['"]/g,
      (match, prefix: string, spec: string) => {
        const mapped = resolveTarget(spec)
        return mapped ? `${prefix}'${mapped}'` : match
      },
    )
    // Dynamic imports: `import('./dyn.mjs')`
    .replace(
      /(\bimport\s*\(\s*)['"](\.\.?\/[^'"]+)['"](\s*\))/g,
      (match, open: string, spec: string, close: string) => {
        const mapped = resolveTarget(spec)
        return mapped ? `${open}'${mapped}'${close}` : match
      },
    )
}

/**
 * Zero-npm-install UI bundler for opaque `sandbox="allow-scripts"` iframes and macOS WKWebView.
 */
export function bundleDirectoryAppTab(
  directoryPath: string,
  manifest: DirectoryAppManifest,
  approvedPermissions: AppPermissionManifest,
  requestedTabId?: string,
): BundledDirectoryAppTab {
  const root = resolve(directoryPath)
  const tab = resolveDefaultTab(manifest, requestedTabId)
  const entryAbs = resolve(root, tab.entryPath)
  if (!existsSync(entryAbs)) {
    throw new Error(`Tab entry file missing: ${tab.entryPath}`)
  }

  const { files } = collectAppDirectoryFiles(root)
  const fileMap = new Map(files.map((f) => [f.relativePath, f.bytes.toString('utf8')]))
  const entryDirRel = posix.dirname(tab.entryPath)
  const knownModules = new Set(
    [...fileMap.keys()].filter((p) => p.startsWith('ui/') && (p.endsWith('.mjs') || p.endsWith('.js'))),
  )

  const resolveRel = (href: string): string | null => {
    if (/^(?:https?:|data:|blob:|\/\/)/i.test(href)) return null
    const clean = href.split(/[?#]/)[0] ?? ''
    if (!clean) return null
    const joined = posix.normalize(entryDirRel === '.' ? clean : `${entryDirRel}/${clean}`)
    if (joined.startsWith('..') || !fileMap.has(joined)) return null
    return joined
  }

  let html = readFileSync(entryAbs, 'utf8')

  html = html.replace(
    /<link\b[^>]*rel=["']stylesheet["'][^>]*href=["']([^"']+)["'][^>]*\/?>/gi,
    (match, href: string) => {
      const rel = resolveRel(href)
      if (!rel) return match
      const css = fileMap.get(rel) ?? ''
      return `<style data-inlined="${rel}">\n${css}\n</style>`
    },
  )

  html = html.replace(
    /<script\b([^>]*)src=["']([^"']+)["']([^>]*)><\/script>/gi,
    (match, before: string, src: string, after: string) => {
      const rel = resolveRel(src)
      if (!rel) return match
      const rawJs = fileMap.get(rel) ?? ''
      const rewritten = knownModules.has(rel)
        ? rewriteRelativeModuleSpecifiers(rawJs, rel, knownModules)
        : rawJs
      const attrs = `${before} ${after}`.trim()
      return `<script ${attrs} data-inlined="${rel}">\n${rewritten}\n</script>`
    },
  )

  // Also rewrite relative imports in inline <script type="module"> blocks inside HTML.
  html = html.replace(
    /(<script\b[^>]*type=["']module["'][^>]*>)([\s\S]*?)(<\/script>)/gi,
    (_m, open: string, body: string, close: string) =>
      `${open}${rewriteRelativeModuleSpecifiers(body, tab.entryPath, knownModules)}${close}`,
  )

  const imports: Record<string, string> = {
    'supamec/sdk': toDataJsUrl(getBrowserGuestSdkEsm()),
  }
  for (const relPath of knownModules) {
    const rawSource = fileMap.get(relPath) ?? ''
    const rewritten = rewriteRelativeModuleSpecifiers(rawSource, relPath, knownModules)
    const dataUrl = toDataJsUrl(rewritten)
    imports[`@supamec-app/${relPath}`] = dataUrl
    imports[`/${relPath}`] = dataUrl
    if (relPath.startsWith(entryDirRel + '/')) {
      imports['./' + relPath.slice(entryDirRel.length + 1)] = dataUrl
    }
  }

  const csp = buildAppSandboxCsp(approvedPermissions)
  const injectedHead = [
    `<meta http-equiv="Content-Security-Policy" content="${csp.replace(/"/g, '&quot;')}">`,
    `<meta name="referrer" content="no-referrer">`,
    `<script type="importmap">${JSON.stringify({ imports })}</script>`,
  ].join('\n  ')

  if (/<head[^>]*>/i.test(html)) {
    html = html.replace(/<head[^>]*>/i, (m) => `${m}\n  ${injectedHead}`)
  } else {
    html = `<!doctype html><html><head>\n  ${injectedHead}\n</head><body>${html}</body></html>`
  }

  return {
    appId: manifest.id,
    tabId: tab.id,
    resource: `ui://${manifest.id}/${tab.id}`,
    html,
    csp,
  }
}

export function resolveSafeAppAsset(directoryPath: string, assetRelPath: string): { path: string; contentType: string } | null {
  const clean = posix.normalize(assetRelPath.replace(/\\/g, '/').replace(/^\/+/, ''))
  if (!clean || clean.startsWith('..') || clean.includes('/..') || !clean.startsWith('ui/')) return null
  const root = resolve(directoryPath)
  const full = resolve(root, clean)
  if (!full.startsWith(root + '/') || !existsSync(full)) return null
  const ext = clean.slice(clean.lastIndexOf('.')).toLowerCase()
  const contentType =
    ext === '.html' || ext === '.htm' ? 'text/html; charset=utf-8'
      : ext === '.mjs' || ext === '.js' ? 'text/javascript; charset=utf-8'
        : ext === '.css' ? 'text/css; charset=utf-8'
          : ext === '.json' ? 'application/json; charset=utf-8'
            : ext === '.svg' ? 'image/svg+xml'
              : 'application/octet-stream'
  return { path: full, contentType }
}
