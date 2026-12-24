import { publicDownload } from '../security/public-https.ts'
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, randomUUID, sign, verify, type KeyObject } from 'node:crypto'
import {
  closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readSync, readdirSync, renameSync, rmSync, writeFileSync,
} from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { z } from 'zod'
import type { DirectoryAppManifest } from '../contracts/plan-to-nine.ts'
import { appPermissions } from './scenario-compiler.ts'
import { catalogScenarioSchema, type CatalogScenario } from './scenario-manifest.ts'
import {
  computeSnapshotSha256FromEntries,
  DIRECTORY_APP_MANIFEST_FILE,
  MAX_DIRECTORY_APP_BYTES,
  MAX_DIRECTORY_APP_FILES,
  parseDirectoryAppManifest,
  validateAppDirectory,
} from './directory-app-manifest.ts'
import { lintValidatedAppDirectory, summarizeManifestPermissions, type AppPublishLintDetails } from './app-publish-linter.ts'

const maxBody = 64 * 1024
const maxRelease = 96 * 1024
const name = z.string().regex(/^[a-z][a-z0-9-]{0,39}$/u)
const version = z.string().regex(/^(?:0|[1-9]\d{0,5})(?:\.(?:0|[1-9]\d{0,5})){2}$/u)
const releaseIdentity = z.object({ id:name, version })
const releaseSchema = z.object({
  protocol: z.literal('supamec.release.v1'), kind: z.enum(['app', 'mcp-check']),
  body: z.string().min(1).regex(/^[A-Za-z0-9_-]+$/u), signature: z.string().regex(/^[A-Za-z0-9_-]{86}$/u),
}).strict()
type Release = z.infer<typeof releaseSchema>
const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')
export const keyId = (key: KeyObject) => hash(key.export({ format:'der', type:'spki' }))
const utf8 = (data: Buffer) => new TextDecoder('utf-8',{fatal:true}).decode(data)
const manifestBytes = (app: CatalogScenario) => Buffer.from(JSON.stringify(app))
const message = (kind: Release['kind'], body: string) => Buffer.from('supamec.release.v1\n'+kind+'\n'+body)
const stat = (path: string) => lstatSync(path,{throwIfNoEntry:false})

function boundedFile(path: string, limit: number, secret = false) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const info = fstatSync(fd)
    if (!info.isFile() || info.size < 1 || info.size > limit) throw new Error('Invalid release file size or type')
    if (secret && (info.mode & 0o077) !== 0) throw new Error('Private key must be owner-only')
    const data = Buffer.alloc(info.size + 1)
    let count = 0
    while (count < data.length) {
      const n = readSync(fd, data, count, data.length-count, null)
      if (!n) break
      count += n
    }
    if (count !== info.size) throw new Error('File changed during read')
    return data.subarray(0,count)
  } finally { closeSync(fd) }
}

function publisherKey(path: string) {
  const pem = utf8(boundedFile(path,2048))
  if (!pem.startsWith('-----BEGIN PUBLIC KEY-----')) throw new Error('Expected an Ed25519 public key')
  const key = createPublicKey(pem)
  if (key.asymmetricKeyType !== 'ed25519') throw new Error('Expected an Ed25519 public key')
  return key
}

function createFile(path: string, data: string | Buffer) {
  writeFileSync(path, data, {flag:'wx', mode:0o600, flush:true})
}

export function generateAppKeys(prefix: string) {
  const {privateKey,publicKey} = generateKeyPairSync('ed25519')
  createFile(prefix+'.key',privateKey.export({type:'pkcs8',format:'pem'}))
  try { createFile(prefix+'.pub',publicKey.export({type:'spki',format:'pem'})) }
  catch (error) { rmSync(prefix+'.key'); throw error }
  return {publisher:keyId(publicKey)}
}

function manifest(data: Buffer) {
  const app = catalogScenarioSchema.parse(JSON.parse(utf8(data)))
  version.parse(app.version)
  return app
}

