import type { PeopleIdentity } from '../pack-ports.ts'
import type { DatabaseSync } from 'node:sqlite'
import { parseRef, type Ref } from '../domain.ts'
import { MessageArchive } from '../storage/message-context.ts'
import type { SituationLoopRecord } from './types.ts'

/** Trusted host only. Recheck explicit owner consent, visibility of the message
 * and current business access on every read. Never derive this from chat text. */
export type AuthorizeSharedMatter = (owner: string, sourceRef: string) => {
  confirmedBy: string
  sourceRef: Ref
  connector: string
  accountId: Ref
  grantVersion: string
  obligationId: string
  revision: number
  /** Optional tenant of the independently authorized business entity. */
  businessTenant?: string
} | null

function evidence(db: DatabaseSync, owner: string, loop: SituationLoopRecord | null, authorize: AuthorizeSharedMatter, identity: PeopleIdentity) {
  if (!loop || loop.owner !== owner || loop.state !== 'pending_me' || loop.sensitivity !== 'normal'
    || !loop.grantVersion || loop.audienceScope !== 'dm:' + loop.streamId) return
  const auth = authorize(owner, loop.sourceRef)
  if (!auth || auth.confirmedBy !== owner || auth.sourceRef !== loop.sourceRef || parseRef(auth.accountId).kind !== 'participant' ||
    auth.accountId !== loop.accountId || auth.grantVersion !== loop.grantVersion) return
  const msg = new MessageArchive(db).forAccount(auth.sourceRef, { connector: auth.connector, sessionOwner: auth.accountId })
  if (!msg || msg.stream !== loop.streamId || msg.author !== loop.counterpartyId || msg.conversationKind !== 'dm'
    || msg.isSelf || msg.authorKind !== 'human') return
  const { platform, tenant } = parseRef(msg.stream)
  if ([msg.author, msg.id, auth.accountId].some(ref => {
    const parts = parseRef(ref)
    return parts.platform !== platform || parts.tenant !== tenant
  })) return

  const person = identity.sharedIdentity(owner, { accountId: auth.accountId, participantRef: msg.author },
    msg.stream, loop.audienceScope)
  if (!person) return
  const row = db.prepare(`SELECT p.entity
    FROM responsibility_loops p JOIN private_evidence v ON v.read_id=p.read_id
    JOIN signal_events e ON e.event=? JOIN signals s ON s.id=e.signal_id AND s.entity_key=p.entity
    WHERE p.owner=? AND p.id=? AND p.revision=? AND p.phase IN ('pending_me','waiting_other')
      AND NOT EXISTS (SELECT 1 FROM signal_events x JOIN signals y ON y.id=x.signal_id
        WHERE x.event=e.event AND y.entity_key<>p.entity)
    `).get(msg.id, owner, auth.obligationId, auth.revision)
  if (!row) return
  const target = parseRef(String(row.entity))
  if (target.kind !== 'entity' || target.tenant !== (auth.businessTenant ?? tenant)) return
  return { platform, tenant:target.tenant, ...person,
    obligationId: auth.obligationId, revision: auth.revision }
}

/** Return only the shared business identifier. No edge, task mutation or draft permission. */
export function readSharedMatter(db: DatabaseSync, owner: string, authorize: AuthorizeSharedMatter | undefined,
  left: SituationLoopRecord | null, right: SituationLoopRecord | null, identity?: PeopleIdentity) {
  if (!authorize || !identity) return null
  try {
    const a = evidence(db, owner, left, authorize, identity)
    const b = evidence(db, owner, right, authorize, identity)
    if (!a || !b || a.platform === b.platform || a.tenant !== b.tenant || a.personId !== b.personId ||
      !(a.confirmed || b.confirmed) || a.obligationId !== b.obligationId || a.revision !== b.revision) return null
    return { obligationId: a.obligationId, revision: a.revision }
  } catch { return null }
}
