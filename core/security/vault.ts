import { execFileSync } from 'node:child_process'
import { createCipheriv, createDecipheriv, createHash, randomBytes, scryptSync } from 'node:crypto'
import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

export const DEFAULT_VAULT_KEYCHAIN_SERVICE = 'com.supamec.vault'

export interface SecretVault {
  getSecret(key: string): string | null
  setSecret(key: string, value: string): void
  deleteSecret(key: string): boolean
  hasSecret(key: string): boolean
}

export interface LegacyVaultMigrationResult {
  migratedCount: number
  migratedKeys: string[]
  deleted: boolean
}

export interface KeychainCommandRunner {
  run(args: readonly string[], input?: string): { status: number; stdout: string; stderr: string }
}

function defaultKeychainRunner(): KeychainCommandRunner {
  return {
    run(args, input) {
      try {
        const stdout = execFileSync('/usr/bin/security', [...args], {
          input,
          encoding: 'utf8',
          stdio: ['pipe', 'pipe', 'pipe'],
        })
        return { status: 0, stdout: stdout ?? '', stderr: '' }
      } catch (err) {
        const e = err as { status?: number; stdout?: Buffer | string; stderr?: Buffer | string; message?: string }
        return {
          status: typeof e.status === 'number' ? e.status : 1,
          stdout: typeof e.stdout === 'string' ? e.stdout : (e.stdout?.toString('utf8') ?? ''),
          stderr: typeof e.stderr === 'string' ? e.stderr : (e.stderr?.toString('utf8') ?? e.message ?? ''),
        }
      }
    },
  }
}

function validateVaultKey(key: string): string {
  const trimmed = key.trim()
  if (!trimmed || /[\r\n\0]/.test(trimmed)) {
    throw new Error('Invalid vault secret key')
  }
  return trimmed
}

export function maskSecretValue(raw: string, prefix = 'vk'): string {
  const trimmed = raw.trim()
  const tail = trimmed.length >= 4 ? trimmed.slice(-4) : '••••'
  return `${prefix}_••••••••••${tail}`
}

export class InMemoryTestVault implements SecretVault {
  private readonly secrets = new Map<string, string>()

  getSecret(key: string): string | null {
    const normalized = validateVaultKey(key)
    return this.secrets.get(normalized) ?? null
  }

  setSecret(key: string, value: string): void {
    const normalized = validateVaultKey(key)
    if (value.length === 0) {
      throw new Error('Vault secret value must not be empty')
    }
    this.secrets.set(normalized, value)
  }

  deleteSecret(key: string): boolean {
    const normalized = validateVaultKey(key)
    return this.secrets.delete(normalized)
  }

  hasSecret(key: string): boolean {
    const normalized = validateVaultKey(key)
    return this.secrets.has(normalized)
  }

  listKeys(): string[] {
    return [...this.secrets.keys()].sort()
  }

  clear(): void {
    this.secrets.clear()
  }
}

export class MacKeychainVault implements SecretVault {
  private readonly service: string
  private readonly runner: KeychainCommandRunner

  constructor(opts: { service?: string; runner?: KeychainCommandRunner } = {}) {
    this.service = opts.service?.trim() || DEFAULT_VAULT_KEYCHAIN_SERVICE
    this.runner = opts.runner ?? defaultKeychainRunner()
  }

  getSecret(key: string): string | null {
    const account = validateVaultKey(key)
    const res = this.runner.run(['find-generic-password', '-a', account, '-s', this.service, '-w'])
    if (res.status !== 0) {
      return null
    }
    return res.stdout.replace(/\r?\n$/, '')
  }