function signed(path: string, keyPath: string, kind: Release['kind']) {
  const data = boundedFile(path,maxBody)
  const app = kind === 'app' ? manifest(data) : undefined
  const payload = app ? manifestBytes(app) : data
  if (payload.length > maxBody) throw new Error('Payload too large')
  const body = payload.toString('base64url')
  const key = createPrivateKey(boundedFile(keyPath,2048,true))
  if (key.asymmetricKeyType !== 'ed25519') throw new Error('Expected an Ed25519 private key')
  const signature = sign(null,message(kind,body),key).toString('base64url')
  const release: Release = {protocol:'supamec.release.v1',kind,body,signature}
  return {release, publicKey:createPublicKey(key), app, payload}
}

function verifyEnvelope(bytes: Buffer, publicKey: KeyObject) {
  const release = releaseSchema.parse(JSON.parse(utf8(bytes)))
  const {kind,body,signature} = release
  const raw = Buffer.from(signature,'base64url')
  if (raw.toString('base64url') !== signature || !verify(null,message(kind,body),publicKey,raw)) {
    throw new Error('Invalid release signature')
  }
  const payload = Buffer.from(body,'base64url')
  if (payload.length > maxBody || payload.toString('base64url') !== body) throw new Error('Invalid release body')
  return {release, publicKey, payload}
}

function inspect({release, publicKey, payload}: ReturnType<typeof verifyEnvelope>) {
  const app = release.kind === 'app' ? manifest(payload) : undefined
  if (app && !manifestBytes(app).equals(payload)) throw new Error('Noncanonical manifest')
  return {release, publicKey, app, payload}
}
type Verified = ReturnType<typeof inspect>

function describe({release,publicKey,app,payload}: Verified) {
  return {kind:release.kind, publisher:keyId(publicKey), digest:hash(payload),
    ...(app ? {id:app.id, version:app.version, author:app.author, permissions:appPermissions(app)} : {})}
}

export function packApp(path: string, keyPath: string, output: string, kind: Release['kind'] = 'app') {
  const result = signed(path,keyPath,kind)
  createFile(output,JSON.stringify(result.release))
  return describe(result)
}

const remote = (source: string) => /^[a-z][a-z+.-]*:/iu.test(source)

async function load(source: string, publicPath: string) {
  const key = publisherKey(publicPath)
  const bytes = remote(source) ? (await publicDownload(new URL(source), maxRelease)).bytes : boundedFile(source,maxRelease)
  return inspect(verifyEnvelope(bytes,key))
}

export async function verifyAppRelease(source: string, publicPath: string) {
  return describe(await load(source,publicPath))
}

export function approvedAdapter(path: string, publicPath: string, approvedDigest: string) {
  const result = verifyEnvelope(boundedFile(path,maxRelease),publisherKey(publicPath))
  if (result.release.kind !== 'mcp-check' || hash(result.payload) !== approvedDigest) throw new Error('Expected approved adapter digest')
  return result.payload
}

function directory(path: string) {
  if (!stat(path)) mkdirSync(path,{mode:0o700})
  if (!lstatSync(path).isDirectory()) throw new Error('Unsafe release directory')
  return path
}

function replace(path: string, data: Buffer | string) {
  if (stat(path) && !lstatSync(path).isFile()) throw new Error('Unsafe destination')
  const temp = path+'.'+randomUUID()
  try { createFile(temp,data); renameSync(temp,path) }
  finally { rmSync(temp,{force:true}) }
}

function locked<T>(root: string, id: string, work:(dir:string)=>T): T {
  const dir = directory(join(root,name.parse(id)))
  const lock = join(dir,'.publishing')
  mkdirSync(lock,{mode:0o700})
  try { return work(dir) } finally { rmSync(lock,{recursive:true}) }
}

function compare(a: string, b: string) {
  const parts = b.split('.').map(Number)
  for (const [i,n] of a.split('.').map(Number).entries()) {
    if (n !== parts[i]) return n-parts[i]!
  }
  return 0
}

