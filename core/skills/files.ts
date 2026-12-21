import { createHash } from 'node:crypto'
import {
  closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync,
} from 'node:fs'
import { basename, dirname, isAbsolute, join, parse, sep } from 'node:path'

export const digest = (data: string | Buffer) => createHash('sha256').update(data).digest('hex')
export const entryAt = (path: string) => lstatSync(path, { throwIfNoEntry: false })

export function checkLocalPath(path: string): void {
  if (!isAbsolute(path) || path.includes('\0') || path.split(/[\\/]/u).includes('..')) {
    throw new Error(`Unsafe skill path: ${path}`)
  }
}

/** Check existing parents before creating missing children, including when the leaf is absent. */
export function skillDirectory(path: string, create = false): boolean {
  checkLocalPath(path)
  let current = parse(path).root
  for (const segment of path.slice(current.length).split(sep)) {
    if (!segment) continue
    current = join(current, segment)
    const entry = entryAt(current)
    if (!entry) {
      if (!create) return false
      mkdirSync(current, { mode: 0o700 })
    } else if (!entry.isDirectory()) {
      if (process.platform === 'darwin' && (current === '/tmp' || current === '/var')
        && realpathSync.native(current) === '/private' + current) continue
      throw new Error(`Unsafe skill directory: ${current}`)
    }
  }
  return true
}

export function readSkillFile(path: string) {
  if (!skillDirectory(dirname(path))) return null
  const before = entryAt(path)
  if (!before) return null
  if (!before.isFile() || before.nlink !== 1) throw new Error(`Unsafe skill file: ${path}`)
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const stat = fstatSync(fd)
    if (!stat.isFile() || stat.ino !== before.ino || stat.dev !== before.dev || !skillDirectory(dirname(path))) {
      throw new Error(`Skill file changed during open: ${path}`)
    }
    return { data: readFileSync(fd), stat }
  } finally {
    closeSync(fd)
  }
}

export function packSkillPath(entry: string): string {
  return entry === 'SKILL.md' || entry.endsWith('/SKILL.md') ? entry : entry + '/SKILL.md'
}

export function skillFiles(root: string): string[] {
  if (basename(root) === 'SKILL.md') return [root]
  if (!skillDirectory(root)) return []
  const children = readdirSync(root, { withFileTypes: true })
    .filter(entry => entry.isDirectory() && !entry.name.startsWith('.'))
    .map(entry => join(root, entry.name, 'SKILL.md')).sort()
  return [join(root, 'SKILL.md'), ...children]
}
