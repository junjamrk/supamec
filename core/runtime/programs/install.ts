import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream, createWriteStream, existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs'
import { chmod, copyFile, mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { promisify } from 'node:util'
import { z } from 'zod'
import { withSystemProxy } from './system-proxy.ts'

export const installable = z.enum(['pi', 'codex', 'claude-code', 'antigravity'])
export type Installable = z.infer<typeof installable>

export const installFailures = [
  'install_offline', 'install_unsupported', 'install_network', 'install_proxy', 'install_registry', 'install_disk_full',
  'install_corrupt', 'install_folder', 'install_timeout', 'install_not_detected', 'install_failed',
] as const
export type InstallFailure = (typeof installFailures)[number]

export class InstallError extends Error {
  readonly code: InstallFailure
  constructor(code: InstallFailure, message: string) { super(message); this.code = code }
}

/** Why an install stopped, from the codes npm, the system and the download report. Their text may hold local paths. */
export function installFailure(error: unknown): InstallFailure {
  for (let at: unknown = error; at instanceof Error; at = at.cause) {
    if (at instanceof InstallError) return at.code
    const { code, stderr, killed } = at as Error & { code?: unknown; stderr?: unknown; killed?: boolean }
    if (killed || at.name === 'TimeoutError') return 'install_timeout'
    const reported = typeof stderr === 'string' ? /^npm (?:error|ERR!) code (\w+)/mu.exec(stderr)?.[1] : undefined
    switch (reported ?? code) {
      case 'ENOSPC': case 'EDQUOT': return 'install_disk_full'
      case 'EINTEGRITY': return 'install_corrupt'
      case 'ENOTCACHED': return 'install_offline'
      case 'E401': case 'E403': case 'E404': case 'ETARGET': return 'install_registry'
      case 'EACCES': case 'EPERM': case 'EROFS': return 'install_folder'
      case 'ENOTFOUND': case 'EAI_AGAIN': case 'ECONNREFUSED': case 'ECONNRESET': case 'ETIMEDOUT': case 'EHOSTUNREACH':
      case 'ENETUNREACH': case 'ERR_SOCKET_TIMEOUT': case 'UND_ERR_CONNECT_TIMEOUT': case 'UND_ERR_SOCKET':
      case 'SELF_SIGNED_CERT_IN_CHAIN': case 'UNABLE_TO_VERIFY_LEAF_SIGNATURE': return 'install_network'
    }
  }
  return 'install_failed'
}

export interface InstallProgramOptions {
  /** Custom npm registry mirror URL (overrides `.npmrc` and `registry.npmjs.org`). */
  readonly registry?: string
  /** Optional HTTP/HTTPS proxy URL applied to `HTTPS_PROXY`/`HTTP_PROXY`. */
  readonly proxyUrl?: string
  readonly env?: NodeJS.ProcessEnv
  readonly npmrcPaths?: readonly string[]
}

/** `bridge` adds only the small ACP package, for an agent the owner already has. `program` installs the agent too. */
export type InstallScope = 'bridge' | 'program'

const DEFAULT_NPM_REGISTRY = 'https://registry.npmjs.org/'
const PROXY_KEYS = ['HTTPS_PROXY', 'HTTP_PROXY', 'ALL_PROXY', 'NO_PROXY', 'https_proxy', 'http_proxy', 'all_proxy', 'no_proxy'] as const

const run = promisify(execFile)
const google = {
  arm64: {"version":"1.6.2","url":"https://storage.googleapis.com/antigravity-public/antigravity-cli/1.6.2-5702762789470208/darwin-arm/cli_mac_arm64.tar.gz","sha512":"3acd4381990493ae9380b7870e76602c85d28abe00c6335b3b09be1aaf12dcbeb784ceddea4d2ad3c98f2a4b3c7eefccf0e880c9235a5aeec7b89ab643630ec0"},
  x64: {"version":"1.6.2","url":"https://storage.googleapis.com/antigravity-public/antigravity-cli/1.6.2-5702762789470208/darwin-x64/cli_mac_x64.tar.gz","sha512":"3029e5d36e14069fbdc615321125f59c0007de03c84c79d74c18807f0175c5d7eb78be74d90e2b3149bde07c2ebd683890212dc3bb2ba2234d5dbf84d5a1240c"},
}

export function validateRegistryUrl(raw: string | undefined): string | undefined {
  const trimmed = raw?.trim()
  if (!trimmed || /[\s\x00-\x1f\x7f]/u.test(trimmed)) return undefined
  const parsed = URL.parse(trimmed)
  if (!parsed || parsed.username || parsed.password || parsed.search || parsed.hash) return undefined
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname))) {
    return undefined
  }
  return parsed.href.endsWith('/') ? parsed.href : `${parsed.href}/`
}