// Signed history pins versions even after a protocol retires. Rollback still needs a current manifest.
function cached(dir: string, id: string, v: string, key: KeyObject) {
  const result = verifyEnvelope(boundedFile(join(dir,version.parse(v)+'.json'),maxRelease),key)
  if (result.release.kind !== 'app') throw new Error('Release identity mismatch')
  const entry = releaseIdentity.parse(JSON.parse(utf8(result.payload)))
  if (entry.id !== id || entry.version !== v) throw new Error('Release identity mismatch')
  return result
}

// The first publication pins the local trust anchor. A version is immutable,
// including after an explicit rollback. Only newer releases can advance the high-water mark.
function remember(dir: string, result: Verified) {
  const {app, publicKey} = result
  if (!app) throw new Error('Expected a catalog scenario release')
  const pub = join(dir,'publisher.pub')
  if (!stat(pub)) {
    if (readdirSync(dir).some(f=>f!=='.publishing')) throw new Error('Missing publisher pin')
    createFile(pub,publicKey.export({type:'spki',format:'pem'}))
  }
  if (!publisherKey(pub).equals(publicKey)) throw new Error('Publisher mismatch')
  const latest = readdirSync(dir).filter(f=>version.safeParse(f.slice(0,-5)).success && f.endsWith('.json'))
    .map(f=>f.slice(0,-5)).sort(compare).at(-1)
  if (latest) {
    const previous = cached(dir,app.id,latest,publicKey)
    if (compare(latest,app.version)>0) throw new Error('Older version rejected. Use explicit rollback.')
    if (latest === app.version) {
      if (!previous.payload.equals(result.payload)) throw new Error('Version already published with a different digest')
      return
    }
  }
  replace(join(dir,app.version+'.json'),JSON.stringify(result.release))
}

export function publishApp(path: string, keyPath: string, repository: string) {
  const result = signed(path,keyPath,'app')
  return locked(directory(resolve(repository)),result.app!.id,dir=>{
    remember(dir,result)
    replace(join(dir,'latest.json'),JSON.stringify(result.release))
    return describe(result)
  })
}

// Local unsigned manifests remain proposals. Managed candidates must still
// correspond byte for byte to an independently verified release in the cache.
export function catalogPublisher(catalogDir: string, app: CatalogScenario) {
  return pinnedPublisher(catalogDir,app,manifestBytes(app))
}

function pinnedPublisher(catalogDir: string, app: z.infer<typeof releaseIdentity>, payload: Buffer) {
  const root = join(dirname(catalogDir),'releases')
  if (!stat(root)) return undefined
  if (!lstatSync(root).isDirectory()) throw new Error('Unsafe release directory')
  const dir = join(root,name.parse(app.id))
  if (!stat(dir)) return undefined
  if (!lstatSync(dir).isDirectory()) throw new Error('Unsafe release directory')
  const key = publisherKey(join(dir,'publisher.pub'))
  if (!cached(dir,app.id,app.version,key).payload.equals(payload)) throw new Error('Modified release')
  return keyId(key)
}

function staging(stateDir: string, id: string) {
  name.parse(id)
  if (stat(resolve(import.meta.dirname,'../../apps/catalog',id+'.json'))) throw new Error('Bundled application id is reserved')
  const root = directory(join(directory(resolve(stateDir)),'apps'))
  const catalog = directory(join(root,'catalog'))
  const path = join(catalog,id+'.json')
  const releases = directory(join(root,'releases'))
  if (!stat(path)) return {path,releases,existing:null}
  const bytes = boundedFile(path,maxBody)
  const existing = releaseIdentity.parse(JSON.parse(utf8(bytes)))
  if (existing.id !== id || !pinnedPublisher(catalog,existing,bytes)) throw new Error('Existing local catalog entry is unmanaged')
  return {path,releases,existing}
}

export async function syncApp(stateDir: string, source: string, publicPath: string, expectedId?: string) {
  if (remote(source) && !expectedId) throw new Error('Remote sync requires an application id')
  const result = await load(source,publicPath)
  if (!result.app || (expectedId && expectedId !== result.app.id)) throw new Error('Unexpected application identity')
  const {path,releases} = staging(stateDir,result.app.id)
  return locked(releases,result.app.id,dir=>{
    remember(dir,result)
    replace(path,result.payload)
    return describe(result)
  })
}

