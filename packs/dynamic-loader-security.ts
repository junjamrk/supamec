import { immutableSet } from '../core/sdk/collections.ts'
import { createPublicKey, timingSafeEqual, verify as cryptoVerify } from 'node:crypto'
import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { sha256Hex } from '../core/sdk/index.ts'
import {
  PLUGIN_PERMISSION_SCOPES,
  pluginManifestSchema,
  type PluginManifest,
  type PluginPermissionScope,
  type TrustedPluginPublicKeys,
} from './dynamic-loader-types.ts'

interface ParsedSemver {
  major: number
  minor: number
  patch: number
}

function parseSemver(raw: string): ParsedSemver | null {
  const cleaned = raw.trim().replace(/^v/i, '').split('-')[0]?.split('+')[0] ?? ''
  const m = /^(\d+)\.(\d+)\.(\d+)$/u.exec(cleaned)
  if (!m) return null
  return { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]) }
}

function compareSemver(a: ParsedSemver, b: ParsedSemver): number {
  if (a.major !== b.major) return a.major - b.major
  if (a.minor !== b.minor) return a.minor - b.minor
  return a.patch - b.patch
}

export function isSemverCompatible(hostVersion: string, rangeExpr: string): boolean {
  const host = parseSemver(hostVersion)
  if (!host) return false
  const expr = rangeExpr.trim()
  if (!expr || expr === '*') return true

  const clauses = expr.split(/\s+/u).filter(Boolean)
  for (const clause of clauses) {
    if (clause.startsWith('^')) {
      const base = parseSemver(clause.slice(1))
      if (!base) return false
      if (compareSemver(host, base) < 0) return false
      const upper: ParsedSemver = base.major > 0
        ? { major: base.major + 1, minor: 0, patch: 0 }
        : base.minor > 0
          ? { major: 0, minor: base.minor + 1, patch: 0 }
          : { major: 0, minor: 0, patch: base.patch + 1 }
      if (compareSemver(host, upper) >= 0) return false
    } else if (clause.startsWith('~')) {
      const base = parseSemver(clause.slice(1))
      if (!base) return false
      if (compareSemver(host, base) < 0) return false
      const upper: ParsedSemver = { major: base.major, minor: base.minor + 1, patch: 0 }
      if (compareSemver(host, upper) >= 0) return false
    } else if (clause.startsWith('>=')) {
      const base = parseSemver(clause.slice(2))
      if (!base || compareSemver(host, base) < 0) return false
    } else if (clause.startsWith('<=')) {
      const base = parseSemver(clause.slice(2))
      if (!base || compareSemver(host, base) > 0) return false
    } else if (clause.startsWith('>')) {
      const base = parseSemver(clause.slice(1))
      if (!base || compareSemver(host, base) <= 0) return false
    } else if (clause.startsWith('<')) {
      const base = parseSemver(clause.slice(1))
      if (!base || compareSemver(host, base) >= 0) return false
    } else {
      const exact = parseSemver(clause)
      if (!exact || compareSemver(host, exact) !== 0) return false
    }
  }
  return true
}

/** The parsed manifest has a stable field order. Exclude only the two self-referential fields. */
export function computePluginDirectoryDigest(pluginDir: string, manifest: PluginManifest = pluginManifestSchema.parse(
  JSON.parse(readFileSync(join(pluginDir, 'plugin.json'), 'utf8')),
)): string {
  const { integrity: _integrity, signature: _signature, ...signedManifest } = manifest
  const files: Array<[string, string]> = []
  const visit = (prefix: string): void => {
    const entries = readdirSync(join(pluginDir, prefix), { withFileTypes: true })
    for (const entry of entries.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)) {
      const path = prefix ? prefix + '/' + entry.name : entry.name
      if (entry.isDirectory()) {
        visit(path)
      } else if (entry.isFile()) {
        const data = path === 'plugin.json' ? JSON.stringify(signedManifest) : readFileSync(join(pluginDir, path))
        files.push([path, sha256Hex(data)])
      } else {
        throw new Error(`Plugin integrity requires regular files: '${path}'`)
      }
    }
  }
  visit('')
  return sha256Hex(JSON.stringify(files))
}

export function verifyPluginIntegrity(actualHex: string, expectedIntegrity: string): boolean {
  const hex = expectedIntegrity.trim().toLowerCase().replace(/^sha256[-:]/u, '')
  if (!/^[a-f0-9]{64}$/u.test(hex)) {
    throw new Error(`Invalid SHA-256 integrity format: '${expectedIntegrity}'`)
  }
  return timingSafeEqual(Buffer.from(actualHex, 'hex'), Buffer.from(hex, 'hex'))
}

export function buildCanonicalPluginSigningPayload(
  manifest: Pick<PluginManifest, 'id' | 'version'>,
  directorySha256Hex: string,
): Buffer {
  return Buffer.from(`mec-plugin-v2:${manifest.id}@${manifest.version}:${directorySha256Hex.toLowerCase()}`, 'utf8')
}

