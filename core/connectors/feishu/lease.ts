import { createHash } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

/** SQLite's file lock is released by the kernel when its process exits. The key is shared
 * across Core workspaces using the same account. Older SDK clients keep their own lock. */
export function takeFeedLease(identity: string) {
  const directory = join(tmpdir(), 'aiu-feishu-feeds-' + (process.getuid?.() ?? 'user'))
  mkdirSync(directory, { recursive:true, mode:0o700 })
  const key = createHash('sha256').update(identity).digest('hex')
  const db = new DatabaseSync(join(directory,key + '.sqlite'))
  try { db.exec('BEGIN IMMEDIATE') } catch {
    db.close()
    throw new Error('Another Core already owns this account feed')
  }
  return () => db.close()
}