  setSecret(key: string, value: string): void {
    const account = validateVaultKey(key)
    if (value.length === 0) {
      throw new Error('Vault secret value must not be empty')
    }
    const hexValue = Buffer.from(value, 'utf8').toString('hex')
    // Pass command via `security -i` stdin with hex encoding (`-X`) so plaintext never appears in argv or ps.
    const escapedAccount = account.replace(/\\/g, '\\\\').replace(/"/g, '\\"')
    const escapedService = this.service.replace(/\\/g, '\\\\').replace(/"/g, '\\"')
    const script = `add-generic-password -U -a "${escapedAccount}" -s "${escapedService}" -X ${hexValue}\n`
    const res = this.runner.run(['-i'], script)
    if (res.status !== 0) {
      throw new Error(`Keychain setSecret failed (exit ${res.status}): ${res.stderr.trim() || 'unknown error'}`)
    }
  }

  deleteSecret(key: string): boolean {
    const account = validateVaultKey(key)
    const res = this.runner.run(['delete-generic-password', '-a', account, '-s', this.service])
    return res.status === 0
  }

  hasSecret(key: string): boolean {
    const account = validateVaultKey(key)
    const res = this.runner.run(['find-generic-password', '-a', account, '-s', this.service])
    return res.status === 0
  }
}

export function secureWipeAndUnlink(filePath: string): boolean {
  if (!existsSync(filePath)) return false
  const st = statSync(filePath)
  if (!st.isFile()) return false
  try {
    chmodSync(filePath, 0o600)
  } catch {
    // best-effort chmod before wipe
  }
  const wipeLen = Math.max(st.size, 64)
  let fd: number | null = null
  try {
    fd = openSync(filePath, 'r+')
    const zeros = Buffer.alloc(wipeLen, 0)
    writeSync(fd, zeros, 0, zeros.length, 0)
    fsyncSync(fd)
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd)
      } catch {
        // ignore close errors
      }
    }
  }
  unlinkSync(filePath)
  return true
}