function decodeSignatureBytes(rawSignature: string): Buffer | null {
  const trimmed = rawSignature.trim().replace(/^(?:ed25519|rsa-sha256|ecdsa-sha256|sig)[-:]/iu, '').trim()
  if (!trimmed) return null
  if (/^[a-f0-9]+$/iu.test(trimmed) && trimmed.length % 2 === 0 && trimmed.length >= 128) {
    return Buffer.from(trimmed, 'hex')
  }
  try {
    const buf = Buffer.from(trimmed, 'base64')
    return buf.length > 0 ? buf : null
  } catch {
    return null
  }
}

function resolveCandidatePublicKeys(
  trustedPublicKeys: TrustedPluginPublicKeys | undefined,
  publicKeyId?: string,
): string[] {
  if (!trustedPublicKeys) return []
  if (Array.isArray(trustedPublicKeys)) {
    return trustedPublicKeys.map(k => String(k).trim()).filter(Boolean)
  }
  const rec = trustedPublicKeys as Readonly<Record<string, string>>
  if (publicKeyId && Object.hasOwn(rec, publicKeyId)) {
    return [rec[publicKeyId]!.trim()]
  }
  if (publicKeyId) return []
  return Object.values(rec).map(k => k.trim()).filter(Boolean)
}

export function verifyPluginSignature(params: {
  directoryDigest: string
  manifest: Pick<PluginManifest, 'id' | 'version' | 'signature' | 'publicKeyId'>
  trustedPublicKeys?: TrustedPluginPublicKeys
}): boolean {
  const rawSig = params.manifest.signature?.trim()
  if (!rawSig) return false
  const keys = resolveCandidatePublicKeys(params.trustedPublicKeys, params.manifest.publicKeyId)
  if (keys.length === 0) return false
  const sigBytes = decodeSignatureBytes(rawSig)
  if (!sigBytes) return false
  const payload = buildCanonicalPluginSigningPayload(params.manifest, params.directoryDigest)
  for (const pem of keys) {
    try {
      const pubKey = createPublicKey(pem)
      const alg = pubKey.asymmetricKeyType === 'ed25519' || pubKey.asymmetricKeyType === 'ed448'
        ? null
        : 'sha256'
      if (cryptoVerify(alg, payload, pubKey, sigBytes)) {
        return true
      }
    } catch {
      // Ignore malformed/non-matching candidate key and continue checking others
    }
  }
  return false
}

const KNOWN_PERMISSION_SET = immutableSet<string>(PLUGIN_PERMISSION_SCOPES)

export function validateDeclaredPermissions(
  manifest: Pick<PluginManifest, 'id' | 'permissions'>,
  required: readonly PluginPermissionScope[] = [],
): void {
  for (const perm of manifest.permissions) {
    if (!KNOWN_PERMISSION_SET.has(perm)) {
      throw new Error(`Plugin '${manifest.id}' declares unknown permission '${perm}'`)
    }
  }
  const declared = new Set(manifest.permissions)
  for (const req of required) {
    if (!declared.has(req)) {
      throw new Error(`Plugin '${manifest.id}' lacks required declared permission '${req}'`)
    }
  }
}

export function resolveContainedPluginFile(pluginDir: string, relEntry: string): string {
  if (!relEntry || relEntry.includes('\0') || isAbsolute(relEntry)) {
    throw new Error(`Unsafe plugin entrypoint path: '${relEntry}'`)
  }
  const normalized = relEntry.replace(/\\/g, '/')
  if (normalized.split('/').some(seg => seg === '..')) {
    throw new Error(`Path traversal rejected in plugin entrypoint: '${relEntry}'`)
  }
  const dirReal = realpathSync(resolve(pluginDir))
  const candidate = resolve(dirReal, normalized)
  if (!existsSync(candidate)) {
    throw new Error(`Plugin entrypoint not found: '${relEntry}'`)
  }
  const entryReal = realpathSync(candidate)
  const rel = relative(dirReal, entryReal)
  if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new Error(`Plugin entrypoint symlink escapes plugin directory: '${relEntry}'`)
  }
  if (!statSync(entryReal).isFile()) throw new Error(`Plugin file required: '${relEntry}'`)
  return entryReal
}

export function resolvePluginMcpCommand(pluginDir: string, command: string, allowedCommands: readonly string[]): string {
  if (!isAbsolute(command)) return resolveContainedPluginFile(pluginDir, command)
  const realCommand = realpathSync(command)
  if (allowedCommands.some(path => isAbsolute(path) && existsSync(path) && realpathSync(path) === realCommand)) {
    if (!statSync(realCommand).isFile()) throw new Error(`Plugin command must be a file: '${command}'`)
    return realCommand
  }
  return resolveContainedPluginFile(pluginDir, relative(realpathSync(pluginDir), realCommand))
}
