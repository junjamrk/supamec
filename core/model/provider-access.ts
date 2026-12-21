import { createHash } from 'node:crypto'
import { resolve } from 'node:path'
import { ConnectionError } from './connection-types.ts'
import type { ProviderKeychain } from './provider-keychain.ts'

// A copied reference cannot redirect a credential to another URL, provider or state directory.
export class ProviderAccess {
  private readonly root: string
  private readonly keychain: ProviderKeychain

  constructor(stateDir: string, keychain: ProviderKeychain) {
    this.root = resolve(stateDir)
    this.keychain = keychain
  }

  account(id: string, url: string): string {
    return createHash('sha256').update(JSON.stringify([this.root, id, url])).digest('hex')
  }

  has = (id: string, url: string, account: string): boolean => {
    if (account !== this.account(id, url)) return false
    try { return this.keychain.has(account) } catch { return false }
  }

  get = (id: string, url: string, account: string): string | undefined => {
    if (account !== this.account(id, url)) return undefined
    try { return this.keychain.get(account) } catch { return undefined }
  }

  require(id: string, url: string, account: string): string {
    const value = this.get(id, url, account)
    if (!value) throw new ConnectionError('credential_unavailable', 503)
    return value
  }

  change(id: string, url: string, secret?: string): void {
    const account = this.account(id, url)
    try {
      if (secret) this.keychain.put(account, secret)
      else this.keychain.remove(account)
    } catch {
      throw new ConnectionError('credential_unavailable', 503)
    }
  }
}
