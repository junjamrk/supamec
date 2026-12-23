import { createHash } from 'node:crypto'
import { createReadStream, lstatSync, realpathSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { executableTarget } from './install.ts'

// 只给复验过的发行包兼容旧安装标识。其余版本仍可启动，两个个人目录始终只读。
// 同一份 0.179.0 和 2.17.0 锁文件。核对内容在探测时完成，不堵住投递计时。
const native = process.arch === 'arm64'
  ? { size: 298985840, sha256: 'dff4bebb18d09865a49a8175b4872cbeebeef752e60cdce0d061fa94ad5ab7bf' }
  : { size: 319283872, sha256: '0dc1100426aba1eaa168a979a71940ee48cdae25e7faa22d1ab2513b70eefc7b' }
const wrapper = { size: 9290, sha256: 'f9b71b1aa583ce0044f5b064997068db96696706e1922eff0dd071e25d9e6004' }
const adapter = { size: 2450069, sha256: '812b89aafbf686423fce75a108e2d62b9d074f28f91141361ddc2b188e63e008' }

async function verified(path: () => string, pin: typeof native) {
  try {
    const file = path()
    const before = lstatSync(file, { bigint: true })
    if (!before.isFile() || before.size !== BigInt(pin.size) || (before.mode & 0o022n)) return
    const hash = createHash('sha256')
    for await (const data of createReadStream(file)) hash.update(data)
    if (hash.digest('hex') !== pin.sha256) return
    return () => {
      try {
        if (path() !== file) return false
        const now = lstatSync(file, { bigint: true })
        return before.dev === now.dev && before.ino === now.ino && before.ctimeNs === now.ctimeNs
      } catch { return false }
    }
  } catch { return }
}

export async function codexIdentity(command: string, acp?: string) {
  if (process.platform !== 'darwin') return
  const target = () => executableTarget(command)
  const script = await verified(target, wrapper)
  const cli = await verified(script ? () => {
    const name = '@openai/codex-darwin-' + process.arch + '/package.json'
    const folder = dirname(createRequire(target()).resolve(name))
    const cpu = process.arch === 'arm64' ? 'aarch64' : 'x86_64'
    return realpathSync(join(folder, 'vendor', cpu + '-apple-darwin', 'bin/codex'))
  } : target, native)
  if (!cli) return
  const bridge = acp && await verified(() => executableTarget(acp), adapter)
  const reader = () => (!script || script()) && cli()
  return { reader, assistant: () => Boolean(bridge && bridge() && reader()) }
}
