// Adapted from Orca d337d7a, skill-placement-copy.ts.
// Copyright (c) 2026 Lovecast Inc. MIT, see third_party/orca/LICENSE.
// Stage and verify the full directory before rename. Links are never copied.
import {
  closeSync, fchmodSync, mkdirSync, mkdtempSync, openSync, readdirSync, renameSync, rmSync, writeFileSync,
} from 'node:fs'
import { dirname, join } from 'node:path'
import { digest, entryAt, readSkillFile, skillDirectory } from './files.ts'

type SkillTree = Map<string, { data: Buffer; mode: number } | null>

export function markdownTree(markdown: string): SkillTree {
  return new Map([['SKILL.md', { data: Buffer.from(markdown), mode: 0o600 }]])
}

export function readTree(dir: string, builtin = false): SkillTree {
  const files: SkillTree = new Map()
  function walk(path: string, prefix: string) {
    if (!skillDirectory(path)) throw new Error(`Missing skill directory: ${path}`)
    for (const item of readdirSync(path, { withFileTypes: true })) {
      if (builtin && item.name.startsWith('.')) continue
      const full = join(path, item.name)
      const key = prefix + item.name
      if (item.isDirectory()) {
        if (builtin && entryAt(join(full, 'SKILL.md'))) continue
        files.set(key, null)
        walk(full, key + '/')
      } else {
        const file = readSkillFile(full)
        if (!file) throw new Error(`Missing skill file: ${full}`)
        files.set(key, { data: file.data, mode: file.stat.mode & 0o777 })
      }
    }
  }
  walk(dir, '')
  return files
}

export function treeDigest(files: SkillTree): string {
  return digest(JSON.stringify([...files.keys()].sort().map(path => {
    const file = files.get(path)
    return file ? [path, file.mode, digest(file.data)] : [path]
  })))
}

export function installTree(path: string, files: SkillTree, expected: string): void {
  skillDirectory(dirname(path), true)
  const stage = mkdtempSync(join(dirname(path), '.supamec-stage-'))
  try {
    for (const [key, file] of files) {
      if (key.split('/').some(part => !part || part === '.' || part === '..' || /[\\:\0]/u.test(part))) {
        throw new Error(`Unsafe skill resource: ${key}`)
      }
      const target = join(stage, key)
      if (!skillDirectory(dirname(target))) throw new Error('Missing skill resource parent')
      if (!file) {
        mkdirSync(target, { mode: 0o700 })
      } else {
        const fd = openSync(target, 'wx', 0o600)
        try {
          writeFileSync(fd, file.data)
          fchmodSync(fd, file.mode)
        } finally {
          closeSync(fd)
        }
      }
    }
    if (treeDigest(readTree(stage)) !== expected) throw new Error('Skill copy verification failed')
    if (entryAt(path)) throw new Error(`Skill destination already exists: ${path}`)
    renameSync(stage, path)
  } catch (error) {
    rmSync(stage, { recursive: true, force: true })
    throw error
  }
}
