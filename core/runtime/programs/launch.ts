import { spawn } from 'node:child_process'
import { readdirSync, realpathSync, statSync } from 'node:fs'
import { join, sep } from 'node:path'
import type { SpawnProcessFn } from '../acp-adapter.ts'

function resolved(path: string) {
  try { return realpathSync(path) } catch { return path }
}

// 即使只查询登录状态，程序也可能在个人目录里建立备份。
// dotfiles 工具常把这些路径链接到别处，只禁字面路径会落空，所以连目标一起禁，
// 两个目录里一层内的链接也要跟到目标。
function settingsPaths(root: string) {
  const targets = new Map<string, boolean>()
  const add = (path: string, folder: boolean) => { targets.set(path, (targets.get(path) ?? false) || folder) }
  for (const name of ['.claude', '.codex']) {
    const path = join(root, name)
    const real = resolved(path)
    add(path, true)
    add(real, true)
    try {
      for (const child of readdirSync(real, { withFileTypes: true })) {
        if (!child.isSymbolicLink()) continue
        const target = resolved(join(real, child.name))
        if (!target.startsWith(real + sep)) add(target, statSync(target, { throwIfNoEntry: false })?.isDirectory() ?? false)
      }
    } catch { /* 目录可能还不存在 */ }
  }
  const json = join(root, '.claude.json')
  add(json, false)
  add(resolved(json), false)
  return [...targets].map(([path, folder]) => ({ path, folder }))
}

export function programLaunch(command: string, args: readonly string[], home = process.env.HOME) {
  if (process.platform !== 'darwin' || !home) return { command, args }
  const settings = settingsPaths(realpathSync(home))
  const deny = settings.map(({ folder }, index) => '(' + (folder ? 'subpath' : 'literal') + ' (param "P' + index + '"))')
  return {
    command: '/usr/bin/sandbox-exec',
    args: [...settings.flatMap(({ path }, index) => ['-D', 'P' + index + '=' + path]),
      '-p', '(version 1)(allow default)\n(deny file-write* ' + deny.join(' ') + ')', command, ...args],
  }
}

// Codex 自己就有沙盒，macOS 拒绝嵌套，外套会让它连 cat 都执行不了。
// 订阅按 Q88 复用它自己的登录目录，产品不写 config.toml 和 auth.json。
export const spawnWithProtectedSettings: SpawnProcessFn = (command, args, options) => {
  if (options.env?.CODEX_PATH) return spawn(command, args, options)
  const launch = programLaunch(command, args, options.env?.HOME)
  return spawn(launch.command, launch.args, options)
}
