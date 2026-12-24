import type { SourceService } from '../connectors/source-service.ts'
import { parseRef, participantRefSchema } from '../domain.ts'
import { splitPersonFacts } from '../knowledge/about-you.ts'
import { readDbMutationStamp } from '../knowledge/memory/sketch-and-cache.ts'
import { emptyPeopleDirectory, type PeopleDirectory, type PeopleHost } from '../pack-ports.ts'
import { directory, recent } from '../sessions/archive.ts'
import { sessionId } from '../sessions/model.ts'
import { sessionStreams } from '../sessions/streams.ts'
import type { Store } from '../storage/store.ts'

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
  const people = provider.createPeopleDirectory({
    owner, nowMs, onError,
    store: { peopleStorage: store.peopleStorage },
    archiveVersion: () => readDbMutationStamp(store.rawDb),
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
      const rooms = Map.groupBy(directory(store, owner), room => String(room.conversation.ref))
      for (const { subtitle: _, ...seed } of sessionStreams(store, owner, params.sourceService?.())) {
        if (seed.kind !== 'person') continue
        const counterpart = participantRefSchema.safeParse(seed.key[3]).data
        if (!counterpart) continue
        const readers = seed.readers ?? [seed.source.id]
        const visible = seed.streams.flatMap(stream => rooms.get(stream) ?? []).filter(room =>
          !room.legacy && room.conversation.kind === 'dm' && room.account === seed.key[2] && readers.includes(room.connector))
        if (!visible.length) continue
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
            for (const { message } of recent(store, owner, visible, 'timeline', Number.MAX_SAFE_INTEGER)) {
              const { id, at, author, isSelf } = message
              if (isSelf || author === seed.key[3]) yield { id, at, author, isSelf }
            }
          },
        }
      }
    },
  })
  registry.onRetired(provider, () => { void people.stop().catch(error => onError?.(error)) })
  return people
}
