import { createHash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { formatRef, parseRef, type Ref } from '../domain.ts'

/** `exact_key`: moved here by an automatic merge on a shared exact key (see people-view.ts). */
export type IdentityVerifiedSource = 'api_exact' | 'owner_confirmed' | 'exact_key'
export interface PersonIdentityRecord {
  owner: string
  accountId: string
  network: string
  externalId: string
  personId: string
  verifiedSource: IdentityVerifiedSource
}

export type IdentityAddress = { accountId?: string } & (
  | { participantRef: Ref; network?: never; externalId?: never }
  | { network: string; externalId: string; participantRef?: never }
)

export function canonicalParticipant(raw: string): Ref {
  const parts = parseRef(raw)
  if (parts.kind !== 'participant' || [parts.platform, parts.tenant, parts.nativeId].some(
    part => part.trim() !== part || /[\p{Cc}]/u.test(part),
  )) throw new TypeError('Invalid participant reference')
  return formatRef(parts)
}

export function identityKey(input: IdentityAddress) {
  const accountId = input.accountId?.trim() ?? ''
  if (input.accountId !== undefined && !accountId) throw new Error('Empty account scope')
  let externalId = (input.participantRef ?? input.externalId).trim()
  let network = input.network?.trim()
  if (input.participantRef !== undefined || externalId.startsWith('ref:')) {
    externalId = canonicalParticipant(externalId)
    const { platform } = parseRef(externalId)
    if (network !== undefined && network !== platform) throw new Error('Identity network mismatch')
    network = platform
  } else if (accountId) throw new Error('Scoped identities require a participant reference')
  if (!network || !externalId) throw new Error('Invalid identity address')
  return { accountId, network, externalId }
}

// An opaque key is safe for both a local page slug and an alias index. A raw
// participant id may contain slashes and is not globally unique.
export function participantKey(owner: string, accountId: string, ref: string): string {
  return 'pid_' + createHash('sha256').update(JSON.stringify([owner, accountId, ref])).digest('hex').slice(0, 32)
}

export function readParticipant(db: DatabaseSync, owner: string, address: IdentityAddress) {
  const { accountId, network, externalId } = identityKey(address)
  return db.prepare(`
    SELECT p.* FROM kb_person_identities i
    JOIN kb_people_v2 p ON p.person_id = i.person_id AND p.owner = i.owner
    WHERE i.owner = ? AND i.account_id = ? AND i.network = ? AND i.external_id = ? AND i.revoked_at IS NULL
  `).get(owner, accountId, network, externalId)
}

// Never strip the tenant from a Ref to guess the sender. Legacy person ids
// still work where no identity has ever been recorded, including imported VIPs.
export function readKnownPerson(db: DatabaseSync, owner: string, rawId: string, accountId?: string) {
  const id = rawId.trim()
  if (!id) return
  if (id.startsWith('ref:')) {
    let participantRef: Ref
    try { participantRef = canonicalParticipant(id) } catch { return }
    const participant = readParticipant(db, owner, { participantRef, accountId })
    if (participant || accountId) return participant
  }
  const direct = db.prepare('SELECT * FROM kb_people_v2 WHERE owner=? AND person_id=?').get(owner, id)
  if (direct && !id.startsWith('ref:')) {
    // A merged record answers as the person it now belongs to.
    if (!direct.merged_into) return direct
    return db.prepare('SELECT * FROM kb_people_v2 WHERE owner=? AND person_id=?').get(owner, String(direct.merged_into)) ?? direct
  }
  if (accountId) return
  if (!id.startsWith('ref:')) {
    const matches = db.prepare(`
      SELECT DISTINCT p.* FROM kb_person_identities i JOIN kb_people_v2 p ON p.person_id=i.person_id AND i.owner=p.owner
      WHERE i.owner=? AND i.account_id='' AND i.external_id=? AND i.revoked_at IS NULL LIMIT 2
    `).all(owner, id)
    if (matches.length) return matches.length === 1 ? matches[0] : undefined
  }
  return db.prepare(`
    SELECT * FROM kb_people_v2 p WHERE owner=? AND person_id=? AND NOT EXISTS
      (SELECT 1 FROM kb_person_identities WHERE origin_person_id = p.person_id)
  `).get(owner, `person:${owner}:${id}`)
}

export function bindIdentity(
  db: DatabaseSync, input: IdentityAddress & { owner?: string; personId: string; verifiedSource: IdentityVerifiedSource },
): PersonIdentityRecord {
  const { personId, verifiedSource } = input
  if (verifiedSource !== 'api_exact' && verifiedSource !== 'owner_confirmed') throw new Error('Unverified identity link')
  const target = db.prepare('SELECT * FROM kb_people_v2 WHERE person_id=?').get(personId)
  if (!target || (input.owner !== undefined && input.owner !== target.owner)) throw new Error('Invalid identity owner')
  const owner = String(target.owner)
  const { accountId, network, externalId } = identityKey(input)
  // A directory can identify its own account. Only confirmation may connect
  // two accounts, restore a revoked link or move an existing binding.
  const row = db.prepare(`
    INSERT INTO kb_person_identities(owner, account_id, network, external_id, person_id, origin_person_id, verified_source)
    SELECT ?, ?, ?, ?, ?, ?, ?
    WHERE ? = 'owner_confirmed' OR NOT EXISTS (
      SELECT 1 FROM kb_person_identities WHERE person_id = ? AND (account_id, network, external_id) <> (?, ?, ?)
    )
    ON CONFLICT(owner, account_id, network, external_id) DO UPDATE SET
      person_id=excluded.person_id, revoked_at=NULL,
      verified_source=CASE WHEN 'owner_confirmed' IN (verified_source, excluded.verified_source) THEN 'owner_confirmed'
        WHEN verified_source='exact_key' THEN verified_source ELSE excluded.verified_source END
    WHERE excluded.verified_source='owner_confirmed' OR (person_id=excluded.person_id AND revoked_at IS NULL)
    RETURNING verified_source
  `).get(owner, accountId, network, externalId, personId, personId, verifiedSource,
    verifiedSource, personId, accountId, network, externalId)
  if (!row) throw new Error('Linking, replacing or restoring an identity requires owner confirmation')
  // The owner binding an identity to a merged record splits that record back out.
  if (verifiedSource === 'owner_confirmed' && 'merged_into' in target) {
    db.prepare('UPDATE kb_people_v2 SET merged_into=NULL WHERE owner=? AND person_id=?').run(owner, personId)
  }
  return { owner, accountId, network, externalId, personId, verifiedSource: row.verified_source as IdentityVerifiedSource }
}
