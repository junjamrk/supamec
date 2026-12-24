import type { Participant, Ref } from './domain.ts'
import type { DualBrainKB } from './knowledge/dual-brain.ts'
import type { RegisteredActor, StreamRoster } from './perception/types.ts'
import type { SessionSeed, StreamSeed } from './sessions/model.ts'

export type { RegisteredActor, StreamRoster }

export interface PersonEvidence {
  id: string
  at: number
  direction: 'inbound' | 'outbound'
}

export interface PersonCard {
  displayName: string
  aliases: string[]
  avatar?: string
  title?: string
  organization?: string
  summary: string
  waitingOnMe: number
  waitingOnThem: number
  evidence: PersonEvidence[]
}

export interface IndexedPersonEntry {
  identities: never[]
  records: never[]
  page: null
  openId: string
  personId: string
  canonicalName: string
  aliases: string[]
  vipWeight: number
  pageSlug: string
}

export interface PersonHandle {
  accountId: string
  participantRef: Ref
}

export type IdentityAddress = { accountId?: string } & (
  | { participantRef: Ref; network?: never; externalId?: never }
  | { network: string; externalId: string; participantRef?: never }
)

export type PersonObservation = (
  | { participantRef: Ref; openId?: never; network?: never }
  | { openId: string; network?: string; participantRef?: never }
) & {
  owner: string
  accountId?: string
  canonicalName: string
  aliases?: readonly string[]
  email?: string
  keys?: Participant['keys']
  pinyin?: string
  role?: string
  team?: string
  vipWeight?: number
  sourceRef: string
  wikilinks?: readonly string[]
  at?: number
}

export interface ResolvedActorMention {
  personId: string
  matchedToken: string
  confidence: number
  ambiguous: boolean
  resolutionKind: 'exact_pattern' | 'roster_honorific' | 'global_honorific'
}

export interface PeopleIdentity {
  registerActor(owner: string, actor: RegisteredActor, nowMs?: number): void
  registerStreamRoster(owner: string, roster: StreamRoster, nowMs?: number): void
  getActor(personId: string, owner?: string, accountId?: string): RegisteredActor | undefined
  getRoster(streamId: string, owner?: string): StreamRoster | undefined
  audience(owner: string, scope: StreamRoster['audienceScope']): { members: ReadonlySet<string>; blocked: boolean } | undefined
  ownerPersonIds(owner: string): string[]
  resolveHandleOrId(handle: string | null | undefined, accountId?: string, owner?: string): string | null
  scanText(text: string, opts?: { streamId?: string; speakerId?: string; accountId?: string; owner?: string }): ResolvedActorMention[]
  sharedIdentity(owner: string, handle: PersonHandle, stream: string, audience: string): {
    personId: string
    confirmed: boolean
  } | null
}

export interface PeopleDirectory {
  resolve(handle: PersonHandle): PersonCard | null
  forSession(owner: string, seed: SessionSeed): PersonCard | null
  summaryForSession?(owner: string, seed: SessionSeed): { received: number; sent: number; lastAt: number } | null
  rank(handles: readonly PersonHandle[]): PersonHandle[]
  context(handle: PersonHandle, tokenBudget: number): string
  openWith(handle: PersonHandle): Pick<PersonCard, 'waitingOnMe' | 'waitingOnThem'>
  observe(accountId: string, participant: Participant): void
  version(): string
  readonly identity: PeopleIdentity
  scanQuery(owner: string, query: string, accountId?: string, scopes?: readonly string[]): IndexedPersonEntry[]
  pageScope(sessionId: string): string
  ownsPage(slug: string, owner?: string): boolean
  pageLinks(owner: string): { personId: string; pageSlug: string }[]
  getVipWeight(owner: string, handle: string, accountId?: string): number
  project(): Promise<void>
  start(): void
  stop(): Promise<void>

  upsertPerson(input: PersonObservation): Promise<IndexedPersonEntry>
  linkIdentity(input: IdentityAddress & { owner: string; personId: string; verifiedSource: 'owner_confirmed' | 'api_exact' }): void
  revokeIdentity(input: IdentityAddress & { owner: string; personId: string }): boolean
  listIdentitiesForPerson(personId: string): { externalId: string; network: string; verifiedSource: string }[]
  resolveByIdentity(owner: string, network: string, externalId: string, accountId?: string): { personId: string } | null
  getPersonV2(owner: string, personId: string): { displayName: string } | null
  setVipWeight(owner: string, handle: string, weight: number): { vipWeight: number } | null
}

type Value = string | number | null
export interface PeopleStorage {
  prepare(sql: string): {
    get(...args: Value[]): Record<string, unknown> | undefined
    all(...args: Value[]): Record<string, unknown>[]
    run(...args: Value[]): { changes: number | bigint }
  }
}

export interface PeopleSession {
  seed: StreamSeed
  id: string
  interactions(): Iterable<{ id: string; at: number; author: string; isSelf: boolean }>
}

export interface PeopleHost {
  readonly owner: string
  readonly store: { readonly peopleStorage: PeopleStorage }
  readonly dualBrain: Pick<DualBrainKB, 'readPage' | 'writePage'>
  readonly nowMs: () => number
  readonly onError?: (error: unknown) => void
  archiveVersion?(): string
  /** Conversations with messages the directory has not taken in yet, and only those messages. */
  sessions(): Iterable<PeopleSession>
  /** Every session of the last `sessions()` was taken in, so none of it needs to come again. */
  settled?(): void
}

export const emptyPeopleDirectory: PeopleDirectory = {
  resolve: () => null, forSession: () => null, rank: handles => [...handles], context: () => '',
  openWith: () => ({ waitingOnMe: 0, waitingOnThem: 0 }), observe() {}, version: () => '',
  identity: {
    registerActor() {}, registerStreamRoster() {}, getActor: () => undefined, getRoster: () => undefined, audience: () => undefined,
    ownerPersonIds: () => [], resolveHandleOrId: handle => handle?.trim() || null, scanText: () => [],
    sharedIdentity: () => null,
  },
  scanQuery: () => [], pageScope: () => '', ownsPage: () => false, pageLinks: () => [], getVipWeight: () => 1,
  async project() {}, start() {}, async stop() {},
  async upsertPerson() {
    return { personId: '', openId: '', pageSlug: '', canonicalName: '', aliases: [], vipWeight: 1,
      identities: [], records: [], page: null }
  },
  linkIdentity() {}, revokeIdentity: () => false,
  listIdentitiesForPerson: () => [], resolveByIdentity: () => null, getPersonV2: () => null, setVipWeight: () => null,
}
