// Adapted from T3 Code apps/server/src/vcs/GitVcsDriver.ts (9d2b91c7), MIT.
// Copyright (c) 2026 T3 Tools Inc.
// Changes: stage vetted raw bytes in a private bare repository, publish trees
// directly under hidden refs, and read both images without touching HEAD.
import { execFile } from 'node:child_process'
import { mkdirSync, mkdtempSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import type { TreeCapture } from '../checkpoint-tree.ts'

export const maxFileBytes = 8 * 1024 * 1024
const maxTreeBytes = 64 * 1024 * 1024
const maxFiles = 20_000
const oid = /^[0-9a-f]{40}$/
const decode = new TextDecoder('utf8', { fatal:true, ignoreBOM:true })
const execute = promisify(execFile)

interface GitOptions {
  repository?: string
  index?: string
  input?: string
  maxBuffer?: number
}

async function git(cwd: string, args: string[], options: GitOptions = {}): Promise<Buffer> {
  const command = execute('git', [
    '--no-pager', '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false',
    '-c', 'protocol.allow=never',
    ...(options.repository ? ['--git-dir=' + options.repository] : []), ...args,
  ], {
    cwd, encoding:'buffer', maxBuffer:options.maxBuffer ?? 16 * 1024 * 1024, timeout:30_000,
    env:{
      LC_ALL:'C', GIT_CONFIG_NOSYSTEM:'1', GIT_CONFIG_GLOBAL:'/dev/null', GIT_ATTR_NOSYSTEM:'1',
      GIT_OPTIONAL_LOCKS:'0', GIT_TERMINAL_PROMPT:'0', GIT_ALLOW_PROTOCOL:'',
      GIT_NO_LAZY_FETCH:'1', GIT_NO_REPLACE_OBJECTS:'1',
      ...(options.index ? { GIT_INDEX_FILE:options.index } : {}),
    },
  })
  let inputError: Error | undefined
  command.child.stdin?.on('error', error => { inputError = error }).end(options.input)
  const { stdout } = await command
  if (inputError) throw inputError
  return stdout
}

function records(output: Buffer): string[] {
  if (!output.length) return []
  if (output.at(-1) !== 0) throw new Error('Truncated Git path list')
  return decode.decode(output.subarray(0, -1)).split('\0')
}

export async function worktreeFiles(root: string) {
  const list = (args: string[]) => git(root, [
    '--work-tree=' + root, 'ls-files', ...args, '--exclude-standard', '-z', '--',
  ], { repository:join(root, '.git') })
  let output: Buffer
  try {
    output = await list(['--cached', '--others'])
  } catch (error) {
    if (error instanceof Error && 'stderr' in error && /^fatal: (?:not a git repository|invalid gitfile format):/u.test(String(error.stderr))) return null
    throw error
  }
  const files = new Set(records(output))
  const omitted = new Set(records(await list(['--others', '--ignored', '--directory'])))
  if (files.size + omitted.size > maxFiles) throw new Error('Too many checkpoint paths')
  return { files:[...files], omitted }
}

async function ensureRepository(repository: string): Promise<void> {
  if (statSync(repository, { throwIfNoEntry:false })) return
  const parent = dirname(repository)
  mkdirSync(parent, { recursive:true, mode:0o700 })
  const temp = mkdtempSync(join(parent, 'init-'))
  try {
    await git(temp, ['init', '--bare', '--quiet', '--template=', '--object-format=sha1', '.'])
    try {
      renameSync(temp, repository)
    } catch (error) {
      // Another capture can finish initializing this worktree's store first.
      if (!(error instanceof Error && 'code' in error && (error.code === 'EEXIST' || error.code === 'ENOTEMPTY'))) throw error
    }
  } finally {
    rmSync(temp, { recursive:true, force:true })
  }
}

export interface Image {
  bytes: Buffer
  executable: boolean
}

export async function publishTree(
  repository: string, ref: string, images: Iterable<[string, Image]>,
): Promise<string> {
  await ensureRepository(repository)
  const scratch = mkdtempSync(join(repository, 'capture-'))
  const index = join(scratch, 'index')
  try {
    const entries: { name:string, mode:string }[] = []
    let size = 0
    for (const [name, image] of images) {
      size += image.bytes.length
      if (size > maxTreeBytes) throw new Error('Checkpoint exceeds size limit')
      writeFileSync(join(scratch, String(entries.length)), image.bytes, { mode:0o600, flag:'wx' })
      entries.push({ name, mode:image.executable ? '100755' : '100644' })
    }
    if (entries.length) {
      // --stdin-paths is line-oriented. Only generated names go through it.
      const input = entries.map((_, i) => i + '\n').join('')
      const output = await git(scratch, ['hash-object', '-w', '--no-filters', '--stdin-paths'], { repository, input })
      const hashes = output.toString().trimEnd().split('\n')
      if (hashes.length !== entries.length || !hashes.every(hash => oid.test(hash))) throw new Error('Invalid blob list')
      await git(scratch, ['update-index', '-z', '--index-info'], {
        repository, index, input:entries.map(({ name, mode }, i) => mode + ' ' + hashes[i] + '\t' + name + '\0').join(''),
      })
    }
    const tree = (await git(scratch, ['write-tree'], { repository, index })).toString().trim()
    if (!oid.test(tree)) throw new Error('Invalid checkpoint tree')
    await git(repository, ['update-ref', '--no-deref', ref, tree, ''], { repository })
    return tree
  } finally {
    rmSync(scratch, { recursive:true, force:true })
  }
}

interface Blob {
  hash: string
  executable: boolean
}

function blob(mode: string | undefined, hash: string | undefined): Blob | null {
  if (mode === '000000' && hash === '0'.repeat(40)) return null
  if ((mode !== '100644' && mode !== '100755') || !hash || !oid.test(hash)) throw new Error('Invalid checkpoint entry')
  return { hash, executable:mode === '100755' }
}

interface Change {
  file: string
  before: Blob | null
  after: Blob | null
}

function isOmitted(file: string, omitted: Set<string>): boolean {
  for (let i = file.indexOf('/'); i !== -1; i = file.indexOf('/', i + 1)) {
    if (omitted.has(file.slice(0, i))) return true
  }
  return omitted.has(file)
}

export async function changesBetween(before: TreeCapture, after: TreeCapture): Promise<Change[]> {
  const { repository } = before
  if (before.root !== after.root || repository !== after.repository || !oid.test(before.tree) || !oid.test(after.tree)) {
    throw new Error('Invalid checkpoint pair')
  }
  const fields = records(await git(repository, [
    'diff-tree', '-r', '-z', '--raw', '--no-commit-id', '--no-abbrev', '--no-renames',
    '--no-ext-diff', '--no-textconv', before.tree, after.tree, '--',
  ], { repository }))
  // A path outside either snapshot's coverage is neither an addition nor a deletion.
  const omitted = new Set([...(before.omitted ?? []), ...(after.omitted ?? [])].map(path => path.replace(/\/$/u, '')))
  const changes: Change[] = []
  for (let i = 0; i < fields.length; i += 2) {
    const header = fields[i]
    const file = fields[i + 1]
    if (!header?.startsWith(':') || !file) throw new Error('Invalid checkpoint diff')
    if (isOmitted(file, omitted)) continue
    const [from, to, oldHash, newHash] = header.slice(1).split(' ')
    changes.push({ file, before:blob(from, oldHash), after:blob(to, newHash) })
  }
  return changes
}

export async function loadImages(repository: string, changes: Change[]) {
  const hashes = new Set<string>()
  for (const { before, after } of changes) {
    if (before) hashes.add(before.hash)
    if (after) hashes.add(after.hash)
  }
  const output = await git(repository, ['cat-file', '--batch'], {
    repository, input:[...hashes].map(hash => hash + '\n').join(''),
    maxBuffer:2 * maxTreeBytes + maxFiles * 128,
  })
  const bytes = new Map<string, Buffer>()
  let offset = 0
  for (const hash of hashes) {
    const end = output.indexOf(10, offset)
    const [id, type, length] = output.toString('ascii', offset, end).split(' ')
    const size = Number(length)
    if (end < 0 || id !== hash || type !== 'blob' || !Number.isSafeInteger(size) || size < 0 || size > maxFileBytes) {
      throw new Error('Invalid checkpoint blob')
    }
    offset = end + 1 + size
    if (output[offset] !== 10) throw new Error('Truncated checkpoint blob')
    bytes.set(hash, output.subarray(end + 1, offset))
    offset++
  }
  function image(entry: Blob | null): Image | null {
    if (!entry) return null
    const data = bytes.get(entry.hash)
    if (!data) throw new Error('Missing checkpoint blob')
    return { bytes:data, executable:entry.executable }
  }
  return changes.map(({ file, before, after }) => ({ file, before:image(before), after:image(after) }))
}
