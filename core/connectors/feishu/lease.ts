import { createHash } from 'node:crypto'
import { lstatSync, mkdirSync } from 'node:fs'
import { userInfo } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

/** SQLite's file lock is released by the kernel when its process exits. The key is shared
 * across Core workspaces using the same account. Older SDK clients keep their own lock. */
export function takeFeedLease(identity: string) {
  const user = userInfo()
  // Core workspaces may launch with different TMPDIRs. Use a single per-OS-user location.
  const directory = process.platform === 'win32' ? join(user.homedir,'AppData','Local','SupaMec Spy','Feed leases') :
    join('/tmp','smc-feishu-feeds-' + user.uid)
  mkdirSync(directory, { recursive:true, mode:0o700 })
  const stat = lstatSync(directory)
  if (!stat.isDirectory() || (process.platform !== 'win32' && (stat.uid !== user.uid || (stat.mode & 0o077) !== 0))) {
    throw new Error('Private Feishu lease directory unavailable')
  }
  const key = createHash('sha256').update(identity).digest('hex')
  const db = new DatabaseSync(join(directory,key + '.sqlite'))
  try { db.exec('BEGIN IMMEDIATE') } catch {
    db.close()
    throw new Error('Another Core already owns this account feed')
  }
  return () => db.close()
}