export function migrateLegacySecretsFile(
  filePath: string,
  vault: SecretVault,
): LegacyVaultMigrationResult {
  if (!existsSync(filePath)) {
    return { migratedCount: 0, migratedKeys: [], deleted: false }
  }
  const raw = readFileSync(filePath, 'utf8')
  const parsed = JSON.parse(raw) as unknown
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Invalid legacy vault secrets format at ${filePath}`)
  }
  const migratedKeys: string[] = []
  for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
    if (typeof v === 'string' && v.length > 0) {
      vault.setSecret(k, v)
      migratedKeys.push(k)
    }
  }
  const deleted = secureWipeAndUnlink(filePath)
  return {
    migratedCount: migratedKeys.length,
    migratedKeys,
    deleted,
  }
}

export const VAULT_KEY_API_TOKEN = 'supamec/api-token'
export const VAULT_KEY_GATEWAY_API_KEY = 'supamec/gateway-api-key'
export const VAULT_KEY_MODELHUB_BRIDGE_KEY = 'supamec/modelhub-bridge-api-key'

export class LinuxSecretToolVault implements SecretVault {
  private readonly service: string
  private readonly runner: KeychainCommandRunner

  constructor(opts: { service?: string; runner?: KeychainCommandRunner } = {}) {
    this.service = opts.service?.trim() || DEFAULT_VAULT_KEYCHAIN_SERVICE
    this.runner = opts.runner ?? {
      run(args, input) {
        try {
          const stdout = execFileSync('secret-tool', [...args], {
            input,
            encoding: 'utf8',
            stdio: ['pipe', 'pipe', 'pipe'],
          })
          return { status: 0, stdout: stdout ?? '', stderr: '' }
        } catch (err) {
          const e = err as { status?: number; stdout?: Buffer | string; stderr?: Buffer | string; message?: string }
          return {
            status: typeof e.status === 'number' ? e.status : 1,
            stdout: typeof e.stdout === 'string' ? e.stdout : (e.stdout?.toString('utf8') ?? ''),
            stderr: typeof e.stderr === 'string' ? e.stderr : (e.stderr?.toString('utf8') ?? e.message ?? ''),
          }
        }
      },
    }
  }

  getSecret(key: string): string | null {
    const account = validateVaultKey(key)
    const res = this.runner.run(['lookup', 'service', this.service, 'account', account])
    if (res.status !== 0) return null
    return res.stdout.replace(/\r?\n$/, '')
  }

  setSecret(key: string, value: string): void {
    const account = validateVaultKey(key)
    if (value.length === 0) throw new Error('Vault secret value must not be empty')
    const res = this.runner.run(
      ['store', `--label=${this.service}:${account}`, 'service', this.service, 'account', account],
      value,
    )
    if (res.status !== 0) {
      throw new Error(`libsecret setSecret failed (exit ${res.status}): ${res.stderr.trim() || 'unknown error'}`)
    }
  }

  deleteSecret(key: string): boolean {
    const account = validateVaultKey(key)
    const res = this.runner.run(['clear', 'service', this.service, 'account', account])
    return res.status === 0
  }

  hasSecret(key: string): boolean {
    return this.getSecret(key) !== null
  }
}

export interface HeadlessFileVaultOptions {
  filePath: string
  keyFilePath?: string
  masterKey?: string | Buffer
  passphrase?: string
  keyring?: SecretVault
  keyringSecretName?: string
}

interface EncryptedVaultEnvelope {
  version: 1 | 2
  alg: 'aes-256-gcm'
  kdf?: 'scrypt'
  salt?: string
  iv: string
  tag: string
  ciphertext: string
}

function writePrivateFileAtomic(filePath: string, content: string | Buffer, mode = 0o600): void {
  const abs = resolve(filePath)
  const dir = dirname(abs)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  try {
    chmodSync(dir, 0o700)
  } catch {
    // best-effort directory permission hardening
  }
  const tmpPath = join(dir, `.tmp-${process.pid}-${randomBytes(8).toString('hex')}`)
  writeFileSync(tmpPath, content, { mode })
  try {
    chmodSync(tmpPath, mode)
  } catch {
    // best-effort file permission hardening
  }
  renameSync(tmpPath, abs)
  try {
    chmodSync(abs, mode)
  } catch {
    // best-effort file permission hardening
  }
}

/**
 * Deterministic 0600 AES-256-GCM encrypted file vault.
 * P0-12: Plaintext `.key` files beside ciphertext are strictly disabled.
 * Requires explicit `masterKey`, `passphrase` / `SUPAMEC_VAULT_PASSPHRASE` (scrypt KDF),
 * or an OS Keychain / libsecret keyring adapter; fails closed otherwise.
 */
export class HeadlessFileVault implements SecretVault {
  readonly filePath: string
  readonly keyFilePath: string
  private readonly explicitMasterKey: Buffer | null
  private readonly explicitPassphrase: string | null
  private readonly keyring: SecretVault | null
  private readonly keyringSecretName: string

  constructor(opts: HeadlessFileVaultOptions) {
    this.filePath = resolve(opts.filePath)
    this.keyFilePath = resolve(opts.keyFilePath ?? `${this.filePath}.key`)
    if (opts.masterKey !== undefined) {
      const raw = typeof opts.masterKey === 'string' ? Buffer.from(opts.masterKey, 'utf8') : opts.masterKey
      if (raw.length === 0) {
        throw new Error('HeadlessFileVault masterKey must not be empty')
      }
      this.explicitMasterKey = createHash('sha256').update(raw).digest()
    } else {
      this.explicitMasterKey = null
    }
    if (opts.passphrase !== undefined) {
      const trimmed = opts.passphrase.trim()
      if (!trimmed) {
        throw new Error('HeadlessFileVault passphrase must not be empty')
      }
      this.explicitPassphrase = trimmed
    } else {
      this.explicitPassphrase = null
    }
    this.keyring = opts.keyring ?? null
    this.keyringSecretName = opts.keyringSecretName?.trim() || 'supamec/vault-master-key'
  }

  private resolvePassphrase(): string | null {
    if (this.explicitPassphrase) return this.explicitPassphrase
    const envPass = process.env.SUPAMEC_VAULT_PASSPHRASE?.trim()
    return envPass && envPass.length > 0 ? envPass : null
  }

  private resolveKey(
    createIfMissing: boolean,
    existingSalt?: Buffer,
  ): { key: Buffer; kdf?: 'scrypt'; salt?: Buffer } {
    if (this.explicitMasterKey) {
      return { key: this.explicitMasterKey }
    }
    const passphrase = this.resolvePassphrase()
    if (passphrase) {
      const salt = existingSalt ?? randomBytes(16)
      const key = scryptSync(passphrase, salt, 32, { N: 16384, r: 8, p: 1 })
      return { key, kdf: 'scrypt', salt }
    }
    if (this.keyring) {
      const existing = this.keyring.getSecret(this.keyringSecretName)
      if (existing) {
        const buf = Buffer.from(existing.trim(), 'hex')
        if (buf.length !== 32) {
          throw new Error('Invalid master key stored in OS keyring')
        }
        return { key: buf }
      }
      if (createIfMissing) {
        const generated = randomBytes(32)
        this.keyring.setSecret(this.keyringSecretName, generated.toString('hex'))
        return { key: generated }
      }
      throw new Error('Missing vault master key in OS keyring')
    }
    throw new Error(
      'HeadlessFileVault requires masterKey, SUPAMEC_VAULT_PASSPHRASE, or OS keyring; plaintext .key files are disabled',
    )
  }

  private readEnvelope(): { map: Record<string, string>; salt?: Buffer } {
    if (!existsSync(this.filePath)) {
      return { map: {} }
    }
    const raw = readFileSync(this.filePath, 'utf8')
    const parsed = JSON.parse(raw) as Partial<EncryptedVaultEnvelope>
    if (
      !parsed
      || (parsed.version !== 1 && parsed.version !== 2)
      || parsed.alg !== 'aes-256-gcm'
      || typeof parsed.iv !== 'string'
      || typeof parsed.tag !== 'string'
      || typeof parsed.ciphertext !== 'string'
    ) {
      throw new Error(`Invalid encrypted vault format at ${this.filePath}`)
    }
    const salt = typeof parsed.salt === 'string' && parsed.salt.length > 0
      ? Buffer.from(parsed.salt, 'base64')
      : undefined
    if (parsed.kdf === 'scrypt' && (!salt || salt.length < 8)) {
      throw new Error(`Missing scrypt salt in encrypted vault at ${this.filePath}`)
    }
    const { key } = this.resolveKey(false, salt)
    const decipher = createDecipheriv(
      'aes-256-gcm',
      key,
      Buffer.from(parsed.iv, 'base64'),
    )
    decipher.setAuthTag(Buffer.from(parsed.tag, 'base64'))
    const plaintext = Buffer.concat([
      decipher.update(Buffer.from(parsed.ciphertext, 'base64')),
      decipher.final(),
    ]).toString('utf8')
    const data = JSON.parse(plaintext) as unknown
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      throw new Error(`Corrupted encrypted vault payload at ${this.filePath}`)
    }
    const out: Record<string, string> = {}
    for (const [k, v] of Object.entries(data as Record<string, unknown>)) {
      if (typeof v === 'string') {
        out[k] = v
      }
    }
    return { map: out, salt }
  }

  private readMap(): Record<string, string> {
    return this.readEnvelope().map
  }

  private writeMap(map: Record<string, string>, existingSalt?: Buffer): void {
    const resolved = this.resolveKey(true, existingSalt)
    const iv = randomBytes(12)
    const cipher = createCipheriv('aes-256-gcm', resolved.key, iv)
    const plaintext = Buffer.from(JSON.stringify(map), 'utf8')
    const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()])
    const tag = cipher.getAuthTag()
    const envelope: EncryptedVaultEnvelope = {
      version: resolved.kdf ? 2 : 1,
      alg: 'aes-256-gcm',
      ...(resolved.kdf && resolved.salt ? { kdf: resolved.kdf, salt: resolved.salt.toString('base64') } : {}),
      iv: iv.toString('base64'),
      tag: tag.toString('base64'),
      ciphertext: ciphertext.toString('base64'),
    }
    writePrivateFileAtomic(this.filePath, `${JSON.stringify(envelope, null, 2)}\n`, 0o600)
  }

  getSecret(key: string): string | null {
    const normalized = validateVaultKey(key)
    const map = this.readMap()
    return Object.hasOwn(map, normalized) ? (map[normalized] ?? null) : null
  }

  setSecret(key: string, value: string): void {
    const normalized = validateVaultKey(key)
    if (value.length === 0) {
      throw new Error('Vault secret value must not be empty')
    }
    const { map, salt } = this.readEnvelope()
    map[normalized] = value
    this.writeMap(map, salt)
  }

  deleteSecret(key: string): boolean {
    const normalized = validateVaultKey(key)
    const { map, salt } = this.readEnvelope()
    if (!Object.hasOwn(map, normalized)) {
      return false
    }
    delete map[normalized]
    this.writeMap(map, salt)
    return true
  }

  hasSecret(key: string): boolean {
    return this.getSecret(key) !== null
  }

  listKeys(): string[] {
    return Object.keys(this.readMap()).sort()
  }
}

export class FallbackSecretVault implements SecretVault {
  private readonly primary: SecretVault
  private readonly fallback: SecretVault
  private primaryUsable = true

  constructor(primary: SecretVault, fallback: SecretVault) {
    this.primary = primary
    this.fallback = fallback
  }

  getSecret(key: string): string | null {
    if (this.primaryUsable) {
      try {
        const val = this.primary.getSecret(key)
        if (val !== null) return val
      } catch {
        this.primaryUsable = false
      }
    }
    return this.fallback.getSecret(key)
  }

  setSecret(key: string, value: string): void {
    if (this.primaryUsable) {
      try {
        this.primary.setSecret(key, value)
        // Remove stale fallback copy if primary succeeded
        this.fallback.deleteSecret(key)
        return
      } catch {
        this.primaryUsable = false
      }
    }
    this.fallback.setSecret(key, value)
  }

  deleteSecret(key: string): boolean {
    let deletedPrimary = false
    if (this.primaryUsable) {
      try {
        deletedPrimary = this.primary.deleteSecret(key)
      } catch {
        this.primaryUsable = false
      }
    }
    const deletedFallback = this.fallback.deleteSecret(key)
    return deletedPrimary || deletedFallback
  }

  hasSecret(key: string): boolean {
    if (this.primaryUsable) {
      try {
        if (this.primary.hasSecret(key)) return true
      } catch {
        this.primaryUsable = false
      }
    }
    return this.fallback.hasSecret(key)
  }
}

export interface CreateSecretVaultOptions {
  backend?: 'auto' | 'keychain' | 'libsecret' | 'file' | 'memory'
  service?: string
  runner?: KeychainCommandRunner
  fallbackFilePath?: string
  fallbackKeyFilePath?: string
  masterKey?: string | Buffer
  passphrase?: string
  platform?: NodeJS.Platform
}

export function createSecretVault(opts: CreateSecretVaultOptions = {}): SecretVault {
  const backend = opts.backend ?? 'auto'
  if (backend === 'memory') {
    return new InMemoryTestVault()
  }
  const fallbackFilePath = opts.fallbackFilePath ?? join(homedir(), '.supamec', 'v2', 'vault.enc.json')
  const fileVault = (keyring?: SecretVault) => new HeadlessFileVault({
    filePath: fallbackFilePath,
    keyFilePath: opts.fallbackKeyFilePath,
    masterKey: opts.masterKey,
    passphrase: opts.passphrase,
    keyring,
  })
  if (backend === 'file') {
    return fileVault()
  }
  const platform = opts.platform ?? process.platform
  if (backend === 'keychain') {
    return new MacKeychainVault({ service: opts.service, runner: opts.runner })
  }
  if (backend === 'libsecret') {
    return new LinuxSecretToolVault({ service: opts.service, runner: opts.runner })
  }
  if (platform === 'darwin') {
    const keychain = new MacKeychainVault({ service: opts.service, runner: opts.runner })
    return new FallbackSecretVault(keychain, fileVault())
  }
  if (platform === 'linux') {
    const libsecret = new LinuxSecretToolVault({ service: opts.service, runner: opts.runner })
    return new FallbackSecretVault(libsecret, fileVault())
  }
  return fileVault()
}

export interface PlaintextSecretMigrationOptions {
  vault: SecretVault
  stateDir?: string
  apiTokenPath?: string
  gatewayDataDir?: string
  gatewayHomeDir?: string
  extraFiles?: ReadonlyArray<{ vaultKey: string; filePath: string }>
  wipeSource?: boolean
}

export interface PlaintextSecretMigrationResult {
  migratedCount: number
  migratedKeys: string[]
  wipedFiles: string[]
  skippedKeys: string[]
}

/**
 * Migrates plaintext `api-token` and gateway runtime key files into the configured SecretVault.
 * Optionally securely wipes source plaintext files after verifying vault persistence.
 */
export function migratePlaintextSecretsToVault(
  opts: PlaintextSecretMigrationOptions,
): PlaintextSecretMigrationResult {
  const stateDir = opts.stateDir ?? join(homedir(), '.supamec', 'v2')
  const gatewayDataDir = opts.gatewayDataDir ?? join(process.env.XDG_DATA_HOME?.trim() || join(homedir(), '.local', 'share'), 'local-gateway', 'data', 'gateway')
  const gatewayHomeDir = opts.gatewayHomeDir ?? join(homedir(), '.codex', 'gateway-home')
  const wipeSource = opts.wipeSource ?? true

  const candidates: Array<{ vaultKey: string; filePath: string }> = [
    { vaultKey: VAULT_KEY_API_TOKEN, filePath: opts.apiTokenPath ?? join(stateDir, 'api-token') },
    { vaultKey: VAULT_KEY_GATEWAY_API_KEY, filePath: join(gatewayDataDir, 'runtime', 'api-key') },
    { vaultKey: VAULT_KEY_MODELHUB_BRIDGE_KEY, filePath: join(gatewayHomeDir, 'modelhub-bridge-api-key') },
    ...(opts.extraFiles ?? []),
  ]

  const migratedKeys: string[] = []
  const wipedFiles: string[] = []
  const skippedKeys: string[] = []

  for (const item of candidates) {
    if (!existsSync(item.filePath)) {
      skippedKeys.push(item.vaultKey)
      continue
    }
    const st = statSync(item.filePath)
    if (!st.isFile() || st.size > 64 * 1024) {
      skippedKeys.push(item.vaultKey)
      continue
    }
    const secret = readFileSync(item.filePath, 'utf8').trim()
    if (!secret) {
      skippedKeys.push(item.vaultKey)
      continue
    }
    opts.vault.setSecret(item.vaultKey, secret)
    if (opts.vault.getSecret(item.vaultKey) !== secret) {
      throw new Error(`Vault verification mismatch after migrating ${item.vaultKey}`)
    }
    migratedKeys.push(item.vaultKey)
    if (wipeSource && secureWipeAndUnlink(item.filePath)) {
      wipedFiles.push(item.filePath)
    }
  }

  return {
    migratedCount: migratedKeys.length,
    migratedKeys,
    wipedFiles,
    skippedKeys,
  }
}
