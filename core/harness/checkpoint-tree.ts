// Adapted from T3 Code apps/server/src/vcs/GitVcsDriver.ts (9d2b91c7), MIT.
// Copyright (c) 2026 T3 Tools Inc.
// Changes: capture dirty and unborn worktrees into a separate tree store.
// Roll back only the changed regular files after checking every postimage.
import { immutableSet } from '../sdk/collections.ts'
import { createHash } from 'node:crypto'
import {
  closeSync, constants, copyFileSync, fstatSync, linkSync, lstatSync, mkdirSync, mkdtempSync, openSync, readSync,
  realpathSync, renameSync, rmdirSync, rmSync, unlinkSync, writeFileSync,
} from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { detectL4OrSecretLeak } from '../knowledge/memfs-guards.ts'
import { changesBetween, type Image, loadImages, maxFileBytes, publishTree, worktreeFiles } from './checkpoint-tree/git.ts'

export interface TreeCapture {
  root: string
  repository: string
  tree: string
  ref: string
  omitted?: string[]
}

export interface TreeChangeSet {
  before: TreeCapture
  after: TreeCapture
  files: string[]
}

export class CheckpointConflict extends Error {
  override name = 'CheckpointConflict'
  readonly files: string[] = []
}

function conflict(files: string[]): never {
  const error = new CheckpointConflict('Checkpoint paths no longer match the worktree')
  error.files.push(...files)
  throw error
}

export function isWorktree(root: string): boolean {
  if (!lstatSync(root, { throwIfNoEntry:false })?.isDirectory()) return false
  const marker = lstatSync(join(root, '.git'), { throwIfNoEntry:false })
  return !!marker && (marker.isDirectory() || marker.isFile())
}

function physicalPath(path: string): string {
  const absolute = resolve(path)
  let parent = absolute
  while (!lstatSync(parent, { throwIfNoEntry:false })) parent = dirname(parent)
  return join(realpathSync(parent), relative(parent, absolute))
}

function repositoryPath(root: string, stateRoot: string): string {
  const state = physicalPath(stateRoot)
  const key = createHash('sha256').update(root).digest('hex')
  const repository = join(state, 'checkpoints', key + '.git')
  if (physicalPath(repository) !== repository) throw new Error('Unexpected symlink in checkpoint storage')
  for (const location of [state, repository]) {
    const path = relative(root, location)
    if (path !== '..' && !path.startsWith('..' + sep)) throw new Error('Checkpoint state must be outside the worktree')
  }
  return repository
}

const excludedNames = immutableSet([
  '.git', '.ssh', '.aws', '.gnupg', '.kube', '.docker', '.netrc', '.npmrc', '.pypirc', '.pgpass', '.git-credentials',
])
const sensitiveName = /^(?:\.env|\.checkpoint-|id_(?:rsa|dsa|ecdsa|ed25519)|\.?(?:secrets?|credentials?|tokens?|vault)(?:[._-]|$))/iu
const sensitiveExtension = /\.(?:env|key|pem|p8|p12|pfx|crt|jks|keystore|kdbx|db|sqlite\d?)(?:[.-]|$)/iu
const credential = /(?:^|[^a-z0-9])(?:api[_-]?key|private[_-]?key|token|secret|password|passwd)["']?\s*[:=]\s*["']?[^\s"']{6,}/iu

function eligible(name: string): boolean {
  if (process.platform === 'win32' && /[\\:]/u.test(name)) return false
  return name.split('/').every(part =>
    part !== '' && part !== '.' && part !== '..' && !excludedNames.has(part.toLowerCase())
    && !sensitiveName.test(part) && !sensitiveExtension.test(part))
}

const unsafe = Symbol('unsafe')
type Current = (Image & { mode:number }) | null | typeof unsafe

function readCurrent(root: string, file: string): Current {
  let path = root
  const parts = file.split('/')
  for (const part of parts.slice(0, -1)) {
    path = join(path, part)
    const parent = lstatSync(path, { throwIfNoEntry:false })
    if (!parent) return null
    if (!parent.isDirectory()) return unsafe
  }
  path = join(root, file)
  const entry = lstatSync(path, { throwIfNoEntry:false })
  if (!entry) return null
  if (!entry.isFile() || entry.nlink !== 1 || entry.size > maxFileBytes) return unsafe
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const stat = fstatSync(fd)
    if (stat.dev !== entry.dev || stat.ino !== entry.ino || stat.size !== entry.size) return unsafe
    const bytes = Buffer.alloc(stat.size + 1)
    let offset = 0
    while (offset < bytes.length) {
      const read = readSync(fd, bytes, offset, bytes.length - offset, offset)
      if (!read) break
      offset += read
    }
    if (offset !== stat.size) return unsafe
    return { bytes:bytes.subarray(0, offset), executable:!!(stat.mode & 0o100), mode:stat.mode & 0o777 }
  } finally {
    closeSync(fd)
  }
}

function* images(root: string, files: string[], omitted: Set<string>): Iterable<[string, Image]> {
  for (const file of files) {
    const current = eligible(file) ? readCurrent(root, file) : unsafe
    if (current === null) continue
    if (current !== unsafe) {
      const text = current.bytes.toString('utf8')
      if (!credential.test(text) && !detectL4OrSecretLeak(text).leaked) {
        yield [file, current]
        continue
      }
    }
    omitted.add(file)
  }
}

