import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { lstatSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path'
import { z } from 'zod'

/** Test-only capability supplied by the demo's parent. Never serialize in settings. */
export interface TemporaryKeychain {
  path: string
  password: string
}

const accountName = z.string().regex(/^[a-f0-9]{64}$/u).brand<'ProviderAccount'>()
const secretValue = z.string().min(1).max(8192).regex(/^[^\0\r\n]+$/u)
type Operation = { op: 'put', secret: string } | { op: 'get' | 'has' | 'remove' }
const helperName = 'supamec-provider-keychain'

function testProcess(): boolean {
  return process.env.MEC_NETWORK_DISABLED === '1' || process.env.NODE_TEST_CONTEXT !== undefined
}

function unavailable(): never {
  // Neither spawn errors nor validation input may cross into server logs.
  throw new Error('Provider keychain unavailable')
}

function helperPath(): string {
  const bundled = process.env.MEC_PROVIDER_HELPER
  if (process.env.MEC_BUNDLED_CORE === '1' && !bundled) unavailable()
  const location = bundled
    ? resolve(import.meta.dirname, '../../../../../MacOS', helperName)
    : resolve(import.meta.dirname, '../../clients/supamec-mac/.build/debug', helperName)
  if (bundled && bundled !== location) unavailable()
  const binary = realpathSync(location)
  if (!lstatSync(binary).isFile() || basename(binary) !== helperName) unavailable()
  return binary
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

/** One fixed helper, one state-specific service and one item per operation.
 *  No generic vault fallback, PATH lookup, shell, inherited credentials or
 *  keychain enumeration. Constructor is intentionally side-effect free. */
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
      const binary = helperPath()
      const scope = createHash('sha256').update(realpathSync(this.#stateDir)).digest('hex')
      const temporary = this.#temporary && testTarget(this.#temporary)
      const folder = temporary ? dirname(temporary.path) : undefined
      const input = Buffer.from(JSON.stringify({ ...operation, account: parsed.data, scope, temporary }))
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
          if (operation.op !== 'get') return child.stdout.length === 0 ? '' : unavailable()
          const output = secretValue.safeParse(child.stdout.toString('utf8'))
          return output.success ? output.data : unavailable()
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
