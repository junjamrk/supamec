import { execFileSync } from 'node:child_process'
import { chmodSync, closeSync, existsSync, fsyncSync, openSync, readFileSync, statSync, unlinkSync, writeSync } from 'node:fs'

export const DEFAULT_VAULT_KEYCHAIN_SERVICE = 'com.aiuspy.pachat.vault'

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
