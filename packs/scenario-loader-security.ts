import { createPublicKey, timingSafeEqual, verify } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { scenarioManifestSchema, sha256Hex, type ScenarioLoaderOptions, type ScenarioManifest } from '../core/sdk/index.ts'
import { canonicalJson, packSkillPath, readSkillFile } from '../core/sdk/plugin-host.ts'

type DynamicScenario = Extract<ScenarioManifest, { trust: 'trusted-worker' | 'declarative' }>

export const SCENARIO_FILE = 'scenario.json'
export const APP_V2_FILE = 'app.json'
export const SCENARIO_ENGINE_VERSION = '4.0.0'

export function isDirectoryAppV2(dir: string): boolean {
  const manifestPath = join(dir, APP_V2_FILE)
  if (!existsSync(manifestPath)) return false
  try {
    const raw = JSON.parse(readFileSync(manifestPath, 'utf8')) as { protocol?: unknown }
    return raw?.protocol === 'supamec.app.v2'
  } catch {
    return false
  }
}

export function readDirectoryAppV2Header(dir: string): { id: string; name: string; version: string } {
  const manifestPath = join(dir, APP_V2_FILE)
  const raw = JSON.parse(readFileSync(manifestPath, 'utf8')) as { protocol?: unknown; id?: unknown; name?: unknown; version?: unknown }
  if (raw?.protocol !== 'supamec.app.v2' || typeof raw.id !== 'string' || typeof raw.name !== 'string' || typeof raw.version !== 'string') {
    throw new Error(`Invalid supamec.app.v2 manifest in ${dir}`)
  }
  return { id: raw.id, name: raw.name, version: raw.version }
}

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

export function readScenario(dir: string) {
  const path = join(dir, SCENARIO_FILE)
  if (!lstatSync(path, { throwIfNoEntry: false })?.isFile()) throw new Error(`Missing regular ${SCENARIO_FILE} in ${dir}`)
  const raw: unknown = JSON.parse(readFileSync(path, 'utf8'))
  const manifest = scenarioManifestSchema.parse(raw)
  if (manifest.trust !== 'trusted-worker' && manifest.trust !== 'declarative') {
    throw new Error(`Unsupported dynamic scenario trust '${manifest.trust}'`)
  }
  // Sign the supplied fields, including values that schema defaults or trimming would normalize.
  const { integrity, signature, ...signed } = raw as DynamicScenario
  return { manifest, canonical: canonicalJson(signed), source: canonicalJson(raw) }
}

function directoryDigest(dir: string, scenario: ReturnType<typeof readScenario>, snapshot?: string) {
  const files: Array<[string, string]> = [[SCENARIO_FILE, sha256Hex(scenario.canonical)]]
  const declared = new Set(snapshot ? scenario.manifest.skills.map(packSkillPath) : [])
  const skillDigests = new Map<string, string>()
  if (snapshot) writeFileSync(join(snapshot, SCENARIO_FILE), scenario.source)
  function visit(prefix: string) {
    const entries = readdirSync(join(dir, prefix), { withFileTypes: true })
    for (const entry of entries.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)) {
      const path = prefix ? `${prefix}/${entry.name}` : entry.name
      if (path === SCENARIO_FILE) continue
      if (entry.isDirectory()) {
        if (snapshot) mkdirSync(join(snapshot, path))
        visit(path)
      } else if (entry.isFile()) {
        const file = join(dir, path)
        const skill = declared.has(path)
        const data = skill ? readSkillFile(file)?.data : readFileSync(file)
        if (!data) throw new Error(`Missing skill file: '${path}'`)
        const hash = sha256Hex(data)
        if (skill) skillDigests.set(path, hash)
        files.push([path, hash])
        // A fresh module tree pins imports to the verified bytes, including relative dependencies on reload.
        if (snapshot) writeFileSync(join(snapshot, path), data, { flag: 'wx' })
      } else {
        throw new Error(`Scenario integrity requires regular files: '${path}'`)
      }
    }
  }
  visit('')
  return { digest: sha256Hex(JSON.stringify(files)), skillDigests }
}

export function computeScenarioDirectoryDigest(dir: string): string {
  return directoryDigest(dir, readScenario(dir)).digest
}

export function buildCanonicalScenarioSigningPayload(
  manifest: Pick<ScenarioManifest, 'id' | 'version'>, digest: string,
): Buffer {
  return Buffer.from(`supamec.scenario.v1:${manifest.id}@${manifest.version}:${digest.toLowerCase()}`)
}

function verifySignature(manifest: DynamicScenario, digest: string, keys: ScenarioLoaderOptions['trustedPublicKeys']) {
  if (!manifest.signature || !keys) return false
  const encoded = manifest.signature.replace(/^ed25519:/u, '')
  const signature = Buffer.from(encoded, 'base64')
  if (signature.length !== 64 || signature.toString('base64') !== encoded) return false
  const payload = buildCanonicalScenarioSigningPayload(manifest, digest)
  return Object.entries(keys).some(([id, pem]) => {
    if (!Array.isArray(keys) && manifest.publicKeyId && id !== manifest.publicKeyId) return false
    try {
      const key = createPublicKey(pem)
      return key.asymmetricKeyType === 'ed25519' && verify(null, payload, key, signature)
    } catch {
      return false
    }
  })
}

export function verifyScenario(
  dir: string, scenario: ReturnType<typeof readScenario>, options: ScenarioLoaderOptions, snapshot?: string,
) {
  const { manifest } = scenario
  if ((options.requireIntegrity ?? true) && !manifest.integrity) {
    throw new Error(`Scenario '${manifest.id}' missing required SHA-256 integrity hash`)
  }
  const { digest, skillDigests } = directoryDigest(dir, scenario, snapshot)
  if (manifest.integrity) {
    const hex = manifest.integrity.toLowerCase().replace(/^sha256[-:]/u, '')
    if (!/^[a-f0-9]{64}$/u.test(hex)) throw new Error('Invalid SHA-256 integrity format')
    if (!timingSafeEqual(Buffer.from(digest, 'hex'), Buffer.from(hex, 'hex'))) {
      throw new Error(`SHA-256 directory integrity mismatch for scenario '${manifest.id}'`)
    }
  }
  if (manifest.signature && !verifySignature(manifest, digest, options.trustedPublicKeys)) {
    throw new Error(`Ed25519 signature verification failed for scenario '${manifest.id}'`)
  }
  if (manifest.trust === 'trusted-worker' && !manifest.signature && !options.trustedPluginIds?.includes(manifest.id)) {
    throw new Error(`Scenario '${manifest.id}' requires a host trusted id or a verified Ed25519 signature`)
  }
  return skillDigests
}
