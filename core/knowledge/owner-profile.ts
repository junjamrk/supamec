import { createHash } from 'node:crypto'
import { statSync } from 'node:fs'
import { join } from 'node:path'
import type { OwnerMemoryRecord } from '../storage/owner-memory.ts'
import { immutableSet } from '../sdk/collections.ts'
import { containsSecret } from './ingest/document.ts'
import { detectL4OrSecretLeak } from './memfs-guards.ts'
import type { MemFS } from './memfs.ts'

type Section = 'user' | 'soul'
type Address = { owner: string; section: Section; project: string; key: string }
type ProfileRow = OwnerMemoryRecord & { section: Section; brain: 'private'; sensitivity: 'l4' }
type Field = { start: number; end: number; row: ProfileRow }

function pathFor(section: Section): string {
  return section === 'user' ? 'system/human.md' : 'system/soul.md'
}

function field(address: Address, value: string, at: number): ProfileRow {
  const { owner, section, project, key } = address
  const digest = createHash('sha256').update(JSON.stringify([owner, section, project, key, value])).digest('hex')
  return {
    owner, section, project, key, value, id: 'profile_' + digest, updatedAt: at,
    status: 'active', revision: 1, brain: 'private', sensitivity: 'l4', sourceRef: 'private:' + pathFor(section),
  }
}

function parse(memfs: MemFS, owner: string, section: Section) {
  const path = pathFor(section)
  const contents = memfs.readFile('private', path)
  if (contents == null) throw new Error('Missing private system file')
  const at = Math.trunc(statSync(join(memfs.privateBrainDir, path)).mtimeMs)
  const lines = contents.split(/\r?\n/u)
  const entries: Field[] = []
  let locked = false
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!
    if (line.includes('<!-- owner-locked:start -->')) locked = true
    if (line.includes('<!-- owner-locked:end -->')) locked = false
    if (locked) continue
    const match = /^- \[([^\]]{1,120})\] \*\*(.{1,120}?)\*\*: (.*)$/u.exec(line)
    if (!match) continue
    const [, project, key, first] = match
    let end = i + 1
    const value = [first!.replace(/ _\(migrated [0-9T.:\-Z]+\)_$/u, '')]
    while (lines[end]?.startsWith('    ')) value.push(lines[end++]!.slice(4))
    const row = field({ owner, section, project: project!, key: key! }, value.join('\n'), at)
    entries.push({ start: i, end, row })
    i = end - 1
  }
  return { lines, entries, path }
}

export function ownerProfile(memfs: MemFS, owner: string): ProfileRow[] {
  const active = new Map<string, ProfileRow>()
  for (const section of ['user', 'soul'] as const) {
    for (const { row } of parse(memfs, owner, section).entries) {
      active.set(JSON.stringify([section, row.project, row.key]), row)
    }
  }
  return [...active.values()]
}

/** The fields the clients save as "who you are" and the profile card. The owner writes them for assistants to read. */
const IDENTITY_KEYS = immutableSet(['identity', 'owner_profile'])

export function isIdentityField(field: { section: string, key: string }): boolean {
  return field.section === 'user' && IDENTITY_KEYS.has(field.key)
}

/**
 * What the owner wrote about themselves. The file it sits in is private, but this text is meant for the Chief and
 * the twin. Every other profile field stays private.
 */
export function ownerIdentity(memfs: MemFS, owner: string): string {
  if (memfs.readFile('private', pathFor('user')) == null) return ''
  return parse(memfs, owner, 'user').entries.filter(({ row }) => isIdentityField(row) && row.project === 'global')
    .map(({ row }) => row.value.trim()).filter(value => value && !containsSecret(value) && !detectL4OrSecretLeak(value).leaked)
    .join('\n')
}

function replaceField(memfs: MemFS, address: Address, value?: string) {
  const { owner, section, project, key } = address
  const { entries, lines, path } = parse(memfs, owner, section)
  const matches = entries.filter(e => e.row.project === project && e.row.key === key)
  const index = matches[0]?.start ?? (lines.at(-1) === '' ? lines.length - 1 : lines.length)
  for (const { start, end } of matches.reverse()) lines.splice(start, end - start)
  if (value !== undefined) {
    const [first, ...rest] = value.split(/\r?\n/u)
    lines.splice(index, 0, `- [${project}] **${key}**: ${first}`, ...rest.map(s => '    ' + s))
  }
  memfs.writeAndCommit({
    brain: 'private', relPath: path, writer: 'owner', content: lines.join('\n'),
    commitMessage: 'memfs: update private owner profile',
  })
}

export function isSafeProfileField(project: string, key: string, value: string): boolean {
  return !/[\]\r\n\u2028\u2029]/u.test(project) && !/[\r\n\u2028\u2029]|\*\*/u.test(key)
    && !/\r(?!\n)|[\u2028\u2029]/u.test(value)
    && ![project, key, value].some(v => v.includes('<!-- owner-locked:') || v.includes('\0'))
}

export function updateOwnerProfile(memfs: MemFS, address: Address, value: string, at: number) {
  if (!isSafeProfileField(address.project, address.key, value)) throw new Error('Invalid owner profile field')
  const normalized = value.replaceAll('\r\n', '\n')
  replaceField(memfs, address, normalized)
  return field(address, normalized, at)
}

export function removeOwnerProfileField(memfs: MemFS, owner: string, id: string): OwnerMemoryRecord | null {
  const current = ownerProfile(memfs, owner).find(row => row.id === id)
  if (!current) return null
  replaceField(memfs, current)
  return { ...current, status: 'reverted' }
}