export function rollbackApp(stateDir: string, id: string, target: string, publicPath: string) {
  const key = publisherKey(publicPath)
  const {path,releases,existing} = staging(stateDir,id)
  if (!existing || compare(version.parse(target),existing.version)>=0) throw new Error('Expected a previous version')
  return locked(releases,id,dir=>{
    if (!publisherKey(join(dir,'publisher.pub')).equals(key)) throw new Error('Publisher mismatch')
    const result = inspect(cached(dir,id,target,key))
    replace(path,result.payload)
    return describe(result)
  })
}

// ============================================================================
// SupaMec Directory App v2 Signed Package Archive (.supamecpkg / supamec.pkg.v2)
// ============================================================================

export const PACKAGE_V2_PROTOCOL = 'supamec.pkg.v2' as const
const MAX_PACKAGE_V2_BYTES = 2 * 1024 * 1024 // Base64 envelope overhead over <= 1 MiB directory budget

const packageV2FileSchema = z.object({
  path: z.string().min(1).max(240),
  sha256: z.string().regex(/^[a-f0-9]{64}$/u),
  contentBase64: z.string(),
}).strict()

export const signedAppPackageV2Schema = z.object({
  protocol: z.literal(PACKAGE_V2_PROTOCOL),
  id: name,
  version,
  snapshotSha256: z.string().regex(/^[a-f0-9]{64}$/u),
  manifest: z.record(z.unknown()),
  files: z.array(packageV2FileSchema).min(1).max(MAX_DIRECTORY_APP_FILES),
  publisherKeyId: z.string().regex(/^[a-f0-9]{64}$/u),
  publisherPublicKeyPem: z.string().min(1).max(2048),
  createdAtIso: z.string().datetime(),
  signature: z.string().regex(/^[A-Za-z0-9_-]{86}$/u),
}).strict()

export type SignedAppPackageV2 = z.infer<typeof signedAppPackageV2Schema>

function packageV2SigningPayload(id: string, ver: string, snapshotSha256: string): Buffer {
  return Buffer.from(`${PACKAGE_V2_PROTOCOL}\n${id}\n${ver}\n${snapshotSha256}`, 'utf8')
}

function loadPrivateKeyFlexible(keyPemOrPath: string): KeyObject {
  const bytes = keyPemOrPath.includes('BEGIN PRIVATE KEY')
    ? Buffer.from(keyPemOrPath, 'utf8')
    : boundedFile(keyPemOrPath, 2048, true)
  const key = createPrivateKey(bytes)
  if (key.asymmetricKeyType !== 'ed25519') throw new Error('Expected an Ed25519 private key')
  return key
}

/** Strictly parses an inline Ed25519 public key PEM — NEVER touches the filesystem. */
function loadInlinePublicKeyPem(pem: string): KeyObject {
  const trimmed = pem.trim()
  if (!trimmed.startsWith('-----BEGIN PUBLIC KEY-----') || !trimmed.includes('-----END PUBLIC KEY-----')) {
    throw new Error('Expected an inline Ed25519 public key PEM')
  }
  const key = createPublicKey(trimmed)
  if (key.asymmetricKeyType !== 'ed25519') throw new Error('Expected an Ed25519 public key')
  return key
}

function loadPublicKeyFlexible(pubPemOrPath: string): KeyObject {
  const pem = pubPemOrPath.includes('BEGIN PUBLIC KEY')
    ? pubPemOrPath
    : utf8(boundedFile(pubPemOrPath, 2048))
  return loadInlinePublicKeyPem(pem)
}

export interface ExportAppBundleResult {
  readonly protocol: typeof PACKAGE_V2_PROTOCOL
  readonly id: string
  readonly version: string
  readonly snapshotSha256: string
  readonly publisherKeyId: string
  readonly signature: string
  readonly outputPath?: string
  readonly byteSize: number
  readonly audit: AppPublishLintDetails
  readonly bundle: SignedAppPackageV2
}

