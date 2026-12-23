// Placement adapted from Orca d337d7a, bundled-skill-targets.ts and skill-placement-copy.ts.
// Copyright (c) 2026 Lovecast Inc. MIT, see third_party/orca/LICENSE.
// Only the private ledger authorizes a replacement. No paths are taken from the ledger.
import { randomUUID } from 'node:crypto'
import { readlinkSync, renameSync, rmSync, symlinkSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { checkLocalPath, digest, entryAt, skillDirectory, skillFiles } from './files.ts'
import { parseSkillMarkdown, readSkillSummary } from './parse.ts'
import { globalSkillRoots } from './providers.ts'
import {
  identity, publicationDir, readPublication, savePublication, type Placement, type Publication,
} from './publication-state.ts'
import { installTree, markdownTree, readTree, treeDigest } from './skill-tree.ts'
import type { SkillSummary } from './types.ts'

export interface ManagedSkill {
  name: string
  source: 'builtin' | 'learned'
  markdown: string
  revision: string
}

export interface SkillPublication {
  revision: string
  path: string
  backups: string[]
}

export class SkillConflictError extends Error {}

type Version = { files: ReturnType<typeof readTree>; hash: string }
type Target = { id: string; path: string; previous?: Placement }
type Change = { target: Target; backup?: string; installed?: Placement }

function validate(name: string, revision: string) {
  if (typeof name !== 'string' || !/^[\p{L}\p{N}_][\p{L}\p{N}_.-]{0,159}$/u.test(name)
    || name.includes('..') || name.endsWith('.') || Buffer.byteLength(name) > 255) {
    throw new Error('Invalid skill name')
  }
  if (typeof revision !== 'string' || !/^[\p{L}\p{N}_][\p{L}\p{N}_.:@+-]{0,255}$/u.test(revision)
    || revision.includes('..')) throw new Error('Invalid skill revision')
}

function plan(home: string, stateDir: string, state: Publication, rollback: boolean): Target[] {
  const targets: Target[] = []
  const roots = [...globalSkillRoots(home), { id: 'mec', dir: join(stateDir, 'skills'), place: false }]
  const canonical = join(home, '.agents', 'skills', state.name)
  for (const { id, dir, place } of roots) {
    const previous = state.placements.find(item => item.id === id)
    if (rollback && !previous) continue
    if (id !== 'shared' && !skillDirectory(dirname(dir))) continue
    const path = join(dir, state.name)
    const exists = skillDirectory(dir)
    const entry = exists && entryAt(path)
    if (entry && (!previous || identity(path) !== previous.identity
      || (previous.kind === 'link'
        ? !entry.isSymbolicLink() || readlinkSync(path) !== canonical
        : !entry.isDirectory()))) {
      throw new SkillConflictError(`Unmanaged skill destination: ${path}`)
    }
    if (!rollback && exists) {
      // A user skill may declare the same name under a different folder.
      for (const file of skillFiles(dir)) {
        if (dirname(file) === path || !entryAt(file)?.isFile()) continue
        const skill = readSkillSummary(file, { dir, layer: 'user' })
        if (skill?.name === state.name) throw new SkillConflictError(`Skill name in use: ${file}`)
      }
    }
    if (place) targets.push({ id, path, previous: entry ? previous : undefined })
  }
  return targets
}

function install(target: Target, canonical: string, version: Version): Placement {
  const { id, path } = target
  skillDirectory(dirname(path), true)
  if (id !== 'shared') {
    try {
      symlinkSync(canonical, path, 'dir')
      return { id, kind: 'link', identity: identity(path) }
    } catch (error) {
      if (!(error instanceof Error && 'code' in error
        && ['EPERM', 'EACCES', 'ENOTSUP', 'ENOSYS', 'EOPNOTSUPP'].includes(String(error.code)))) throw error
    }
  }
  installTree(path, version.files, version.hash)
  return { id, kind: 'copy', identity: identity(path) }
}

function moveAside(path: string, owner: Placement): string {
  if (!skillDirectory(dirname(path)) || identity(path) !== owner.identity) {
    throw new SkillConflictError(`Skill changed: ${path}`)
  }
  const backup = join(dirname(path), '.supamec-backup-' + randomUUID())
  renameSync(path, backup)
  return backup
}

function discardUnchanged(path: string, owner: Placement, hash: string | undefined): boolean {
  try {
    if (!skillDirectory(dirname(path)) || identity(path) !== owner.identity) return false
    if (owner.kind === 'copy' && treeDigest(readTree(path)) !== hash) return false
    rmSync(path, { recursive: true })
    return true
  } catch {
    return false
  }
}

interface PlacementUpdate {
  targets: Target[]
  canonical: string
  version: Version | null
  state: Publication
  dir: string
  previousHash?: string
  retry?: boolean
  beforeRemoval?: () => void
}

function replaceTargets({ targets, canonical, version, state, dir, previousHash, retry, beforeRemoval }: PlacementUpdate) {
  const changes: Change[] = []
  // 仅更新共享目录时，旧版创建的链接仍由原账本识别，既不重写也不删除。
  const placements: Placement[] = state.placements.filter(old => !targets.some(target => target.id === old.id))
  try {
    for (const target of targets) {
      const { path, previous } = target
      if (previous?.kind === 'copy') readTree(path)
      if (previous && version && (previous.kind === 'link' || retry)) {
        placements.push(previous)
        continue
      }
      const change: Change = { target }
      changes.push(change)
      if (previous) {
        change.backup = moveAside(path, previous)
        if (identity(change.backup) !== previous.identity) throw new SkillConflictError(`Skill changed: ${path}`)
      }
      if (version) {
        change.installed = install(target, canonical, version)
        placements.push(change.installed)
      }
    }
    if (!version) beforeRemoval?.()
    savePublication(dir, { ...state, placements })
  } catch (error) {
    for (const { target, installed, backup } of changes.reverse()) {
      if (!skillDirectory(dirname(target.path))) continue
      if (installed && entryAt(target.path) && identity(target.path) === installed.identity) {
        const aborted = moveAside(target.path, installed)
        discardUnchanged(aborted, installed, version?.hash)
      }
      if (backup && !entryAt(target.path)) renameSync(backup, target.path)
    }
    throw error
  }
  const backups: string[] = []
  for (const { target, backup } of changes) {
    if (backup && target.previous && !discardUnchanged(backup, target.previous, previousHash)) backups.push(backup)
  }
  return backups
}

export class SkillPublisher {
  private readonly home: string
  private readonly stateDir: string

  private readonly sharedOnly: boolean

  constructor(options: { home?: string; stateDir: string; sharedOnly?: boolean }) {
    this.sharedOnly = options.sharedOnly === true
    const home = options.home ?? homedir()
    checkLocalPath(home)
    checkLocalPath(options.stateDir)
    this.home = resolve(home)
    this.stateDir = resolve(options.stateDir)
  }

  publish(input: ManagedSkill): SkillPublication {
    return this.publishTree(input, markdownTree(input.markdown))
  }

  publishBuiltin(skill: Pick<SkillSummary, 'name' | 'dir'>): SkillPublication {
    const files = readTree(skill.dir, true)
    const markdown = files.get('SKILL.md')?.data.toString('utf8')
    if (!markdown) throw new Error(`Missing builtin skill: ${skill.name}`)
    return this.publishTree({ name: skill.name, source: 'builtin', revision: treeDigest(files), markdown }, files)
  }

  private targets(state: Publication, rollback: boolean) {
    const targets = plan(this.home, this.stateDir, state, rollback)
    return this.sharedOnly ? targets.filter(target => target.id === 'shared') : targets
  }

  private publishTree(input: ManagedSkill, files: Version['files']): SkillPublication {
    const { name, source, revision, markdown } = input
    validate(name, revision)
    const declared = parseSkillMarkdown(markdown).frontmatter.name
    if (!markdown.trim() || (source !== 'builtin' && source !== 'learned')
      || (declared !== undefined && (typeof declared !== 'string' || declared.trim() !== name))) {
      throw new Error('Invalid managed skill')
    }
    const state: Publication = readPublication(this.stateDir, name)
      ?? { name, source, history: [], versions: {}, placements: [] }
    if (state.source !== source) throw new SkillConflictError(`Skill already belongs to ${state.source}: ${name}`)
    const targets = this.targets(state, false)
    const dir = publicationDir(this.stateDir, name)
    const key = digest(revision)
    const snapshot = join(dir, key)
    const hash = treeDigest(files)
    const current = state.history.at(-1)
    const previousHash = current && state.versions[digest(current)]
    if (state.versions[key] && state.versions[key] !== hash) throw new Error('Skill revision is immutable')
    if (skillDirectory(snapshot)) {
      if (treeDigest(readTree(snapshot)) !== hash) throw new Error('Skill revision content mismatch')
    } else {
      installTree(snapshot, files, hash)
    }
    state.versions[key] = hash
    if (current !== revision) state.history.push(revision)
    const canonical = join(this.home, '.agents', 'skills', name)
    const backups = replaceTargets({
      targets, canonical, version: { files, hash }, state, dir, previousHash, retry: current === revision,
    })
    return { revision, path: join(canonical, 'SKILL.md'), backups }
  }

  rollback(name: string, revision: string, beforeRemoval?: () => void) {
    validate(name, revision)
    const state = readPublication(this.stateDir, name)
    if (!state || state.history.at(-1) !== revision) throw new SkillConflictError('Skill revision is not active')
    const targets = this.targets(state, true)
    const dir = publicationDir(this.stateDir, name)
    state.history.pop()
    const prior = state.history.at(-1)
    let version: Version | null = null
    if (prior) {
      const files = readTree(join(dir, digest(prior)))
      const hash = treeDigest(files)
      if (state.versions[digest(prior)] !== hash) throw new Error('Skill rollback content mismatch')
      version = { files, hash }
    }
    const canonical = join(this.home, '.agents', 'skills', name)
    const backups = replaceTargets({
      targets, canonical, version, state, dir, previousHash: state.versions[digest(revision)], beforeRemoval,
    })
    return { revision: prior ?? null, path: join(canonical, 'SKILL.md'), backups }
  }
}
