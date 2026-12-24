import type { SourceService } from '../connectors/source-service.ts'
import { parseRef, participantRefSchema } from '../domain.ts'
import { splitPersonFacts } from '../knowledge/about-you.ts'
import { emptyPeopleDirectory, type PeopleDirectory, type PeopleHost } from '../pack-ports.ts'
import { directory, recent } from '../sessions/archive.ts'
import { sessionId } from '../sessions/model.ts'
import { sessionStreams } from '../sessions/streams.ts'
import type { Store } from '../storage/store.ts'

const PROGRESS = ['people-projection', 'receipts'] as const
const WAITING_RETRY_MS = 10 * 60_000

/** How far the directory has read the message archive. */
interface Progress {
  /** The last receipt taken in. Receipts are only ever added. */
  receipt: number
  /** Streams with messages but no known person yet, such as those of a source that has not reconnected. */
  waiting: Record<string, string>
}

/** Makes the directory read the archive from the start, after receipts were deleted. */
export function restartPeopleProjection(store: Store, owner: string): void {
  store.packKv.delete(owner, ...PROGRESS)
}

export function createPeopleDirectory(params: {
  store: Store
  owner: string
  dualBrain: PeopleHost['dualBrain']
  sourceService?: () => SourceService | undefined
  nowMs: () => number
  onError?: (error: unknown) => void
}): PeopleDirectory {
  const { store, owner, dualBrain, nowMs, onError } = params
  const registry = store.context.packRegistry
  const provider = registry.peopleCapability()
  if (!provider) return emptyPeopleDirectory
  if (typeof store.rawDb.setAuthorizer !== 'function') {
    onError?.(new Error('People storage requires SQLite statement authorization'))
    return emptyPeopleDirectory
  }
  const checkPage = (brain: string, slug: string) => {
    if (brain !== 'work' || !/^people\/[a-zA-Z0-9_-]+$/u.test(slug)) throw new Error('Invalid people page')
  }
  const saved = (): Progress => store.packKv.get<Progress>(owner, ...PROGRESS)?.value ?? { receipt: 0, waiting: {} }
  let next: Progress | undefined
  const people = provider.createPeopleDirectory({
    owner, nowMs, onError,
    store: { peopleStorage: store.peopleStorage },
    archiveVersion() {
      const waiting = Object.keys(saved().waiting).length > 0
      return `${store.archive.lastReceipt()}:${waiting ? Math.floor(nowMs() / WAITING_RETRY_MS) : 0}`
    },
    settled() {
      if (next) store.packKv.set<Progress>(owner, ...PROGRESS, next)
    },
    dualBrain: {
      readPage(brain, slug) {
        checkPage(brain, slug)
        const page = dualBrain.readPage(brain, slug, 'owner')
        return page && { ...page, compiledTruth: splitPersonFacts(page.compiledTruth).summary }
      },
      writePage(input) {
        checkPage(input.brain, input.slug)
        const { facts } = splitPersonFacts(dualBrain.readPage(input.brain, input.slug, 'owner')?.compiledTruth ?? '')
        return dualBrain.writePage({
          ...input, owner, syncClaims: false, trustTag: 'third_party_untrusted',
          compiledTruth: [input.compiledTruth, facts].filter(Boolean).join('\n\n'),
        })
      },
    },
    *sessions() {
      const receipt = store.archive.lastReceipt()
      const before = saved()
      // Erasing a source frees receipt numbers, so a lower last number means the count started over.
      const progress = before.receipt > receipt ? { receipt: 0, waiting: {} } : before
      const since = new Map(Object.entries(progress.waiting))
      for (const { stream, first } of store.archive.receivedSince(progress.receipt, receipt)) {
        const canonical = store.canonical(stream) ?? stream
        const known = since.get(canonical)
        since.set(canonical, known !== undefined && known < first ? known : first)
      }
      const waiting = new Map(since)
      next = undefined
      const changed = since.size ? directory(store, owner, [...since.keys()]) : []
      for (const room of changed) if (room.conversation.kind !== 'dm') waiting.delete(room.conversation.ref)
      const rooms = Map.groupBy(changed, room => String(room.conversation.ref))
      for (const { subtitle: _, ...seed } of rooms.size ? sessionStreams(store, owner, params.sourceService?.()) : []) {
        if (seed.kind !== 'person') continue
        const counterpart = participantRefSchema.safeParse(seed.key[3]).data
        if (!counterpart) continue
        const readers = seed.readers ?? [seed.source.id]
        const visible = seed.streams.flatMap(stream => rooms.get(stream) ?? []).filter(room =>
          !room.legacy && room.conversation.kind === 'dm' && room.account === seed.key[2] && readers.includes(room.connector))
        if (!visible.length) continue
        const from = visible.map(room => since.get(room.conversation.ref)!).sort()[0]
        const names = visible.map(room => {
          const grant = { connector: room.connector, sessionOwner: room.account }
          const label = (ref: typeof counterpart) => {
            const value = store.archive.accountName(grant, ref).trim()
            return value === parseRef(ref).nativeId ? '' : value
          }
          return { person: label(counterpart), room: label(room.conversation.ref) }
        })
        seed.title = names.find(n => n.person)?.person || names.find(n => n.room)?.room || ''
        yield {
          seed, id: sessionId(seed),
          *interactions() {
            for (const { message } of recent(store, owner, visible, 'timeline', Number.MAX_SAFE_INTEGER, undefined, from)) {
              const { id, at, author, isSelf } = message
              if (isSelf || author === seed.key[3]) yield { id, at, author, isSelf }
            }
          },
        }
        for (const room of visible) waiting.delete(room.conversation.ref)
      }
      next = { receipt, waiting: Object.fromEntries(waiting) }
    },
  })
  registry.onRetired(provider, () => { void people.stop().catch(error => onError?.(error)) })
  return people
}
