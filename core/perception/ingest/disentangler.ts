import type { PeopleIdentity } from '../../pack-ports.ts'
import { episodeAnchors } from '../clues/linker.ts'
import { chatEpisodeId, type ChatEvidence } from '../episode-ids.ts'
import type { ChatPerceptionEvent, EpisodeRecord } from '../types.ts'

const IDLE_FLUSH_MS = 25 * 60_000

/** Keep each observation addressable. Only the graph may bind episodes using references or a shared reading. */
export class StreamDisentangler {
  private readonly identity: PeopleIdentity
  private readonly pending = new Map<string, EpisodeRecord>()

  constructor(identity: PeopleIdentity) {
    this.identity = identity
  }

  ingestChat(event: ChatPerceptionEvent) {
    const { owner, accountId, streamId, eventId, timestampMs } = event
    const episodeId = chatEpisodeId(owner, { accountId, stream: streamId, eventId })
    const speaker = this.identity.resolveHandleOrId(event.senderId, accountId, owner) ?? event.senderId
    const label = this.identity.getActor(speaker, owner, accountId)?.canonicalName ?? event.senderId
    const participants = new Set([speaker])
    for (const ref of event.mentions ?? []) participants.add(this.identity.resolveHandleOrId(ref, accountId, owner) ?? ref)
    const flushedEpisodes = this.flushSettled(timestampMs, owner)
    this.pending.set(episodeId, {
      episodeId, accountId, owner, streamId, situationId: null, sourceKind: 'im_subthread',
      audienceScope: event.audienceScope, sensitivity: event.sensitivity ?? 'normal',
      startTs: timestampMs, endTs: timestampMs, participantIds: [...participants], eventRefs: [eventId],
      ackActors: [], cleanDigest: `[${label}] ${event.text.trim()}`.slice(0, 2000),
      disentangleMode: 'hard_anchor', anchors: episodeAnchors([event]),
    })
    return { disposition: 'buffered_in_subthread', flushedEpisodes }
  }

  hasPending(owner: string): boolean {
    for (const event of this.pending.values()) if (event.owner === owner) return true
    return false
  }

  hasEvidence(owner: string, ref: ChatEvidence): boolean {
    return this.pending.has(chatEpisodeId(owner, ref))
  }

  flushAll(owner?: string): EpisodeRecord[] {
    return this.flushSettled(Infinity, owner)
  }

  flushSettled(nowMs: number, owner?: string): EpisodeRecord[] {
    const episodes: EpisodeRecord[] = []
    for (const [id, episode] of this.pending) {
      if ((owner !== undefined && episode.owner !== owner) || nowMs - episode.endTs < IDLE_FLUSH_MS) continue
      this.pending.delete(id)
      episodes.push(episode)
    }
    return episodes
  }
}
