import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream, createWriteStream, lstatSync, readFileSync, realpathSync } from 'node:fs'
import { chmod, copyFile, mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { promisify } from 'node:util'
import { z } from 'zod'

export const installable = z.enum(['pi', 'codex', 'claude-code', 'antigravity'])
export type Installable = z.infer<typeof installable>

const run = promisify(execFile)
const google = {
  arm64: {"version":"1.6.2","url":"https://storage.googleapis.com/antigravity-public/antigravity-cli/1.6.2-5702762789470208/darwin-arm/cli_mac_arm64.tar.gz","sha512":"3acd4381990493ae9380b7870e76602c85d28abe00c6335b3b09be1aaf12dcbeb784ceddea4d2ad3c98f2a4b3c7eefccf0e880c9235a5aeec7b89ab643630ec0"},
  x64: {"version":"1.6.2","url":"https://storage.googleapis.com/antigravity-public/antigravity-cli/1.6.2-5702762789470208/darwin-x64/cli_mac_x64.tar.gz","sha512":"3029e5d36e14069fbdc615321125f59c0007de03c84c79d74c18807f0175c5d7eb78be74d90e2b3149bde07c2ebd683890212dc3bb2ba2234d5dbf84d5a1240c"},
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

function owned(path: string, kind: 'dir' | 'file') {
  const info = lstatSync(path)
  return (kind === 'dir' ? info.isDirectory() : info.isFile() && info.nlink === 1)
    && info.uid === process.getuid?.() && !(info.mode & 0o022) && realpathSync(path) === path
}

async function privateDir(path: string) {
  await mkdir(path, { recursive: true, mode: 0o700 })
  if (!owned(path, 'dir')) throw Error('安装目录不可用')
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

// 仅对已经核过启动文件内容、所有者和目录的入口返回包内路径。
export function executableTarget(command: string) {
  const path = realpathSync(command)
  const name = basename(path)
  const root = dirname(dirname(path))
  if (basename(root) !== 'codex' || basename(dirname(root)) !== 'programs') return path
  if (managedCommand(dirname(dirname(root)), name) !== path) throw Error('程序入口已更换')
  return join(root, 'node_modules', entries('codex')[name]!)
}

async function nodePackages(id: Installable, cwd: string, cache: string, offline: boolean) {
  const source = new URL('./packages/' + id + '/', import.meta.url)
  for (const name of ['package.json', 'package-lock.json']) await copyFile(new URL(name, source), join(cwd, name))
  // 随 Node 打包的 npm。干净机器上不需要额外命令、不加载用户配置，不允许包脚本。
  const node = process.execPath
  const npm = join(dirname(node), '../lib/node_modules/npm/bin/npm-cli.js')
  const home = await privateDir(join(cwd, '.install'))
  const args = [npm, 'ci', '--ignore-scripts', '--no-bin-links', '--omit=dev', '--no-audit', '--no-fund',
    '--no-update-notifier', '--fetch-retries=1', '--loglevel=error', '--logs-max=0', '--cache', cache]
  if (offline) args.push('--offline')
  await run(node, args, {
    cwd, timeout: 300_000, killSignal: 'SIGKILL', maxBuffer: 262_144,
    env: { HOME: home, TMPDIR: home, PATH: dirname(node) + ':/usr/bin:/bin', npm_config_userconfig: '/dev/null',
      npm_config_globalconfig: join(home, 'global.npmrc'), npm_config_registry: 'https://registry.npmjs.org/' },
  })
  await rm(home, { recursive: true })
}

async function antigravity(cwd: string, cache: string, offline: boolean) {
  const source = google[process.arch === 'arm64' ? 'arm64' : 'x64']
  const archive = join(cwd, 'agy.tgz')
  if (offline) {
    const file = join(cache, 'agy-darwin-' + process.arch + '.tgz')
    if (!owned(file, 'file')) throw Error('安装包不可用')
    await copyFile(file, archive)
  } else {
    const response = await fetch(source.url, { redirect:'error', signal:AbortSignal.timeout(300_000) })
    if (!response.ok || !response.body) throw Error('下载失败')
    const reader = response.body.getReader()
    async function* download() {
      let size = 0
      try {
        for (;;) {
          const chunk = await reader.read()
          if (chunk.done) return
          size += chunk.value.byteLength
          if (size > 256 * 1024 * 1024) throw Error('安装包过大')
          yield chunk.value
        }
      } finally { await reader.cancel() }
    }
    await pipeline(download(), createWriteStream(archive, { flags:'wx', mode:0o600 }))
  }
  const hash = createHash('sha512')
  for await (const chunk of createReadStream(archive)) hash.update(chunk)
  if (hash.digest('hex') !== source.sha512) throw Error('安装包校验不通过')
  const dir = await privateDir(join(cwd, 'node_modules'))
  await run('/usr/bin/tar', ['-xzf', archive, 'antigravity'], { cwd:dir, env:{ HOME:cwd, PATH:'/usr/bin:/bin' }, timeout:30_000 })
  await rm(archive)
}

function quoted(text: string) {
  return "'" + text.replaceAll("'", "'\\''") + "'"
}

function launcher(target: string) {
  const prefix = target.endsWith('.js') ? quoted(process.execPath) + ' ' : ''
  return '#!/bin/sh\nexec ' + prefix + '"${0%/*}/../node_modules/' + target + '" "$@"\n'
}

async function launchers(id: Installable, cwd: string) {
  const bin = await privateDir(join(cwd, 'bin'))
  for (const [name, target] of Object.entries(entries(id))) {
    const path = join(cwd, 'node_modules', target)
    if (!owned(path, 'file')) throw Error('缺少程序')
    if (!target.endsWith('.js')) await chmod(path, 0o700)
    await writeFile(join(bin, name), launcher(target), { mode:0o700, flag:'wx' })
  }
}

export async function installProgram(stateDir: string, id: Installable, offline: boolean) {
  if (process.platform !== 'darwin' || !['arm64','x64'].includes(process.arch)) throw Error('暂不支持这个系统')
  const state = realpathSync(stateDir)
  const root = await privateDir(join(state, 'programs'))
  const dest = join(root, id)
  if (lstatSync(dest, { throwIfNoEntry:false })) {
    if (Object.keys(entries(id)).every(name => managedCommand(state, name))) return
    throw Error('已有同名目录，未覆盖')
  }
  const tmp = await mkdtemp(join(root, '.install-'))
  try {
    const cache = offline ? await privateDir(join(state, 'program-cache')) : join(tmp, '.install/cache')
    if (id === 'antigravity') await antigravity(tmp, cache, offline)
    else await nodePackages(id, tmp, cache, offline)
    await launchers(id, tmp)
    await rename(tmp, dest)
  } finally {
    await rm(tmp, { recursive:true, force:true })
  }
}