/**
 * One-click export creating a signed `.supamecpkg` archive (`Ed25519`).
 * Automatically runs `lintAppForPublish` before signing and rejects bundles with security violations.
 */
export function exportAppBundle(input: {
  readonly appDir: string
  readonly privateKeyPemOrPath: string
  readonly outputPath?: string
  readonly createdAtIso?: string
  readonly allowLintFailureForTest?: boolean
}): ExportAppBundleResult {
  const validated = validateAppDirectory(input.appDir)
  const audit = lintValidatedAppDirectory(validated)
  if (!audit.passed && !input.allowLintFailureForTest) {
    const reasons = [
      ...audit.embeddedSecretFindings,
      ...audit.undeclaredEgressFindings,
      ...audit.undeclaredPermissionFindings,
    ]
    throw new Error(`Pre-publish security check failed: ${reasons.join('; ')}`)
  }

  const privKey = loadPrivateKeyFlexible(input.privateKeyPemOrPath)
  const pubKey = createPublicKey(privKey)
  const publisherPublicKeyPem = pubKey.export({ type: 'spki', format: 'pem' }).toString()
  const publisherKeyId = keyId(pubKey)

  const signedManifest: DirectoryAppManifest = {
    ...validated.manifest,
    provenance: 'signed_package',
  }

  const files = validated.files.map((f) => ({
    path: f.relativePath,
    sha256: f.sha256,
    contentBase64: f.bytes.toString('base64'),
  }))

  const signingBytes = packageV2SigningPayload(signedManifest.id, signedManifest.version, validated.snapshotSha256)
  const signature = sign(null, signingBytes, privKey).toString('base64url')

  const bundle: SignedAppPackageV2 = {
    protocol: PACKAGE_V2_PROTOCOL,
    id: signedManifest.id,
    version: signedManifest.version,
    snapshotSha256: validated.snapshotSha256,
    manifest: signedManifest as unknown as Record<string, unknown>,
    files,
    publisherKeyId,
    publisherPublicKeyPem,
    createdAtIso: input.createdAtIso ?? new Date().toISOString(),
    signature,
  }

  const serialized = JSON.stringify(bundle)
  const byteSize = Buffer.byteLength(serialized, 'utf8')
  if (byteSize > MAX_PACKAGE_V2_BYTES) {
    throw new Error(`Signed package exceeds maximum envelope size (${MAX_PACKAGE_V2_BYTES} bytes)`)
  }
  if (input.outputPath) {
    mkdirSync(dirname(resolve(input.outputPath)), { recursive: true, mode: 0o700 })
    replace(resolve(input.outputPath), serialized)
  }

  return {
    protocol: PACKAGE_V2_PROTOCOL,
    id: bundle.id,
    version: bundle.version,
    snapshotSha256: bundle.snapshotSha256,
    publisherKeyId,
    signature,
    ...(input.outputPath ? { outputPath: resolve(input.outputPath) } : {}),
    byteSize,
    audit,
    bundle,
  }
}

export interface VerifiedAppBundle {
  readonly bundle: SignedAppPackageV2
  readonly manifest: DirectoryAppManifest
  readonly snapshotSha256: string
  readonly publisherKeyId: string
  readonly trustedByPinnedKey: boolean
  readonly permissionsSummary: readonly string[]
  readonly totalBytes: number
  readonly files: ReadonlyArray<{ readonly relativePath: string; readonly sha256: string; readonly bytes: Buffer }>
}

