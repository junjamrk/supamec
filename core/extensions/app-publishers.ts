import { UnifiedLoopLedger } from '../proactivity/unified-loops.ts'
import { eraseSourceEvents } from '../storage/source-erasure.ts'
import type { AppHostStorage } from './app-storage.ts'

/**
 * Publisher of the apps whose files ship inside SupaMec. They are as trustworthy as the program that carries them,
 * so signing the catalog with a new key does not make them somebody else's apps.
 */
export const BUNDLED_PUBLISHER = 'supamec-bundled'

/** What the owner agreed to when a package comes from somebody other than the app they have. */
export interface AcceptedPublisherChange {
  /** The new key they were shown. */
  readonly publisherKeyId: string
  /** Hand the data the earlier publisher's app stored to the new one. It is erased otherwise. */
  readonly keepData: boolean
}

export class PublisherChangedError extends Error {
  readonly code = 'publisher_changed'
  readonly knownKeyId: string | null
  readonly publisherKeyId: string

  constructor(appId: string, knownKeyId: string | null, publisherKeyId: string) {
    super(knownKeyId === null
      ? `You made an app with the id '${appId}' yourself. This package is by somebody else (key ${publisherKeyId.slice(0, 12)}) and would replace it`
      : `'${appId}' came from a different publisher before. Known key ${knownKeyId.slice(0, 12)}, this package ${publisherKeyId.slice(0, 12)}. The same name does not make it the same app`)
    this.knownKeyId = knownKeyId
    this.publisherKeyId = publisherKeyId
  }
}

/**
 * The publisher this app id belongs to on this machine: the installed app's, or the one whose data was kept
 * after uninstalling. `null` is the owner's own app, `undefined` an id nobody holds.
 */
function knownPublisher(storage: AppHostStorage, owner: string, appId: string): string | null | undefined {
  const install = storage.getInstall(owner, appId)
  if (install && install.provenance !== 'builtin_sample') return install.publisherKeyId
  const pin = storage.rawDb
    .prepare('SELECT publisher_key_id FROM app_publisher_pins WHERE owner = ? AND app_id = ?')
    .get(owner, appId) as { publisher_key_id: string } | undefined
  return pin?.publisher_key_id
}

/**
 * The change of publisher the owner has to agree to before installing, or null. `own` says the package carries the
 * owner's own signature.
 */
export function publisherChange(
  storage: AppHostStorage, owner: string, appId: string, publisherKeyId: string, own = false,
): PublisherChangedError | null {
  const known = knownPublisher(storage, owner, appId)
  return known === undefined || known === publisherKeyId || (own && known === null) ? null : new PublisherChangedError(appId, known, publisherKeyId)
}

/** Runs before a package replaces anything. Refuses another publisher unless the owner accepted exactly that key. */
export function claimAppId(
  storage: AppHostStorage, owner: string, appId: string, publisherKeyId: string, accepted?: AcceptedPublisherChange, own = false,
): void {
  const change = publisherChange(storage, owner, appId, publisherKeyId, own)
  if (change) {
    if (change.knownKeyId === null || accepted?.publisherKeyId !== publisherKeyId) throw change
    if (!accepted.keepData) storage.clearAppKv(owner, appId)
  }
  storage.rawDb.prepare(`
    INSERT INTO app_publisher_pins (owner, app_id, publisher_key_id) VALUES (?, ?, ?)
    ON CONFLICT(owner, app_id) DO UPDATE SET publisher_key_id = excluded.publisher_key_id
  `).run(owner, appId, publisherKeyId)
}

/** Erases what the app stored and what its sources delivered, and with it the claim its publisher had on the id. */
export function forgetApp(storage: AppHostStorage, owner: string, appId: string): void {
  const db = storage.rawDb
  storage.clearAppKv(owner, appId)
  eraseSourceEvents(db, null, { owner, sourceId: `app:${appId}`, appId, loops: new UnifiedLoopLedger(db) })
  db.prepare('DELETE FROM app_publisher_pins WHERE owner = ? AND app_id = ?').run(owner, appId)
}
