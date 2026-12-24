import { createHash, createPrivateKey, createPublicKey, sign, verify, type KeyObject } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'
import { assertPublicHttps, publicDownload } from '../security/public-https.ts'
import type { AppHostStorage } from './app-storage.ts'

export const REGISTRY_PROTOCOL = 'supamec.registry.v1' as const
const MAX_REGISTRY_BYTES = 512 * 1024

const registryAppEntrySchema = z.object({
  kind: z.literal('app'),
  id: z.string().regex(/^[a-z][a-z0-9-]{0,39}$/u),
  name: z.string().trim().min(1).max(120),
  version: z.string().regex(/^(?:0|[1-9]\d{0,5})(?:\.(?:0|[1-9]\d{0,5})){2}$/u),
  author: z.string().trim().min(1).max(120),
  description: z.string().trim().min(1).max(1024),
  category: z.string().trim().min(1).max(64),
  tags: z.array(z.string().trim().min(1).max(40)).max(16).default([]),
  tabsCount: z.number().int().min(1).max(12).default(1),
  permissionsSummary: z.array(z.string()).max(64).default([]),
  permissionsPlain: z.array(z.object({ zh: z.string().max(1024), en: z.string().max(1024) }).strict()).max(96).optional(),
  monetaryRisk: z.enum(['none', 'paper_simulation', 'live_ask_every_time']).default('none'),
  snapshotSha256: z.string().regex(/^[a-f0-9]{64}$/u),
  packageUrl: z.string().url().optional(),
  bundledDir: z.string().min(1).max(240).optional(),
}).strict()

const registryMcpSourceEntrySchema = z.object({
  kind: z.literal('mcp_source'),
  id: z.string().regex(/^[a-z][a-z0-9._-]{0,63}$/u),
  name: z.string().trim().min(1).max(120),
  version: z.string().regex(/^(?:0|[1-9]\d{0,5})(?:\.(?:0|[1-9]\d{0,5})){2}$/u),
  author: z.string().trim().min(1).max(120),
  description: z.string().trim().min(1).max(1024),
  category: z.string().trim().min(1).max(64),
  tags: z.array(z.string().trim().min(1).max(40)).max(16).default([]),
  transport: z.enum(['stdio', 'streamable_http', 'sse']),
  readOnly: z.boolean().default(true),
  egressDomains: z.array(z.string()).default([]),
  declaration: z.record(z.unknown()),
}).strict()

const registrySkillEntrySchema = z.object({
  kind: z.literal('skill'),
  id: z.string().regex(/^[a-z][a-z0-9._-]{0,63}$/u),
  name: z.string().trim().min(1).max(120),
  version: z.string().regex(/^(?:0|[1-9]\d{0,5})(?:\.(?:0|[1-9]\d{0,5})){2}$/u),
  author: z.string().trim().min(1).max(120),
  description: z.string().trim().min(1).max(1024),
  category: z.string().trim().min(1).max(64),
  tags: z.array(z.string().trim().min(1).max(40)).max(16).default([]),
  sha256: z.string().regex(/^[a-f0-9]{64}$/u),
  skillUrl: z.string().url().optional(),
  bundledPath: z.string().min(1).max(240).optional(),
}).strict()

export const registryEntrySchema = z.discriminatedUnion('kind', [
  registryAppEntrySchema,
  registryMcpSourceEntrySchema,
  registrySkillEntrySchema,
])
export type RegistryEntry = z.infer<typeof registryEntrySchema>

const registryPayloadSchema = z.object({
  protocol: z.literal(REGISTRY_PROTOCOL),
  registryId: z.string().regex(/^[a-z][a-z0-9-]{0,39}$/u),
  name: z.string().trim().min(1).max(120),
  description: z.string().trim().min(1).max(512),
  updatedAtIso: z.string().datetime(),
  entries: z.array(registryEntrySchema).max(500),
}).strict()

export type UnsignedRegistryIndex = z.infer<typeof registryPayloadSchema>

export const signedRegistryIndexSchema = registryPayloadSchema.extend({
  publisherKeyId: z.string().regex(/^[a-f0-9]{64}$/u),
  signature: z.string().regex(/^[A-Za-z0-9_-]{86}$/u),
}).strict()

export type SignedRegistryIndex = z.infer<typeof signedRegistryIndexSchema>

function spkiKeyId(key: KeyObject): string {
  return createHash('sha256').update(key.export({ format: 'der', type: 'spki' })).digest('hex')
}