export function verifyAppBundleBuffer(
  rawBytes: Buffer | string,
  trustedPublicKeyPemOrPath?: string,
  opts: { readonly allowKeyFilePath?: boolean } = {},
): VerifiedAppBundle {
  const buf = typeof rawBytes === 'string' ? Buffer.from(rawBytes, 'utf8') : rawBytes
  if (buf.length < 2 || buf.length > MAX_PACKAGE_V2_BYTES) {
    throw new Error('Invalid .supamecpkg bundle size')
  }
  const bundle = signedAppPackageV2Schema.parse(JSON.parse(utf8(buf)))
  // Security: NEVER load attacker-controlled bundle fields from the local filesystem.
  const embeddedKey = loadInlinePublicKeyPem(bundle.publisherPublicKeyPem)
  const embeddedKeyId = keyId(embeddedKey)
  if (embeddedKeyId !== bundle.publisherKeyId) {
    throw new Error('Package publisherKeyId does not match embedded public key')
  }

  let verifyKey = embeddedKey
  let trustedByPinnedKey = false
  if (trustedPublicKeyPemOrPath) {
    const pinnedKey = opts.allowKeyFilePath
      ? loadPublicKeyFlexible(trustedPublicKeyPemOrPath)
      : loadInlinePublicKeyPem(trustedPublicKeyPemOrPath)
    if (!pinnedKey.equals(embeddedKey)) {
      throw new Error('Package publisher key does not match trusted public key')
    }
    verifyKey = pinnedKey
    trustedByPinnedKey = true
  }

  const sigBytes = Buffer.from(bundle.signature, 'base64url')
  const payload = packageV2SigningPayload(bundle.id, bundle.version, bundle.snapshotSha256)
  if (sigBytes.toString('base64url') !== bundle.signature || !verify(null, payload, verifyKey, sigBytes)) {
    throw new Error('Invalid .supamecpkg Ed25519 signature')
  }

  // Reconstruct and verify every file hash + overall snapshotSha256 + path safety!
  const seenPaths = new Set<string>()
  let totalBytes = 0
  const decodedFiles: Array<{ relativePath: string; sha256: string; bytes: Buffer }> = []
  let appJsonBytes: Buffer | null = null

  for (const file of bundle.files) {
    const clean = file.path.replace(/\\/g, '/')
    if (
      clean.startsWith('/') || clean.startsWith('.') || clean.includes('/.')
      || clean.includes('..') || clean.includes('node_modules')
      || seenPaths.has(clean)
    ) {
      throw new Error(`Unsafe or duplicate path in .supamecpkg: '${file.path}'`)
    }
    seenPaths.add(clean)
    const bytes = Buffer.from(file.contentBase64, 'base64')
    totalBytes += bytes.length
    if (totalBytes > MAX_DIRECTORY_APP_BYTES) {
      throw new Error('Extracted .supamecpkg exceeds 1 MiB zero-npm size budget')
    }
    const actualHash = hash(bytes)
    if (actualHash !== file.sha256) {
      throw new Error(`Package file integrity mismatch for '${clean}'`)
    }
    if (clean === DIRECTORY_APP_MANIFEST_FILE) {
      appJsonBytes = bytes
    }
    decodedFiles.push({ relativePath: clean, sha256: actualHash, bytes })
  }

  const computedSnapshot = computeSnapshotSha256FromEntries(decodedFiles)
  if (computedSnapshot !== bundle.snapshotSha256) {
    throw new Error('Package snapshot SHA-256 integrity mismatch')
  }
  if (!appJsonBytes) {
    throw new Error(`Package is missing ${DIRECTORY_APP_MANIFEST_FILE}`)
  }

  const manifestFromFile = parseDirectoryAppManifest(JSON.parse(utf8(appJsonBytes)))
  const manifestFromHeader = parseDirectoryAppManifest(bundle.manifest)
  if (
    manifestFromFile.id !== bundle.id
    || manifestFromFile.version !== bundle.version
    || manifestFromHeader.id !== bundle.id
    || manifestFromHeader.version !== bundle.version
  ) {
    throw new Error('Package manifest identity mismatch')
  }

  const normalizedManifest: DirectoryAppManifest = { ...manifestFromFile, provenance: 'signed_package' }
  for (const tab of normalizedManifest.tabs) {
    if (!seenPaths.has(tab.entryPath)) {
      throw new Error(`Package missing declared tab entry '${tab.entryPath}'`)
    }
  }
  if (normalizedManifest.workerEntryPath && !seenPaths.has(normalizedManifest.workerEntryPath)) {
    throw new Error(`Package missing declared workerEntryPath '${normalizedManifest.workerEntryPath}'`)
  }

  return {
    bundle,
    manifest: normalizedManifest,
    snapshotSha256: computedSnapshot,
    publisherKeyId: embeddedKeyId,
    trustedByPinnedKey,
    permissionsSummary: summarizeManifestPermissions(normalizedManifest),
    totalBytes,
    files: decodedFiles,
  }
}

