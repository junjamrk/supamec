import { spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import type { SpawnProcessFn } from '../acp-adapter.ts'
import { piReadOnly } from './catalog.ts'

// pi-acp 只接收一个可执行路径。限制它启动的 Pi，不能靠提示词要求工具保持只读。
export const spawnReadOnlyPi: SpawnProcessFn = (command, args, options) => {
  const { HOME, PI_ACP_PI_COMMAND: executable, PATH, LANG, LC_ALL, TMPDIR } = options.env ?? {}
  if (!HOME || !isAbsolute(HOME) || !executable || !isAbsolute(executable)) throw Error('Pi 的启动环境不完整')
  const root = mkdtempSync(join(tmpdir(), 'supamec-pi-'))
  const cleanup = () => rmSync(root, { force: true, recursive: true })
  try {
    const config = join(root, '.pi', 'agent')
    mkdirSync(config, { recursive: true, mode: 0o700 })
    writeFileSync(join(config, 'settings.json'), JSON.stringify({ quietStartup: true, enableSkillCommands: false }), { mode: 0o600 })
    const wrapper = join(root, 'pi')
    writeFileSync(wrapper, [
      '#!/bin/sh',
      'test "$1" = --version && exec "$SUPAMEC_PI" --version',
      'test "$1" = --mode && test "$2" = rpc && test "$3" = --no-themes && test "$#" = 3 || exit 64',
      'cd "$HOME" || exit 64',
      'exec "$SUPAMEC_PI" --agent-dir "$SUPAMEC_PI_HOME" ' + piReadOnly.join(' ') + ' --mode rpc',
      '',
    ].join('\n'), { mode: 0o700, flag: 'wx' })
    const child = spawn(command, args, {
      ...options, env: {
        HOME: root, TMPDIR, PATH, LANG, LC_ALL, PI_OFFLINE: '1', PI_SKIP_VERSION_CHECK: '1', NO_BROWSER:'1',
        PI_ACP_PI_COMMAND: wrapper, SUPAMEC_PI: executable, SUPAMEC_PI_HOME: join(HOME, '.pi', 'agent'),
      },
    })
    child.once('close', cleanup)
    return child
  } catch (error) {
    cleanup()
    throw error
  }
}