export function validateProxyUrl(raw: string | undefined): string | undefined {
  const trimmed = raw?.trim()
  if (!trimmed || /[\s\x00-\x1f\x7f]/u.test(trimmed)) return undefined
  const parsed = URL.parse(trimmed)
  if (!parsed || !['http:', 'https:'].includes(parsed.protocol)) return undefined
  return parsed.href
}

function readRegistryFromNpmrc(filePath: string): string | undefined {
  try {
    if (!existsSync(filePath) || !lstatSync(filePath).isFile()) return undefined
    const text = readFileSync(filePath, 'utf8')
    for (const line of text.split(/\r?\n/u)) {
      const cleaned = line.trim()
      if (!cleaned || cleaned.startsWith('#') || cleaned.startsWith(';')) continue
      const match = /^registry\s*=\s*(.+)$/iu.exec(cleaned)
      if (!match?.[1]) continue
      const unquoted = match[1].trim().replace(/^["']|["']$/gu, '')
      const valid = validateRegistryUrl(unquoted)
      if (valid) return valid
    }
  } catch {
    // ignore unreadable .npmrc
  }
  return undefined
}

/**
 * Resolves the npm registry mirror in priority order (A7):
 * 1. Explicit `options.registry`
 * 2. Environment (`SUPAMEC_NPM_REGISTRY`, `NPM_CONFIG_REGISTRY`, `npm_config_registry`)
 * 3. Safe `registry=` entry from workspace/user `.npmrc` (never importing auth tokens or scripts)
 * 4. Default `https://registry.npmjs.org/`
 */
export function resolveNpmRegistry(options: InstallProgramOptions = {}): string {
  const env = options.env ?? process.env
  const fromExplicit = validateRegistryUrl(options.registry)
  if (fromExplicit) return fromExplicit
  for (const key of ['SUPAMEC_NPM_REGISTRY', 'NPM_CONFIG_REGISTRY', 'npm_config_registry'] as const) {
    const candidate = validateRegistryUrl(env[key])
    if (candidate) return candidate
  }
  const npmrcCandidates = options.npmrcPaths ?? [
    join(process.cwd(), '.npmrc'),
    join(env.HOME ?? homedir(), '.npmrc'),
  ]
  for (const filePath of npmrcCandidates) {
    const found = readRegistryFromNpmrc(filePath)
    if (found) return found
  }
  return DEFAULT_NPM_REGISTRY
}

/**
 * Extracts sanitized proxy environment variables for package installs & binary downloads (A7).
 */
export function resolveInstallProxyEnv(options: InstallProgramOptions = {}): Record<string, string> {
  const env = options.env ?? process.env
  const out: Record<string, string> = {}
  for (const key of PROXY_KEYS) {
    const value = env[key]?.trim()
    if (!value || /[\0\r\n]/u.test(value)) continue
    if (key.toLowerCase() === 'no_proxy') {
      out[key] = value
    } else {
      const valid = validateProxyUrl(value)
      if (valid) out[key] = valid
    }
  }
  if (options.proxyUrl?.trim()) {
    const explicitProxy = validateProxyUrl(options.proxyUrl)
    if (!explicitProxy) {
      throw new InstallError('install_proxy', `Unsupported or invalid proxy URL (only http:// and https:// are supported): ${options.proxyUrl.trim()}`)
    }
    out.HTTPS_PROXY = explicitProxy
    out.HTTP_PROXY = explicitProxy
    out.https_proxy = explicitProxy
    out.http_proxy = explicitProxy
  }
  const hasProxy = Boolean(out.HTTPS_PROXY || out.HTTP_PROXY || out.ALL_PROXY || out.https_proxy || out.http_proxy || out.all_proxy)
  if (hasProxy) {
    out.NODE_USE_ENV_PROXY = '1'
    if (out.HTTP_PROXY || out.http_proxy) out.npm_config_proxy = out.HTTP_PROXY ?? out.http_proxy!
    if (out.HTTPS_PROXY || out.https_proxy) out.npm_config_https_proxy = out.HTTPS_PROXY ?? out.https_proxy!
  }
  return out
}

function shouldBypassProxy(targetUrl: string, noProxyRaw: string | undefined): boolean {
  const parsed = URL.parse(targetUrl)
  if (!parsed) return false
  const host = parsed.hostname.toLowerCase()
  if (['localhost', '127.0.0.1', '[::1]', '::1'].includes(host)) return true
  if (!noProxyRaw) return false
  for (const token of noProxyRaw.split(',').map(s => s.trim().toLowerCase()).filter(Boolean)) {
    if (token === '*') return true
    const clean = token.startsWith('.') ? token.slice(1) : token
    if (host === clean || host.endsWith('.' + clean)) return true
  }
  return false
}

/**
 * Performs a fetch honoring configured HTTP/HTTPS proxy settings (`options.proxyUrl` or env)
 * when downloading installers or ACP Registry catalogs/archives (A7).
 */
export async function fetchWithInstallProxy(
  url: string,
  requested: InstallProgramOptions & { readonly fetchFn?: typeof fetch } = {},
  init: RequestInit = {},
): Promise<Response> {
  const options = await withSystemProxy(requested)
  const fetchFn = options.fetchFn ?? fetch
  const env = options.env ?? process.env
  const proxyEnv = resolveInstallProxyEnv(options)
  const target = URL.parse(url)
  const bypassed = !target || shouldBypassProxy(url, proxyEnv.NO_PROXY ?? proxyEnv.no_proxy)
  if (!bypassed && !options.proxyUrl?.trim()) {
    const rawEnvProxy = target.protocol === 'https:'
      ? (env.HTTPS_PROXY ?? env.https_proxy ?? env.ALL_PROXY ?? env.all_proxy)
      : (env.HTTP_PROXY ?? env.http_proxy ?? env.ALL_PROXY ?? env.all_proxy)
    if (rawEnvProxy?.trim() && !validateProxyUrl(rawEnvProxy)) {
      throw new InstallError('install_proxy', `Unsupported proxy scheme for install fetch (only http:// and https:// are supported): ${rawEnvProxy.trim()}`)
    }
  }
  const chosenProxy = !bypassed
    ? (target.protocol === 'https:'
        ? (proxyEnv.HTTPS_PROXY ?? proxyEnv.https_proxy ?? proxyEnv.ALL_PROXY ?? proxyEnv.all_proxy)
        : (proxyEnv.HTTP_PROXY ?? proxyEnv.http_proxy ?? proxyEnv.ALL_PROXY ?? proxyEnv.all_proxy))
    : undefined

  if (chosenProxy && !options.fetchFn) {
    if (!chosenProxy.startsWith('http://') && !chosenProxy.startsWith('https://')) {
      throw new InstallError('install_proxy', `Unsupported proxy scheme for install fetch: ${chosenProxy}`)
    }
    // The dispatcher must come from the same undici as the fetch that uses it: Node's built-in fetch rejects this one.
    const undici = await import('undici' as string) as { ProxyAgent?: new (uri: string) => { close(): Promise<void> }; fetch?: typeof fetch }
    if (!undici.ProxyAgent || !undici.fetch) {
      throw new InstallError('install_proxy', 'Configured HTTP/HTTPS proxy could not be applied (undici ProxyAgent unavailable)')
    }
    const dispatcher = new undici.ProxyAgent(chosenProxy)
    try {
      return await undici.fetch(url, { ...init, dispatcher } as RequestInit)
    } finally {
      void dispatcher.close().catch(err => {
        process.stderr.write(`[supamec][install] Failed to close ProxyAgent: ${err instanceof Error ? err.message : String(err)}\n`)
      })
    }
  }
  return fetchFn(url, init)
}

// 只有这几个入口可以从产品目录启动。禁止把命令行、下载地址或路径交给接口调用方选择。
function entries(id: Installable): Record<string, string> {
  const cpu = process.arch
  switch (id) {
    case 'pi': return {
      pi: '@earendil-works/pi-coding-agent/dist/bundle/cli.js', 'pi-acp': 'pi-acp/dist/index.js',
    }
    case 'codex': return {
      codex: '@openai/codex-darwin-' + cpu + '/vendor/' + (cpu === 'arm64' ? 'aarch64' : 'x86_64') + '-apple-darwin/bin/codex',
      'codex-acp': '@agentclientprotocol/codex-acp/dist/index.js',
    }
    case 'claude-code': return {
      claude: '@anthropic-ai/claude-code-darwin-' + cpu + '/claude', 'claude-agent-acp': '@agentclientprotocol/claude-agent-acp/dist/index.js',
    }
    case 'antigravity': return { agy: 'antigravity' }
  }
}

const bridges: Partial<Record<Installable, string>> = {
  'claude-code': 'claude-agent-acp', codex: 'codex-acp', pi: 'pi-acp',
}

function wanted(id: Installable, scope: InstallScope): Record<string, string> {
  const all = entries(id)
  const bridge = bridges[id]
  return scope === 'bridge' && bridge ? { [bridge]: all[bridge]! } : all
}

export function owned(path: string, kind: 'dir' | 'file') {
  const info = lstatSync(path)
  return (kind === 'dir' ? info.isDirectory() : info.isFile() && info.nlink === 1)
    && info.uid === process.getuid?.() && !(info.mode & 0o022) && realpathSync(path) === path
}

export async function privateDir(path: string) {
  await mkdir(path, { recursive: true, mode: 0o700 })
  if (!owned(path, 'dir')) throw new InstallError('install_folder', '安装目录不可用')
  return path
}

// 不把安装目录放到 PATH。每次交给程序敏感内容之前也复查同一路径。
export function managedCommand(stateDir: string | undefined, name: string) {
  const id = installable.options.find(id => Object.hasOwn(entries(id), name))
  if (!id || !stateDir) return
  try {
    const parent = join(realpathSync(stateDir), 'programs')
    const root = join(parent, id)
    const bin = join(root, 'bin')
    const command = join(bin, name)
    const target = join(root, 'node_modules', entries(id)[name]!)
    const script = launcher(entries(id)[name]!)
    if ([parent, root, bin].every(path => owned(path, 'dir')) && owned(command, 'file') && owned(target, 'file') &&
        lstatSync(command).size === Buffer.byteLength(script) && readFileSync(command, 'utf8') === script) return command
  } catch { /* 没有安装或已移走 */ }
}

async function nodePackages(id: Installable, scope: InstallScope, cwd: string, cache: string, offline: boolean, options: InstallProgramOptions = {}) {
  const source = new URL('./packages/' + id + '/', import.meta.url)
  for (const name of ['package.json', 'package-lock.json']) await copyFile(new URL(name, source), join(cwd, name))
  // 随 Node 打包的 npm。干净机器上不需要额外命令、不加载用户脚本，支持镜像与代理。
  const node = process.execPath
  const npm = join(dirname(node), '../lib/node_modules/npm/bin/npm-cli.js')
  const home = await privateDir(join(cwd, '.install'))
  const registry = resolveNpmRegistry(options)
  const proxyEnv = resolveInstallProxyEnv(options)
  const args = [npm, 'ci', '--ignore-scripts', '--no-bin-links', '--omit=dev', '--no-audit', '--no-fund',
    '--no-update-notifier', '--fetch-retries=1', '--loglevel=error', '--logs-max=0', '--registry', registry, '--cache', cache]
  // The agents themselves arrive as optional platform packages, about 200 MB each. A bridge runs the owner's copy.
  if (scope === 'bridge') args.push('--omit=optional')
  if (offline) args.push('--offline')
  await run(node, args, {
    cwd, timeout: 300_000, killSignal: 'SIGKILL', maxBuffer: 262_144,
    env: {
      ...proxyEnv,
      HOME: home,
      TMPDIR: home,
      PATH: dirname(node) + ':/usr/bin:/bin',
      npm_config_userconfig: '/dev/null',
      npm_config_globalconfig: join(home, 'global.npmrc'),
      npm_config_registry: registry,
    },
  })
  await rm(home, { recursive: true })
}

async function antigravity(cwd: string, cache: string, offline: boolean, options: InstallProgramOptions = {}) {
  const source = google[process.arch === 'arm64' ? 'arm64' : 'x64']
  const archive = join(cwd, 'agy.tgz')
  if (offline) {
    const file = join(cache, 'agy-darwin-' + process.arch + '.tgz')
    if (!owned(file, 'file')) throw new InstallError('install_offline', '安装包不可用')
    await copyFile(file, archive)
  } else {
    const response = await fetchWithInstallProxy(source.url, options, { redirect:'error', signal:AbortSignal.timeout(300_000) })
    if (!response.ok || !response.body) throw new InstallError('install_network', '下载失败')
    const reader = response.body.getReader()
    async function* download() {
      let size = 0
      try {
        for (;;) {
          const chunk = await reader.read()
          if (chunk.done) return
          size += chunk.value.byteLength
          if (size > 256 * 1024 * 1024) throw new InstallError('install_corrupt', '安装包过大')
          yield chunk.value
        }
      } finally { await reader.cancel() }
    }
    await pipeline(download(), createWriteStream(archive, { flags:'wx', mode:0o600 }))
  }
  const hash = createHash('sha512')
  for await (const chunk of createReadStream(archive)) hash.update(chunk)
  if (hash.digest('hex') !== source.sha512) throw new InstallError('install_corrupt', '安装包校验不通过')
  const dir = await privateDir(join(cwd, 'node_modules'))
  await run('/usr/bin/tar', ['-xzf', archive, 'antigravity'], { cwd:dir, env:{ HOME:cwd, PATH:'/usr/bin:/bin' }, timeout:30_000 })
  await rm(archive)
}

export function quoted(text: string) {
  return "'" + text.replaceAll("'", "'\\''") + "'"
}

function launcher(target: string) {
  const prefix = target.endsWith('.js') ? quoted(process.execPath) + ' ' : ''
  return '#!/bin/sh\nexec ' + prefix + '"${0%/*}/../node_modules/' + target + '" "$@"\n'
}

async function launchers(files: Record<string, string>, cwd: string, replace = false) {
  const bin = await privateDir(join(cwd, 'bin'))
  for (const [name, target] of Object.entries(files)) {
    const path = join(cwd, 'node_modules', target)
    if (!owned(path, 'file')) throw new InstallError('install_corrupt', '缺少程序')
    if (!target.endsWith('.js')) await chmod(path, 0o700)
    if (replace) await rm(join(bin, name), { force:true })
    await writeFile(join(bin, name), launcher(target), { mode:0o700, flag:'wx' })
  }
}

export async function installProgram(
  stateDir: string,
  id: Installable,
  offline: boolean,
  requested: InstallProgramOptions = {},
  scope: InstallScope = 'program',
) {
  if (process.platform !== 'darwin' || !['arm64','x64'].includes(process.arch)) throw new InstallError('install_unsupported', '暂不支持这个系统')
  const state = realpathSync(stateDir)
  const root = await privateDir(join(state, 'programs'))
  const dest = join(root, id)
  const files = wanted(id, scope)
  const options = offline ? requested : await withSystemProxy(requested)
  const complete = () => Object.keys(files).every(name => managedCommand(state, name))
  const destExists = Boolean(lstatSync(dest, { throwIfNoEntry: false }))
  if (destExists) {
    if (complete()) return
    // 搬动 App 或升级 Node 会改掉启动文件里的 Node 路径。目录仍是产品自己的就重写；
    // 若缺少必需的包文件（如未装全的 ACP 适配器），则走全新原子重装修复。
    if (!owned(dest, 'dir')) throw new InstallError('install_folder', '已有同名目录，未覆盖')
    const allTargetsPresent = Object.values(files).every(target => {
      try { return owned(join(dest, 'node_modules', target), 'file') } catch { return false }
    })
    if (allTargetsPresent) {
      await launchers(files, dest, true)
      if (complete()) return
    }
  }
  const tmp = await mkdtemp(join(root, '.install-'))
  try {
    const cache = offline ? await privateDir(join(state, 'program-cache')) : join(tmp, '.install/cache')
    if (id === 'antigravity') await antigravity(tmp, cache, offline, options)
    else await nodePackages(id, scope, tmp, cache, offline, options)
    await launchers(files, tmp)
    if (destExists) {
      const backup = `${dest}.stale-${Date.now()}`
      await rename(dest, backup)
      try {
        await rename(tmp, dest)
      } catch (err) {
        try {
          await rename(backup, dest)
        } catch (rollbackErr) {
          const rbMsg = rollbackErr instanceof Error ? rollbackErr.message : String(rollbackErr)
          process.stderr.write(`[supamec][install] Rollback rename failed (${backup} -> ${dest}): ${rbMsg}\n`)
          throw new Error(`Program install failed and rollback from '${backup}' failed: ${rbMsg}`, { cause: err })
        }
        throw err
      }
      await rm(backup, { recursive: true, force: true })
    } else {
      await rename(tmp, dest)
    }
  } finally {
    await rm(tmp, { recursive: true, force: true })
  }
}