export async function loadAndVerifyAppBundle(
  source: string | Buffer,
  trustedPublicKeyPemOrPath?: string,
  opts: { readonly allowLocalFile?: boolean; readonly allowKeyFilePath?: boolean } = {},
): Promise<VerifiedAppBundle> {
  const allowLocalFile = opts.allowLocalFile ?? true
  // Security (M1): default allowKeyFilePath to FALSE so callers cannot accidentally load local key paths!
  const allowKeyFilePath = opts.allowKeyFilePath ?? false
  if (Buffer.isBuffer(source)) {
    return verifyAppBundleBuffer(source, trustedPublicKeyPemOrPath, { allowKeyFilePath })
  }
  if (!remote(source) && !allowLocalFile) {
    throw new Error('Local package file paths are not allowed in this context')
  }
  const bytes = remote(source)
    ? (await publicDownload(new URL(source), MAX_PACKAGE_V2_BYTES)).bytes
    : boundedFile(source, MAX_PACKAGE_V2_BYTES)
  return verifyAppBundleBuffer(bytes, trustedPublicKeyPemOrPath, { allowKeyFilePath })
}

/** Extracts, validates, and security-lints a verified bundle into a fresh temp directory under `parentDir`. */
export function extractVerifiedBundleToTempDir(verified: VerifiedAppBundle, parentDir: string): string {
  const parent = resolve(parentDir)
  mkdirSync(parent, { recursive: true, mode: 0o700 })
  const tempDir = join(parent, `.pkg-extract-${verified.manifest.id}-${randomUUID()}`)
  mkdirSync(tempDir, { recursive: true, mode: 0o700 })
  try {
    for (const file of verified.files) {
      const outPath = resolve(tempDir, file.relativePath)
      if (!outPath.startsWith(tempDir + '/')) throw new Error(`Unsafe extraction path: ${file.relativePath}`)
      mkdirSync(dirname(outPath), { recursive: true, mode: 0o700 })
      writeFileSync(outPath, file.bytes, { flag: 'wx', mode: 0o600 })
    }
    const check = validateAppDirectory(tempDir)
    if (check.snapshotSha256 !== verified.snapshotSha256) {
      throw new Error('Extracted directory digest mismatch')
    }
    const lint = lintValidatedAppDirectory(check)
    if (!lint.passed) {
      const issues = [
        ...lint.embeddedSecretFindings,
        ...lint.undeclaredEgressFindings,
        ...lint.undeclaredPermissionFindings,
      ]
      throw new Error(`Refusing to install package failing security lint: ${issues.join('; ')}`)
    }
    return tempDir
  } catch (err) {
    rmSync(tempDir, { recursive: true, force: true })
    throw err
  }
}

export function extractVerifiedBundleToDir(verified: VerifiedAppBundle, targetDir: string): string {
  const dest = resolve(targetDir)
  const parent = dirname(dest)
  const tempDir = extractVerifiedBundleToTempDir(verified, parent)
  const backupDir = `${dest}.bak-${randomUUID()}`
  const hadExisting = existsSync(dest)
  try {
    if (hadExisting) renameSync(dest, backupDir)
    renameSync(tempDir, dest)
    if (hadExisting) rmSync(backupDir, { recursive: true, force: true })
    return dest
  } catch (err) {
    rmSync(tempDir, { recursive: true, force: true })
    if (hadExisting && existsSync(backupDir) && !existsSync(dest)) {
      renameSync(backupDir, dest)
    }
    throw err
  }
}

