import { publicDownload } from '../security/public-https.ts'
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, randomUUID, sign, verify, type KeyObject } from 'node:crypto'
import {
  closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readSync, renameSync, rmSync, writeFileSync,
} from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { z } from 'zod'
import type { DirectoryAppManifest } from '../contracts/plan-to-nine.ts'
import {
  computeSnapshotSha256FromEntries,
  DIRECTORY_APP_MANIFEST_FILE,
  MAX_DIRECTORY_APP_BYTES,
  MAX_DIRECTORY_APP_FILES,
  parseDirectoryAppManifest,
  validateAppDirectory,
} from './directory-app-manifest.ts'
import { lintValidatedAppDirectory, summarizeManifestPermissions, type AppPublishLintDetails } from './app-publish-linter.ts'

const name = z.string().regex(/^[a-z][a-z0-9-]{0,39}$/u)
const version = z.string().regex(/^(?:0|[1-9]\d{0,5})(?:\.(?:0|[1-9]\d{0,5})){2}$/u)
const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')
export const keyId = (key: KeyObject) => hash(key.export({ format:'der', type:'spki' }))
const utf8 = (data: Buffer) => new TextDecoder('utf-8',{fatal:true}).decode(data)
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

const remote = (source: string) => /^[a-z][a-z+.-]*:/iu.test(source)

function replace(path: string, data: Buffer | string) {
  if (stat(path) && !lstatSync(path).isFile()) throw new Error('Unsafe destination')
  const temp = path+'.'+randomUUID()
  try { createFile(temp,data); renameSync(temp,path) }
  finally { rmSync(temp,{force:true}) }
}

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

