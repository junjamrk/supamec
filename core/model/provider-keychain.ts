import { spawnSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { accessSync, constants, linkSync, lstatSync, realpathSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir, userInfo } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path'
import type { MasterKeychain } from '../security/vault.ts'
import { z } from 'zod'

/** Test-only capability supplied by the demo's parent. Never serialize in settings. */
export interface TemporaryKeychain {
  path: string
  password: string
}

const accountName = z.string().regex(/^[a-f0-9]{64}$/u).brand<'ProviderAccount'>()
const secretValue = z.string().min(1).max(8192).regex(/^[^\0\r\n]+$/u)
type Operation = { op: 'put', secret: string, createOnly?: boolean } | { op: 'get' | 'has' | 'remove' }
const helperName = 'supamec-provider-keychain'
const SECURITY_CLI = '/usr/bin/security'
const ERR_SEC_ITEM_NOT_FOUND = 44

function testProcess(): boolean {
  return process.env.MEC_NETWORK_DISABLED === '1' || process.env.NODE_TEST_CONTEXT !== undefined
}

function unavailable(): never {
  // Neither spawn errors nor validation input may cross into server logs.
  throw new Error('Provider keychain unavailable')
}

function tryHelperPath(): string | undefined {
  const bundled = process.env.MEC_PROVIDER_HELPER
  if (process.env.MEC_BUNDLED_CORE === '1' && !bundled) unavailable()
  const location = bundled
    ? resolve(import.meta.dirname, '../../../../../MacOS', helperName)
    : resolve(import.meta.dirname, '../../clients/supamec-mac/.build/debug', helperName)
  if (bundled && bundled !== location) unavailable()
  try {
    const binary = realpathSync(location)
    if (!lstatSync(binary).isFile() || basename(binary) !== helperName) return undefined
    accessSync(binary, constants.X_OK)
    return binary
  } catch {
    if (bundled) unavailable()
    return undefined
  }
}

function testTarget(target: TemporaryKeychain): TemporaryKeychain {
  if (!isAbsolute(target.path) || !/^[\w-]+\.keychain(?:-db)?$/u.test(basename(target.path)) ||
      target.password.length < 24 || target.password.length > 512) unavailable()
  const folder = realpathSync(dirname(target.path))
  const temporary = realpathSync(tmpdir())
  const path = join(folder, basename(target.path))
  if (!(folder === temporary || folder.startsWith(temporary + sep)) ||
      !/^\/private\/(?:tmp|var\/folders)\/.+/u.test(folder) || /\/login\.keychain/iu.test(path)) unavailable()
  const stats = lstatSync(folder)
  if (!stats.isDirectory() || stats.uid !== process.getuid?.() || (stats.mode & 0o077) !== 0) unavailable()
  return { path, password: target.password }
}

// The test process can only execute the bundled helper. The proxy receives
// no secret arguments. Security.framework needs local IPC with securityd.
function testProfile(binary: string, folder: string): string {
  const quote = (path: string) => {
    if (/[\x00-\x1f"\\]/u.test(path)) unavailable()
    return JSON.stringify(path)
  }
  return `(version 1)
(deny default)
(allow process-exec (literal ${quote(binary)}))
(allow sysctl-read)
(allow ipc-posix-shm-read*)
(allow mach-lookup (global-name "com.apple.SecurityServer")
  (global-name "com.apple.securityd.xpc")
  (global-name "com.apple.system.opendirectoryd.libinfo")
  (global-name "com.apple.system.DirectoryService.libinfo_v1")
  (global-name "com.apple.bsd.dirhelper"))
(allow file-read-metadata)
(allow file-read* (literal "/") (literal ${quote(binary)})
  (subpath "/System") (subpath "/usr/lib") (subpath "/usr/share") (subpath "/dev")
  (subpath "/private/etc") (subpath "/private/var/db/dyld") (subpath "/private/var/db/mds"))
(allow file-read* file-write* (subpath ${quote(folder)}) (literal "/dev/null"))
(deny network*)`
}

function quoteSecurityArg(value: string): string {
  if (/[\0\r\n]/u.test(value)) unavailable()
  return '"' + value.replaceAll('\\', '\\\\').replaceAll('"', '\\"') + '"'
}

function parseSecurityPasswordStderr(stderr: string): string | undefined {
  for (const line of stderr.split(/\r?\n/u)) {
    // macOS `security find-generic-password -g` prints:
    // - `password: "0xdeadbeef"` for printable ASCII (even when literal `0x...`!)
    // - `password: 0x736B...  "..."` (unquoted 0x hex) whenever bytes contain backslashes/non-ASCII/control chars.
    const hexMatch = /^password:\s+0x([0-9a-f]+)(?:\s|$)/iu.exec(line)
    if (hexMatch?.[1] && hexMatch[1].length % 2 === 0) {
      return Buffer.from(hexMatch[1], 'hex').toString('utf8')
    }
    const quotedMatch = /^password:\s+"(.*)"$/u.exec(line)
    if (quotedMatch?.[1] !== undefined) {
      return quotedMatch[1]
    }
  }
  return undefined
}

/**
 * Pure-Node macOS `/usr/bin/security` fallback when the Swift `supamec-provider-keychain`
 * helper has not yet been built (`npm start` out-of-the-box).
 * Secrets and unlock passwords are sent exclusively via stdin to `security -i` using hex `-X`
 * encoding so credentials never appear in `ps` / `argv`.
 */
function runSecurityCli(
  stateDir: string,
  scope: string,
  account: string,
  operation: Operation,
  temporary?: TemporaryKeychain,
): string | undefined {
  const service = `com.supamec.model-provider.${scope}`
  const keychainArg = temporary ? [temporary.path] : []
  const env = temporary
    ? { HOME: dirname(temporary.path), TMPDIR: dirname(temporary.path), PATH: '/usr/bin:/bin' }
    : { HOME: process.env.HOME, PATH: '/usr/bin:/bin' }

  const runInteractive = (lines: string[]) => {
    const input = Buffer.from(lines.join('\n') + '\n', 'utf8')
    try {
      const child = spawnSync(SECURITY_CLI, ['-i'], {
        cwd: temporary ? dirname(temporary.path) : stateDir,
        env,
        input,
        stdio: ['pipe', 'pipe', 'pipe'],
        timeout: 8_000,
        maxBuffer: 32_768,
      })
      const stderr = child.stderr ? child.stderr.toString('utf8') : ''
      if (child.stdout) child.stdout.fill(0)
      if (child.stderr) child.stderr.fill(0)
      if (child.error || child.signal || child.status !== 0 || /security:\s/u.test(stderr)) {
        unavailable()
      }
    } finally {
      input.fill(0)
    }
  }

  if (temporary) {
    runInteractive([`unlock-keychain -p ${quoteSecurityArg(temporary.password)} ${quoteSecurityArg(temporary.path)}`])
  }

  if (operation.op === 'put') {
    const hexSecret = Buffer.from(operation.secret, 'utf8').toString('hex')
    const cmd = [
      'add-generic-password',
      ...(operation.createOnly ? [] : ['-U']),
      '-s', quoteSecurityArg(service),
      '-a', quoteSecurityArg(account),
      '-X', hexSecret,
      ...(temporary ? [quoteSecurityArg(temporary.path)] : []),
    ].join(' ')
    runInteractive([cmd])
    return ''
  }

  const baseArgs = operation.op === 'remove'
    ? ['delete-generic-password', '-s', service, '-a', account, ...keychainArg]
    : ['find-generic-password', '-s', service, '-a', account, '-g', ...keychainArg]

  const child = spawnSync(SECURITY_CLI, baseArgs, {
    cwd: temporary ? dirname(temporary.path) : stateDir,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 8_000,
    maxBuffer: 65_536,
  })
  try {
    if (child.error || child.signal) unavailable()
    if (child.status === ERR_SEC_ITEM_NOT_FOUND) {
      return operation.op === 'remove' ? '' : undefined
    }
    if (child.status !== 0) unavailable()
    if (operation.op === 'remove') return ''
    if (!child.stderr) unavailable()
    const decoded = parseSecurityPasswordStderr(child.stderr.toString('utf8'))
    if (decoded === undefined || decoded.length === 0) return undefined
    const parsed = secretValue.safeParse(decoded)
    if (!parsed.success) return undefined
    return operation.op === 'has' ? '' : parsed.data
  } finally {
    if (child.stdout) child.stdout.fill(0)
    if (child.stderr) child.stderr.fill(0)
  }
}

/** One state-specific service and one item per operation.
 *  Uses the bundled Swift helper when built and falls back cleanly on macOS to `/usr/bin/security`
 *  (with stdin `-i` + hex `-X` so secrets never enter argv). Constructor is side-effect free. */
export class ProviderKeychain {
  readonly #stateDir: string
  readonly #temporary: TemporaryKeychain | undefined
  readonly #testProcess = testProcess()

  constructor(stateDir: string, temporary?: TemporaryKeychain) {
    this.#stateDir = stateDir
    this.#temporary = temporary && { ...temporary }
  }

  put(account: string, secret: string): void {
    if (!secretValue.safeParse(secret).success) unavailable()
    this.run(account, { op: 'put', secret })
  }

  get(account: string): string | undefined {
    return this.run(account, { op: 'get' })
  }

  has(account: string): boolean {
    return this.run(account, { op: 'has' }) !== undefined
  }

  remove(account: string): void {
    this.run(account, { op: 'remove' })
  }

  private run(account: string, operation: Operation): string | undefined {
    const parsed = accountName.safeParse(account)
    const isolated = this.#testProcess || testProcess()
    if (!parsed.success || process.platform !== 'darwin' || isolated !== Boolean(this.#temporary)) unavailable()
    try {
      const scope = createHash('sha256').update(realpathSync(this.#stateDir)).digest('hex')
      const temporary = this.#temporary && testTarget(this.#temporary)
      const binary = tryHelperPath()
      if (!binary) {
        return runSecurityCli(this.#stateDir, scope, parsed.data, operation, temporary)
      }
      const folder = temporary ? dirname(temporary.path) : undefined
      const helperOp: Operation = operation.op === 'has' ? { op: 'get' } : operation
      const input = Buffer.from(JSON.stringify({ ...helperOp, account: parsed.data, scope, temporary }))
      try {
        const child = spawnSync(folder ? '/usr/bin/sandbox-exec' : binary,
          folder ? ['-p', testProfile(binary, folder), binary, '--temporary'] : ['--owner'], {
            cwd: folder ?? this.#stateDir,
            env: folder
              ? { HOME: folder, TMPDIR: folder, CFFIXED_USER_HOME: folder, MEC_NETWORK_DISABLED: '1' }
              : { HOME: process.env.HOME },
            input, stdio: ['pipe', 'pipe', 'ignore'], timeout: 8000, maxBuffer: 32768,
          })
        if (child.error || child.signal) unavailable()
        if (child.status === 3 && operation.op !== 'put') return undefined
        if (child.status !== 0 || !child.stdout) unavailable()
        try {
          if (operation.op === 'put' || operation.op === 'remove') return child.stdout.length === 0 ? '' : unavailable()
          const decoded = child.stdout.toString('utf8')
          if (decoded.length === 0) return undefined
          const output = secretValue.safeParse(decoded)
          if (!output.success) return undefined
          return operation.op === 'has' ? '' : output.data
        } finally {
          child.stdout.fill(0)
        }
      } finally {
        input.fill(0)
      }
    } catch {
      unavailable()
    }
  }
}

// The identifier travels with the encrypted file. Reusing the old directory starts a distinct vault.
function vaultId(file: string): string | undefined {
  const stat = lstatSync(file, { throwIfNoEntry: false })
  if (!stat) return undefined
  if (!stat.isFile() || stat.size !== 64) unavailable()
  const id = readFileSync(file, 'utf8')
  if (!/^[0-9a-f]{64}$/u.test(id)) unavailable()
  return id
}

export function vaultKeychain(stateDir: string, temporary?: TemporaryKeychain): MasterKeychain | undefined {
  if (process.platform !== 'darwin' || testProcess() !== Boolean(temporary)) return undefined
  if (!temporary && resolve(homedir()) !== resolve(userInfo().homedir)) return undefined
  const target = temporary && testTarget(temporary)
  const file = join(stateDir, 'vault.keychain.id')
  // Keep the same signed system client across unsigned development builds.
  const run = (id: string, operation: Operation) =>
    runSecurityCli(stateDir, 'vault.' + id, 'master', operation, target)
  let previous: string | undefined
  return {
    get() {
      previous = vaultId(file)
      return previous && run(previous, { op: 'get' })
    },
    put(secret) {
      // A restored key file may sit next to an identifier shared with another copy. Never
      // overwrite its key. Publish a fresh identifier only after the new key reads back.
      const id = randomBytes(32).toString('hex')
      run(id, { op: 'put', secret, createOnly: true })
      if (run(id, { op: 'get' }) !== secret || vaultId(file) !== previous) unavailable()
      const temp = file + '.' + id
      writeFileSync(temp, id, { flag: 'wx', mode: 0o600, flush: true })
      try {
        if (previous) renameSync(temp, file)
        else linkSync(temp, file)
      } finally {
        if (lstatSync(temp, { throwIfNoEntry: false })) unlinkSync(temp)
      }
    },
  }
}