function canonicalSortValue(val: unknown): unknown {
  if (Array.isArray(val)) return val.map(canonicalSortValue)
  if (val && typeof val === 'object') {
    const entries = Object.entries(val as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    return Object.fromEntries(entries.map(([k, v]) => [k, canonicalSortValue(v)]))
  }
  return val
}

function registrySigningBytes(payload: UnsignedRegistryIndex): Buffer {
  const canonical = JSON.stringify(canonicalSortValue(payload))
  return Buffer.from(`${REGISTRY_PROTOCOL}\n${canonical}`, 'utf8')
}

export function signRegistryIndex(unsigned: UnsignedRegistryIndex, privateKeyPemOrPath: string): SignedRegistryIndex {
  const payload = registryPayloadSchema.parse(unsigned)
  const pem = privateKeyPemOrPath.includes('BEGIN PRIVATE KEY')
    ? privateKeyPemOrPath
    : readFileSync(privateKeyPemOrPath, 'utf8')
  const privKey = createPrivateKey(pem)
  if (privKey.asymmetricKeyType !== 'ed25519') {
    throw new Error('Registry signing requires an Ed25519 private key')
  }
  const pubKey = createPublicKey(privKey)
  const signature = sign(null, registrySigningBytes(payload), privKey).toString('base64url')
  return {
    ...payload,
    publisherKeyId: spkiKeyId(pubKey),
    signature,
  }
}

export function verifySignedRegistryIndex(raw: unknown, publicKeyPemOrPath: string): SignedRegistryIndex {
  const parsed = signedRegistryIndexSchema.parse(raw)
  const pem = publicKeyPemOrPath.includes('BEGIN PUBLIC KEY')
    ? publicKeyPemOrPath
    : readFileSync(publicKeyPemOrPath, 'utf8')
  const pubKey = createPublicKey(pem)
  if (pubKey.asymmetricKeyType !== 'ed25519') {
    throw new Error('Registry verification requires an Ed25519 public key')
  }
  const expectedKeyId = spkiKeyId(pubKey)
  if (parsed.publisherKeyId !== expectedKeyId) {
    throw new Error('Registry publisherKeyId mismatch')
  }
  const { publisherKeyId: _k, signature, ...unsigned } = parsed
  const sigBytes = Buffer.from(signature, 'base64url')
  if (sigBytes.toString('base64url') !== signature || !verify(null, registrySigningBytes(unsigned), pubKey, sigBytes)) {
    throw new Error('Invalid registry Ed25519 signature')
  }
  return parsed
}

export function writeSignedRegistryFile(unsigned: UnsignedRegistryIndex, privateKeyPemOrPath: string, outPath: string): SignedRegistryIndex {
  const signed = signRegistryIndex(unsigned, privateKeyPemOrPath)
  writeFileSync(outPath, JSON.stringify(signed, null, 2) + '\n', 'utf8')
  return signed
}

export interface BrowsableRegistryEntry {
  readonly sourceId: string
  readonly registryId: string
  readonly registryName: string
  readonly verified: true
  readonly publisherKeyId: string
  readonly entry: RegistryEntry
}

export interface AppRegistryServiceDeps {
  readonly owner: string
  readonly storage: AppHostStorage
  readonly defaultRegistryPath?: string
  readonly defaultPublicKeyPath?: string
  readonly repoRootDir?: string
  readonly nowMs?: () => number
}

const DEFAULT_REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..')

export class AppRegistryService {
  private readonly deps: AppRegistryServiceDeps
  private readonly repoRoot: string
  private readonly defaultRegistryPath: string
  private readonly defaultPublicKeyPath: string

  constructor(deps: AppRegistryServiceDeps) {
    this.deps = deps
    this.repoRoot = resolve(deps.repoRootDir ?? DEFAULT_REPO_ROOT)
    this.defaultRegistryPath = resolve(deps.defaultRegistryPath ?? join(this.repoRoot, 'apps/registry/registry.json'))
    this.defaultPublicKeyPath = resolve(deps.defaultPublicKeyPath ?? join(this.repoRoot, 'apps/registry/publisher.pub'))
  }

  private now(): number {
    return this.deps.nowMs ? this.deps.nowMs() : Date.now()
  }

  loadBundledDefaultRegistry(): SignedRegistryIndex | null {
    if (!existsSync(this.defaultRegistryPath) || !existsSync(this.defaultPublicKeyPath)) {
      return null
    }
    const raw: unknown = JSON.parse(readFileSync(this.defaultRegistryPath, 'utf8'))
    return verifySignedRegistryIndex(raw, this.defaultPublicKeyPath)
  }

  addRegistrySource(input: {
    readonly registryId?: string
    readonly name: string
    readonly url: string
    readonly publicKeyPem: string
    readonly signedIndex?: SignedRegistryIndex
    readonly allowLocalFile?: boolean
  }) {
    if (!input.allowLocalFile) {
      assertPublicHttps(new URL(input.url))
    }
    const pubKey = createPublicKey(input.publicKeyPem)
    if (pubKey.asymmetricKeyType !== 'ed25519') {
      throw new Error('Registry source requires an Ed25519 public key PEM')
    }
    let cachedCatalogJson: string | null = null
    let fetchedAt: number | null = null
    let effectiveId = input.registryId
    if (input.signedIndex) {
      const verified = verifySignedRegistryIndex(input.signedIndex, input.publicKeyPem)
      cachedCatalogJson = JSON.stringify(verified)
      fetchedAt = this.now()
      effectiveId = effectiveId ?? verified.registryId
    }
    return this.deps.storage.upsertRegistrySource({
      registryId: effectiveId,
      owner: this.deps.owner,
      name: input.name,
      url: input.url,
      publicKeyPem: input.publicKeyPem,
      enabled: true,
      cachedCatalogJson,
      fetchedAt,
      nowMs: this.now(),
    })
  }

  listRegistrySources() {
    const custom = this.deps.storage.listRegistrySources(this.deps.owner)
    const bundled = this.loadBundledDefaultRegistry()
    return {
      bundled: bundled
        ? {
            registryId: bundled.registryId,
            name: bundled.name,
            description: bundled.description,
            publisherKeyId: bundled.publisherKeyId,
            updatedAtIso: bundled.updatedAtIso,
            entryCount: bundled.entries.length,
          }
        : null,
      custom: custom.map((c) => ({
        registryId: c.registryId,
        name: c.name,
        url: c.url,
        enabled: c.enabled,
        fetchedAt: c.fetchedAt,
        updatedAt: c.updatedAt,
      })),
    }
  }

  removeRegistrySource(registryId: string): boolean {
    return this.deps.storage.deleteRegistrySource(this.deps.owner, registryId)
  }

  async refreshRegistrySource(registryId: string, opts: { allowLocalFile?: boolean } = {}): Promise<SignedRegistryIndex> {
    const source = this.deps.storage.getRegistrySource(this.deps.owner, registryId)
    if (!source) throw new Error(`Unknown registry source: '${registryId}'`)
    let rawBytes: Buffer
    if (/^https:\/\//i.test(source.url)) {
      rawBytes = (await publicDownload(new URL(source.url), MAX_REGISTRY_BYTES)).bytes
    } else if (opts.allowLocalFile) {
      rawBytes = readFileSync(resolve(source.url))
      if (rawBytes.length > MAX_REGISTRY_BYTES) throw new Error('Registry file exceeds size limit')
    } else {
      throw new Error('Registry source URL must use public https://')
    }
    const verified = verifySignedRegistryIndex(JSON.parse(rawBytes.toString('utf8')), source.publicKeyPem)
    this.deps.storage.upsertRegistrySource({
      registryId: source.registryId,
      owner: this.deps.owner,
      name: source.name,
      url: source.url,
      publicKeyPem: source.publicKeyPem,
      enabled: source.enabled,
      cachedCatalogJson: JSON.stringify(verified),
      fetchedAt: this.now(),
      nowMs: this.now(),
    })
    return verified
  }

  browse(filter: {
    readonly query?: string
    readonly kind?: 'app' | 'mcp_source' | 'skill'
    readonly category?: string
    readonly tag?: string
    readonly registryId?: string
  } = {}): readonly BrowsableRegistryEntry[] {
    const catalogs: Array<{ sourceId: string; catalog: SignedRegistryIndex }> = []
    const bundled = this.loadBundledDefaultRegistry()
    if (bundled) catalogs.push({ sourceId: bundled.registryId, catalog: bundled })

    for (const src of this.deps.storage.listRegistrySources(this.deps.owner)) {
      if (!src.enabled || !src.cachedCatalogJson) continue
      try {
        const verified = verifySignedRegistryIndex(JSON.parse(src.cachedCatalogJson), src.publicKeyPem)
        catalogs.push({ sourceId: src.registryId, catalog: verified })
      } catch {
        // Ignore corrupted or unverified cached catalog
      }
    }

    const q = filter.query?.trim().toLowerCase() ?? ''
    const results: BrowsableRegistryEntry[] = []

    for (const { sourceId, catalog: cat } of catalogs) {
      if (filter.registryId && cat.registryId !== filter.registryId && sourceId !== filter.registryId) continue
      for (const entry of cat.entries) {
        if (filter.kind && entry.kind !== filter.kind) continue
        if (filter.category && entry.category.toLowerCase() !== filter.category.toLowerCase()) continue
        if (filter.tag && !entry.tags.some((t) => t.toLowerCase() === filter.tag!.toLowerCase())) continue
        if (q) {
          const hay = [entry.id, entry.name, entry.description, entry.author, entry.category, ...entry.tags]
            .join(' ')
            .toLowerCase()
          if (!hay.includes(q)) continue
        }
        results.push({
          sourceId,
          registryId: cat.registryId,
          registryName: cat.name,
          verified: true,
          publisherKeyId: cat.publisherKeyId,
          entry,
        })
      }
    }
    return results
  }

  resolveBundledAppDir(bundledDir: string): string {
    const clean = bundledDir.replace(/^\/+/, '')
    if (clean.includes('..')) throw new Error('Invalid bundledDir path')
    const abs = resolve(this.repoRoot, clean)
    if (!abs.startsWith(this.repoRoot + '/') || !existsSync(abs)) {
      throw new Error(`Bundled app directory not found: ${bundledDir}`)
    }
    return abs
  }
}
