import { spawn } from 'node:child_process'
import { realpathSync } from 'node:fs'
import { join } from 'node:path'
import type { SpawnProcessFn } from '../acp-adapter.ts'

// 即使只查询登录状态，程序也可能在个人目录里建立备份。
const readOnlySettings = [
  '(version 1)(allow default)',
  '(deny file-write* (subpath (param "CLAUDE")) (subpath (param "CODEX")) (literal (param "CLAUDE_JSON")))',
].join('\n')

export function programLaunch(command: string, args: readonly string[], home = process.env.HOME) {
  if (process.platform !== 'darwin' || !home) return { command, args }
  const root = realpathSync(home)
  return {
    command: '/usr/bin/sandbox-exec',
    args: ['-D', 'CLAUDE=' + join(root, '.claude'), '-D', 'CODEX=' + join(root, '.codex'),
      '-D', 'CLAUDE_JSON=' + join(root, '.claude.json'), '-p', readOnlySettings, command, ...args],
  }
}

// Codex 自己就有沙盒，macOS 拒绝嵌套，外套会让它连 cat 都执行不了。
// 订阅按 Q88 复用它自己的登录目录，产品不写 config.toml 和 auth.json。
export const spawnWithProtectedSettings: SpawnProcessFn = (command, args, options) => {
  if (options.env?.CODEX_PATH) return spawn(command, args, options)
  const launch = programLaunch(command, args, options.env?.HOME)
  return spawn(launch.command, launch.args, options)
}
