import type { AppPublishAuditReport, DirectoryAppManifest } from '../contracts/plan-to-nine.ts'
import { immutableSet } from '../sdk/collections.ts'
import { isDomainAllowed, validateAppDirectory, type ValidatedAppDirectory } from './directory-app-manifest.ts'

export interface AppPublishLintDetails extends AppPublishAuditReport {
  readonly warnings: readonly string[]
  readonly fileCount: number
  readonly totalBytes: number
  readonly snapshotSha256: string
}

interface SecretRule {
  readonly id: string
  readonly regex: RegExp
}

const SECRET_RULES: readonly SecretRule[] = [
  { id: 'openai_api_key', regex: /\bsk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{20,}\b/ },
  { id: 'anthropic_api_key', regex: /\bsk-ant-[A-Za-z0-9_-]{20,}\b/ },
  { id: 'github_token', regex: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b|\bgithub_pat_[A-Za-z0-9_]{22,}\b/ },
  { id: 'aws_access_key', regex: /\bAKIA[0-9A-Z]{16}\b/ },
  { id: 'slack_token', regex: /\bxox[baprs]-[0-9A-Za-z-]{12,}\b/ },
  { id: 'google_api_key', regex: /\bAIza[0-9A-Za-z_-]{35}\b/ },
  { id: 'stripe_secret_key', regex: /\b[sr]k_live_[0-9A-Za-z]{16,}\b/ },
  { id: 'private_key_pem', regex: /-----BEGIN (?:RSA |EC |OPENSSH |ED25519 |DSA )?PRIVATE KEY-----/ },
  {
    id: 'hardcoded_secret_assignment',
    regex: /\b(?:api[_-]?key|api[_-]?secret|access[_-]?token|auth[_-]?token|client[_-]?secret|private[_-]?key|bearer[_-]?token)\b\s*[:=]\s*['"`](?!<|YOUR_|PLACEHOLDER|EXAMPLE|changeme|\$\{)[A-Za-z0-9_./+=:-]{16,}['"`]/i,
  },
  { id: 'hardcoded_bearer_header', regex: /Authorization['"`]?\s*:\s*['"`]Bearer\s+[A-Za-z0-9._-]{20,}['"`]/i },
]

const TEXT_EXTENSIONS = immutableSet(['.json', '.html', '.htm', '.js', '.mjs', '.cjs', '.css', '.svg', '.md', '.txt'])
const CODE_EXTENSIONS = immutableSet(['.js', '.mjs', '.cjs', '.html', '.htm'])

function extensionOf(relPath: string): string {
  const idx = relPath.lastIndexOf('.')
  return idx >= 0 ? relPath.slice(idx).toLowerCase() : ''
}

function lineNumberAt(text: string, index: number): number {
  let line = 1
  for (let i = 0; i < index; i++) {
    if (text.charCodeAt(i) === 10) line++
  }
  return line
}

/**
 * Strips single-line and multi-line comments from JS/CSS for static permission scanning
 * while preserving line numbers so findings report accurate line indices.
 */
function stripJsCommentsPreserveLines(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, (match) => match.replace(/[^\n]/g, ' '))
    .replace(/(^|[^:\\])\/\/[^\n]*/g, (_match, lead: string) => lead)
}

function extractUrlHost(rawUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl)
    if (!['http:', 'https:', 'ws:', 'wss:'].includes(parsed.protocol)) return null
    return parsed.hostname.toLowerCase()
  } catch {
    return null
  }
}

function isLocalhostOrSvgNamespace(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl)
    if (parsed.hostname === 'www.w3.org' && parsed.pathname.startsWith('/2000/svg')) return true
    if (parsed.hostname === 'www.w3.org' && parsed.pathname.startsWith('/1999/xlink')) return true
    return false
  } catch {
    return false
  }
}

export function lintValidatedAppDirectory(validated: ValidatedAppDirectory): AppPublishLintDetails {
  const { manifest, files, totalBytes, snapshotSha256 } = validated
  const embeddedSecretFindings: string[] = []
  const undeclaredEgressFindings: string[] = []
  const undeclaredPermissionFindings: string[] = []
  const warnings: string[] = []

  const allowedDomains = manifest.permissions.egressDomains
  const allowedSources = new Set(manifest.permissions.sourceIdsReadOnly)
  const declaredActions = new Set(manifest.actions.map((a) => a.id))

  for (const file of files) {
    const ext = extensionOf(file.relativePath)
    if (!TEXT_EXTENSIONS.has(ext)) continue
    const content = file.bytes.toString('utf8')

    // 1. Secret / credential leak scan (never echo the raw secret back)
    for (const rule of SECRET_RULES) {
      const m = rule.regex.exec(content)
      if (m) {
        const line = lineNumberAt(content, m.index)
        embeddedSecretFindings.push(`${file.relativePath}:${line}: potential secret detected (${rule.id})`)
      }
    }

    if (file.relativePath === 'app.json') continue
    if (!CODE_EXTENSIONS.has(ext) && ext !== '.css') continue

    const code = ext === '.html' || ext === '.htm' ? content : stripJsCommentsPreserveLines(content)

    // 2. External URL & network egress scan
    const networkUrlPatterns: Array<{ label: string; regex: RegExp }> = [
      { label: 'fetch', regex: /\b(?:fetch|sdk\.fetch)\s*\(\s*['"`]((?:https?|wss?):\/\/[^'"`\s]+)['"`]/gi },
      { label: 'WebSocket', regex: /\bnew\s+WebSocket\s*\(\s*['"`]((?:wss?|https?):\/\/[^'"`\s]+)['"`]/gi },
      { label: 'EventSource', regex: /\bnew\s+EventSource\s*\(\s*['"`](https?:\/\/[^'"`\s]+)['"`]/gi },
      { label: 'XMLHttpRequest', regex: /\.open\s*\(\s*['"`][A-Z]+['"`]\s*,\s*['"`](https?:\/\/[^'"`\s]+)['"`]/gi },
      { label: 'http_request', regex: /\b(?:https?)\.(?:get|request)\s*\(\s*['"`](https?:\/\/[^'"`\s]+)['"`]/gi },
      { label: 'external_resource', regex: /\b(?:src|href)\s*=\s*['"](https?:\/\/[^'"\s]+)['"]/gi },
      { label: 'css_import', regex: /@import\s+(?:url\()?['"](https?:\/\/[^'"\s)]+)['"]/gi },
    ]

    for (const { label, regex } of networkUrlPatterns) {
      regex.lastIndex = 0
      let match: RegExpExecArray | null
      while ((match = regex.exec(code)) !== null) {
        const rawUrl = match[1] ?? ''
        if (!rawUrl || isLocalhostOrSvgNamespace(rawUrl)) continue
        const host = extractUrlHost(rawUrl)
        if (!host) continue
        if (!isDomainAllowed(host, allowedDomains)) {
          const line = lineNumberAt(code, match.index)
          undeclaredEgressFindings.push(
            `${file.relativePath}:${line}: undeclared external ${label} host '${host}' (not in permissions.egressDomains)`,
          )
        }
      }
    }

    // Also catch dynamic network calls when permissions.egressDomains is completely empty!
    if (allowedDomains.length === 0) {
      const dynamicNetRe = /\b(?:(?<!sdk\.)fetch|new\s+WebSocket|new\s+EventSource|new\s+XMLHttpRequest)\s*\(/g
      let match: RegExpExecArray | null
      while ((match = dynamicNetRe.exec(code)) !== null) {
        // Ignore literal matches already reported above
        const snippet = code.slice(match.index, match.index + 80)
        if (/['"`](?:https?|wss?):\/\//i.test(snippet)) continue
        const line = lineNumberAt(code, match.index)
        undeclaredEgressFindings.push(
          `${file.relativePath}:${line}: network call '${match[0].trim()}' used while permissions.egressDomains is empty`,
        )
      }
    }

    if (!CODE_EXTENSIONS.has(ext)) continue

    // 3. SDK permission vs manifest consistency checks
    const agentCallRe = /\bsdk\.agent\.(?:ask|decide)\s*\(/g
    let m: RegExpExecArray | null
    while ((m = agentCallRe.exec(code)) !== null) {
      if (!manifest.permissions.agent.enabled) {
        const line = lineNumberAt(code, m.index)
        undeclaredPermissionFindings.push(
          `${file.relativePath}:${line}: calls sdk.agent but permissions.agent.enabled is false`,
        )
      }
    }

    const notifyCallRe = /\bsdk\.notify\s*\(/g
    while ((m = notifyCallRe.exec(code)) !== null) {
      if (!manifest.permissions.notifications) {
        const line = lineNumberAt(code, m.index)
        undeclaredPermissionFindings.push(
          `${file.relativePath}:${line}: calls sdk.notify but permissions.notifications is false`,
        )
      }
    }

    const sourceReadRe = /\bsdk\.sources\.read\s*\(\s*['"`]([^'"`]+)['"`]/g
    while ((m = sourceReadRe.exec(code)) !== null) {
      const sourceId = m[1] ?? ''
      if (sourceId && !allowedSources.has(sourceId)) {
        const line = lineNumberAt(code, m.index)
        undeclaredPermissionFindings.push(
          `${file.relativePath}:${line}: reads undeclared source '${sourceId}' (not in permissions.sourceIdsReadOnly)`,
        )
      }
    }

    const actionInvokeRe = /\bsdk\.actions\.invoke\s*\(\s*['"`]([^'"`]+)['"`]/g
    while ((m = actionInvokeRe.exec(code)) !== null) {
      const actionId = m[1] ?? ''
      if (actionId && !declaredActions.has(actionId)) {
        const line = lineNumberAt(code, m.index)
        undeclaredPermissionFindings.push(
          `${file.relativePath}:${line}: invokes undeclared action '${actionId}' (not in manifest.actions)`,
        )
      }
    }

    // 4. Dangerous runtime escape primitives forbidden in lightweight directory apps
    const forbiddenPrimitives: Array<{ label: string; regex: RegExp }> = [
      { label: 'child_process', regex: /\b(?:node:)?child_process\b/g },
      { label: 'node:vm', regex: /\bnode:vm\b/g },
      { label: 'worker_threads', regex: /\b(?:node:)?worker_threads\b/g },
      { label: 'eval', regex: /\beval\s*\(/g },
      { label: 'new Function', regex: /\bnew\s+Function\s*\(/g },
      { label: 'process.env', regex: /\bprocess\.env\b/g },
      { label: 'node:fs', regex: /\bfrom\s+['"](?:node:)?fs(?:\/promises)?['"]|require\s*\(\s*['"](?:node:)?fs/g },
    ]
    for (const { label, regex } of forbiddenPrimitives) {
      regex.lastIndex = 0
      const hit = regex.exec(code)
      if (hit) {
        if (label === 'node:fs' && manifest.permissions.scopedFilesystemPaths.length > 0 && file.relativePath.startsWith('worker/')) {
          continue
        }
        const line = lineNumberAt(code, hit.index)
        undeclaredPermissionFindings.push(
          `${file.relativePath}:${line}: forbidden primitive '${label}' detected in app code`,
        )
      }
    }
  }

  // Informational warnings (do not fail audit)
  if (manifest.actions.some((a) => a.monetary.involvesMoney && a.monetary.maxAmountPerAction === undefined)) {
    warnings.push('Monetary action declares no maxAmountPerAction cap; recommend setting an explicit per-action limit')
  }
  if (manifest.permissions.agent.enabled && manifest.permissions.agent.maxTokensPerHour === undefined) {
    warnings.push('Agent permission enabled without explicit maxTokensPerHour; host default cap will apply')
  }

  const passed =
    embeddedSecretFindings.length === 0
    && undeclaredEgressFindings.length === 0
    && undeclaredPermissionFindings.length === 0

  return {
    passed,
    embeddedSecretFindings,
    undeclaredEgressFindings,
    undeclaredPermissionFindings,
    warnings,
    fileCount: files.length,
    totalBytes,
    snapshotSha256,
  }
}

export function lintAppForPublish(directoryPath: string): AppPublishLintDetails {
  const validated = validateAppDirectory(directoryPath)
  return lintValidatedAppDirectory(validated)
}

export function summarizeManifestPermissions(manifest: DirectoryAppManifest): readonly string[] {
  const out: string[] = []
  for (const d of manifest.permissions.egressDomains) out.push(`network:${d}`)
  for (const s of manifest.permissions.sourceIdsReadOnly) out.push(`source:read:${s}`)
  for (const a of manifest.permissions.accountBindings) out.push(`account:${a}`)
  for (const p of manifest.permissions.scopedFilesystemPaths) out.push(`fs:${p}`)
  if (manifest.permissions.agent.enabled) out.push('agent:scoped')
  if (manifest.permissions.notifications) out.push('notifications')
  for (const act of manifest.actions) {
    const risk = act.monetary.involvesMoney
      ? 'money'
      : act.monetary.tradingMode === 'paper_simulation'
        ? 'paper_trade'
        : 'normal'
    out.push(`action:${act.id}:${risk}:${act.defaultAutonomy}`)
  }
  return out
}
