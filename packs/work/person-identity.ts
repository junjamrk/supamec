import { createHash } from 'node:crypto'
import { formatRef, parseRef, type Ref, type IdentityAddress, type PeopleStorage } from '../../core/sdk/index.ts'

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
    const { platform, tenant } = parseRef(externalId)
    if (accountId.startsWith('ref:')) {
      const account = parseRef(canonicalParticipant(accountId))
      if (account.platform !== platform || account.tenant !== tenant) throw new Error('Account and participant do not share a source')
    }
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

export function lookupIdentityKey(address: IdentityAddress) {
  try { return identityKey(address) } catch { return undefined }
}

export function readParticipant(db: PeopleStorage, owner: string, address: IdentityAddress) {
  const key = lookupIdentityKey(address)
  if (!key) return
  const { accountId, network, externalId } = key
  return db.prepare(`
    SELECT p.* FROM kb_person_identities i
    JOIN kb_people_v2 p ON p.person_id = i.origin_person_id AND p.owner = i.owner
    WHERE i.owner = ? AND i.account_id = ? AND i.network = ? AND i.external_id = ? AND i.revoked_at IS NULL
  `).get(owner, accountId, network, externalId)
}

// Never strip the tenant from a Ref to guess the sender. Legacy person ids
// still work where no identity has ever been recorded, including imported VIPs.
export function readKnownPerson(db: PeopleStorage, owner: string, rawId: string, accountId?: string) {
  const id = rawId.trim()
  if (!id) return
  if (id.startsWith('ref:')) {
    let participantRef: Ref
    try { participantRef = canonicalParticipant(id) } catch { return }
    const participant = readParticipant(db, owner, { participantRef, accountId })
    if (participant || accountId) return participant
  }
  if (!id.startsWith('ref:')) {
    const direct = db.prepare(`SELECT p.* FROM kb_people_v2 p WHERE p.owner=? AND p.person_id=? AND (
        (? IS NULL AND NOT EXISTS (SELECT 1 FROM kb_person_identities WHERE owner=p.owner AND origin_person_id=p.person_id))
        OR EXISTS (SELECT 1 FROM kb_person_identities WHERE owner=p.owner AND origin_person_id=p.person_id
          AND revoked_at IS NULL AND (? IS NULL OR account_id=?)))`)
      .get(owner, id, accountId ?? null, accountId ?? null, accountId ?? null)
    if (direct) return direct
  }
  if (accountId) return
  if (!id.startsWith('ref:')) {
    const matches = db.prepare(`
      SELECT DISTINCT p.* FROM kb_person_identities i JOIN kb_people_v2 p ON p.person_id=i.origin_person_id AND i.owner=p.owner
      WHERE i.owner=? AND i.account_id='' AND i.external_id=? AND i.revoked_at IS NULL LIMIT 2
    `).all(owner, id)
    if (matches.length) return matches.length === 1 ? matches[0] : undefined
  }
  return db.prepare(`
    SELECT * FROM kb_people_v2 p WHERE owner=? AND person_id=? AND NOT EXISTS
      (SELECT 1 FROM kb_person_identities WHERE origin_person_id = p.person_id)
  `).get(owner, `person:${owner}:${id}`)
}

export function bindIdentity(db: PeopleStorage, input: IdentityAddress & {
  owner: string; personId: string; verifiedSource: 'api_exact' | 'owner_confirmed'
}): void {
  const { personId, owner, verifiedSource } = input
  const { accountId, network, externalId } = identityKey(input)
  const result = db.prepare(`
    INSERT INTO kb_person_identities(owner, account_id, network, external_id, person_id, origin_person_id, verified_source)
    SELECT ?, ?, ?, ?, p.person_id, p.person_id, ? FROM kb_people_v2 p
    WHERE p.owner=? AND p.person_id=? AND NOT EXISTS (
      SELECT 1 FROM kb_person_identities i WHERE i.owner=p.owner AND i.origin_person_id=p.person_id
        AND (account_id, network, external_id) <> (?, ?, ?)
    )
    ON CONFLICT(owner, account_id, network, external_id) DO UPDATE SET revoked_at=NULL,
      verified_source=excluded.verified_source
    WHERE origin_person_id=excluded.origin_person_id AND person_id=excluded.person_id
      AND (revoked_at IS NULL OR excluded.verified_source='owner_confirmed')
  `).run(owner, accountId, network, externalId, verifiedSource, owner, personId, accountId, network, externalId)
  if (!result.changes) throw new Error('Invalid, revoked or conflicting account identity')
}