export async function captureTree(
  root: string, stateRoot: string, checkpointId: string, phase: 'before' | 'after',
): Promise<TreeCapture | null> {
  if (!isWorktree(root)) return null
  if (!/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u.test(checkpointId)
    || (phase !== 'before' && phase !== 'after')) throw new Error('Invalid checkpoint reference')
  root = realpathSync(root)
  const repository = repositoryPath(root, stateRoot)
  const listing = await worktreeFiles(root)
  if (!listing) return null
  const { files, omitted } = listing
  const ref = 'refs/supamec/checkpoints/' + checkpointId + '/' + phase
  const tree = await publishTree(repository, ref, images(root, files, omitted))
  return { root, repository, tree, ref, omitted:[...omitted] }
}

export async function compareTrees(before: TreeCapture, after: TreeCapture): Promise<TreeChangeSet> {
  const changes = await changesBetween(before, after)
  return { before, after, files:changes.map(change => change.file) }
}

function matches(current: Current, after: Image | null): boolean {
  if (current === unsafe || !current || !after) return current === after
  return current.executable === after.executable && current.bytes.equals(after.bytes)
}

// Both operations fail if a newer file already occupies the destination.
function installExclusive(source: string, destination: string): void {
  try {
    linkSync(source, destination)
  } catch (error) {
    if (!(error instanceof Error && 'code' in error &&
      (error.code === 'ENOTSUP' || error.code === 'EOPNOTSUPP' || error.code === 'EPERM'))) throw error
    if (!lstatSync(source).isFile()) throw error
    copyFileSync(source, destination, constants.COPYFILE_EXCL)
  }
}

function applyPlan(root: string, plan: Awaited<ReturnType<typeof loadImages>>): void {
  const scratch: string[] = []
  const created: string[] = []
  const undo: Array<() => void> = []
  const errors: unknown[] = []
  function attempt(action: () => void) {
    try { action() } catch (error) { errors.push(error) }
  }

  try {
    const prepared = plan.map(({ file, before, after }) => {
      const current = readCurrent(root, file)
      if (current === unsafe || !matches(current, after)) conflict([file])
      const path = join(root, file)
      const parent = dirname(path)
      if (!current) {
        const first = mkdirSync(parent, { recursive:true })
        if (first) {
          for (let dir = parent; dir !== root; dir = dirname(dir)) {
            created.push(dir)
            if (dir === first) break
          }
        }
      }
      const dir = mkdtempSync(join(parent, '.checkpoint-'))
      scratch.push(dir)
      const next = join(dir, 'before')
      const backup = join(dir, 'after')
      if (before) {
        const permissions = current?.mode ?? 0o644
        const mode = current?.executable === before.executable ? permissions
          : before.executable ? permissions | ((permissions & 0o444) >> 2) : permissions & ~0o111
        writeFileSync(next, before.bytes, { flag:'wx', mode })
      }
      return { file, path, before, after, dir, next, backup }
    })

    for (const { file, path, before, after, dir, next, backup } of prepared) {
      if (realpathSync(dir) !== dir || !matches(readCurrent(root, file), after)) conflict([file])
      if (after) {
        renameSync(path, backup)
        undo.push(() => {
          if (realpathSync(dir) !== dir || readCurrent(root, file) !== null) conflict([file])
          installExclusive(backup, path)
          unlinkSync(backup)
        })
        if (!matches(readCurrent(root, relative(root, backup)), after)) conflict([file])
      }
      if (before) {
        try {
          installExclusive(next, path)
        } catch (error) {
          if (error instanceof Error && 'code' in error && error.code === 'EEXIST') conflict([file])
          throw error
        }
        undo.push(() => {
          if (realpathSync(dir) !== dir) conflict([file])
          rmSync(next, { force:true })
          if (!matches(readCurrent(root, file), before)) conflict([file])
          unlinkSync(path)
        })
        unlinkSync(next)
      }
    }
    for (const { file, after, backup } of prepared) {
      if (after && !matches(readCurrent(root, relative(root, backup)), after)) conflict([file])
    }
  } catch (error) {
    errors.push(error)
    for (const action of undo.reverse()) attempt(action)
  }

  const failed = errors.length > 0
  for (const dir of scratch) attempt(() => {
    if (realpathSync(dir) !== dir) throw new Error('Checkpoint scratch directory moved')
    rmSync(join(dir, 'before'), { force:true })
    // Retain the original on disk if compensation could not safely put it back.
    const backup = join(dir, 'after')
    if (!failed) rmSync(backup, { force:true })
    else if (lstatSync(backup, { throwIfNoEntry:false })) throw new Error('Checkpoint original retained at ' + backup)
    rmdirSync(dir)
  })
  if (failed) for (const dir of created.sort((a, b) => b.length - a.length)) attempt(() => {
    if (realpathSync(dir) !== dir) throw new Error('Checkpoint parent moved')
    rmdirSync(dir)
  })
  if (errors.length === 1) throw errors[0]
  if (errors[0] instanceof CheckpointConflict) {
    errors[0].cause = new AggregateError(errors.slice(1), 'Checkpoint recovery incomplete')
    throw errors[0]
  }
  if (errors.length) throw new AggregateError(errors, 'Checkpoint rollback or recovery failed')
}

export async function revertTree(changeSet: TreeChangeSet, stateRoot: string): Promise<void> {
  const { before, after, files } = changeSet
  const { root, repository } = before
  if (repositoryPath(root, stateRoot) !== repository) throw new Error('Unexpected checkpoint repository')
  const changes = await changesBetween(before, after)
  const expected = new Set(files)
  if (expected.size !== files.length || changes.length !== files.length ||
      changes.some(({ file }) => !expected.has(file) || !eligible(file))) conflict(files)
  if (!changes.length) return
  const plan = await loadImages(repository, changes)
  if (!isWorktree(root) || realpathSync(root) !== root) conflict(files)
  const conflicts = plan.filter(({ file, after }) => !matches(readCurrent(root, file), after))
  if (conflicts.length) conflict(conflicts.map(change => change.file))
  applyPlan(root, plan)
}
