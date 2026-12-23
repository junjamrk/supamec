import { spawn } from 'node:child_process'
import { lstatSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { SpawnProcessFn } from '../acp-adapter.ts'

// 即使只查询登录状态，程序也可能在个人目录里建立备份。
const readOnlySettings = [
  '(version 1)(allow default)',
  '(deny file-write* (subpath (param "CLAUDE")) (subpath (param "CODEX")) (literal (param "CLAUDE_JSON")))',
].join('\n')

// Codex 0.179.0 在启动时总是以读写模式打开 installation_id，即使只读出已有的 UUID。
// 它会重建缺失或无效的标识，或改掉非 0644 的权限。这几种情况只用独立目录。
// 只核对这一项非凭据的格式，不查看登录凭据、账号或设置。
function reusableId(root: string) {
  const path = join(root, '.codex', 'installation_id')
  try {
    const info = lstatSync(path)
    if (!info.isFile() || info.nlink !== 1 || info.uid !== process.getuid?.() || (info.mode & 0o777) !== 0o644 ||
      realpathSync(path) !== path || (info.size !== 36 && info.size !== 37)) return false
    return /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\n?$/iu.test(readFileSync(path,'utf8'))
  } catch { return false }
}

// 不复制登录目录。只有订阅路径会用，密钥接入有自己的短期环境。
export function codexSubscription(home: string | undefined, state: string, verified?: () => boolean) {
  if (!home || process.platform !== 'darwin') return
  const root = realpathSync(home)
  const existing = reusableId(root)
  const reuse = existing && verified?.() === true
  return { reuse, env: { CODEX_SQLITE_HOME: state, CODEX_HOME: existing ? join(root, '.codex') : state } }
}

export function programLaunch(command: string, args: readonly string[], home = process.env.HOME, reuseId = false) {
  if (process.platform !== 'darwin' || !home) return { command, args }
  const root = realpathSync(home)
  const reuse = reuseId && reusableId(root)
  const profile = reuse ? readOnlySettings + '\n(allow file-write-data (literal (param "INSTALLATION")))' : readOnlySettings
  return {
    command: '/usr/bin/sandbox-exec',
    args: ['-D', 'CLAUDE=' + join(root, '.claude'), '-D', 'CODEX=' + join(root, '.codex'),
      ...(reuse ? ['-D', 'INSTALLATION=' + join(root,'.codex','installation_id')] : []),
      '-D', 'CLAUDE_JSON=' + join(root, '.claude.json'), '-p', profile, command, ...args],
  }
}

export const spawnWithProtectedSettings = (verified?: () => boolean): SpawnProcessFn => (command, args, options) => {
  const home = options.env?.HOME
  const root = options.env?.CODEX_PATH ? mkdtempSync(join(tmpdir(), 'supamec-codex-')) : undefined
  const cleanup = () => { if (root) rmSync(root, { recursive: true, force: true }) }
  try {
    const codex = root ? codexSubscription(home, root, verified) : undefined
    const launch = programLaunch(command, args, home, codex?.reuse)
    const child = spawn(launch.command, launch.args, codex ? { ...options, env:{ ...options.env, ...codex.env } } : options)
    child.once('close', cleanup)
    return child
  } catch (error) {
    cleanup()
    throw error
  }
}
