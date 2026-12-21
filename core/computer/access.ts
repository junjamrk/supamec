import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import type { SecretVault } from '../security/vault.ts'
import { bundleId } from './protocol.ts'

export const computerBackend = z.enum(['mac', 'freefall'])
export const accessChange = z.union([
  z.object({ provider: computerBackend }).strict(),
  z.object({ appId: bundleId, allowed: z.boolean() }).strict(),
])

const settings = z.object({ provider: computerBackend, allowlist: z.array(bundleId).max(128) })

export class ComputerAccess {
  private readonly db: DatabaseSync
  private readonly owner: string

  constructor(db: DatabaseSync, owner: string) {
    this.db = db
    this.owner = owner
  }

  read(): z.infer<typeof settings> {
    const row = this.db.prepare('SELECT provider, apps FROM computer_settings WHERE owner = ?').get(this.owner)
    if (!row) return { provider: 'mac', allowlist: [] }
    return settings.parse({ provider: row.provider, allowlist: JSON.parse(String(row.apps)) })
  }

  update(change: z.infer<typeof accessChange>) {
    const current = this.read()
    const apps = new Set(current.allowlist)
    if ('appId' in change) {
      if (change.allowed) apps.add(change.appId)
      else apps.delete(change.appId)
    }
    const next = settings.parse({
      provider: 'provider' in change ? change.provider : current.provider,
      allowlist: [...apps].sort(),
    })
    this.db.prepare(`INSERT INTO computer_settings VALUES (?, ?, ?) ON CONFLICT(owner)
      DO UPDATE SET provider = excluded.provider, apps = excluded.apps`)
      .run(this.owner, next.provider, JSON.stringify(next.allowlist))
  }
}

// The primary key is also the no-retry fence after a desktop process exits mid-send.
export function desktopJournal(db: DatabaseSync, owner: string, vault: SecretVault) {
  const keyName = 'desktop/' + createHash('sha256').update(owner).digest('hex')
  const aad = (id: string) => Buffer.from(JSON.stringify([owner, id]))
  function secret(create: boolean) {
    let encoded = vault.getSecret(keyName)
    if (create && !encoded) {
      encoded = randomBytes(32).toString('base64')
      vault.setSecret(keyName, encoded)
      if (vault.getSecret(keyName) !== encoded) throw Error('Desktop journal key unavailable')
    }
    if (!encoded) throw Error('Desktop journal unavailable')
    return Buffer.from(encoded, 'base64')
  }
  return {
    get(id: string) {
      const row = db.prepare('SELECT sealed FROM desktop_submissions WHERE owner = ? AND id = ?').get(owner, id)
      if (!row) return null
      if (!(row.sealed instanceof Uint8Array)) throw Error('Invalid desktop journal record')
      const blob = row.sealed
      const decipher = createDecipheriv('aes-256-gcm', secret(false), blob.subarray(0, 12))
      decipher.setAAD(aad(id))
      decipher.setAuthTag(blob.subarray(12, 28))
      return Buffer.concat([decipher.update(blob.subarray(28)), decipher.final()]).toString('utf8')
    },
    putIfAbsent(id: string, value: string) {
      const iv = randomBytes(12)
      const cipher = createCipheriv('aes-256-gcm', secret(true), iv)
      cipher.setAAD(aad(id))
      const ciphertext = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()])
      const blob = Buffer.concat([iv, cipher.getAuthTag(), ciphertext])
      return db.prepare('INSERT OR IGNORE INTO desktop_submissions VALUES (?,?,?)').run(owner, id, blob).changes === 1
    },
  }
}
