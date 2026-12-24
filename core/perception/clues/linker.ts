import type { DatabaseSync } from 'node:sqlite'
import type { ArtifactPerceptionEvent, ChatPerceptionEvent, EpisodeRecord } from '../types.ts'
import { type Anchor, anchorsFromRefs, extractAnchors } from './anchors.ts'
import { ClueIndex } from './clue-index.ts'

export interface RelatedAnchors { identity: Anchor[]; blocks: Anchor[]; follows: Anchor[] }

export interface ClueResolution {
  situationId: string
  anchor: Anchor
  /** Other live situations that share an identity anchor and are therefore the same clue. */
  merge: string[]
}

export interface EpisodeAnchors extends RelatedAnchors {
  /** Native thread keys this episode continues (reply targets, thread roots). */
  threads: Anchor[]
}

type AnchorSource = Pick<ChatPerceptionEvent, 'text' | 'threadRootId' | 'replyToEventId' | 'forwardedFromEventId' | 'accountId' | 'cardMeta'> &
  Partial<Pick<ChatPerceptionEvent, 'streamId'>>

function thread(ref: string, source: Pick<AnchorSource, 'accountId' | 'streamId'>): Anchor {
  return source.accountId || source.streamId
    ? `thread:${JSON.stringify([source.accountId, source.streamId, ref])}`
    : `thread:${ref}`
}

/**
 * Plan-to-Nine C2: Extract and union ALL hard anchors in a message (fixing the legacy
 * `&& others.length === 0` drop bug) so messages like "Fixed PROJ-123 in acme/web#456"
 * bridge both ticket and PR into one Clue!
 */
export function episodeAnchors(messages: readonly AnchorSource[]): EpisodeAnchors {
  const identity = new Set<Anchor>()
  const threads = new Set<Anchor>()
  for (const message of messages) {
    const card = message.cardMeta?.entityKey
    if (card) identity.add(`thread:entity:${card}`)
    for (const anchor of extractAnchors(message.text)) {
      identity.add(anchor)
    }
    for (const ref of [message.threadRootId, message.replyToEventId, message.forwardedFromEventId]) {
      if (ref) threads.add(thread(ref, message))
    }
  }
  return { identity: [...identity], blocks: [], follows: [], threads: [...threads] }
}

/** Artifacts declare their stable ids and references directly. */
export function artifactAnchors(event: Pick<ArtifactPerceptionEvent, 'artifactKey' | 'explicitRefs'>): EpisodeAnchors {
  const refs = anchorsFromRefs([event.artifactKey, ...(event.explicitRefs ?? [])])
  return { identity: [`thread:entity:${event.artifactKey}`, ...refs], blocks: [], follows: [], threads: [] }
}

/**
 * Link source references and hard identifiers into unified Clues.
 * Retired clue-level `situation_edges` BLOCKS/FOLLOWS per Plan-to-Nine §7 (task-level
 * causal lines live exclusively in `task_lines` / `matter_relations`).
 */
export class ClueLinker {
  readonly index: ClueIndex

  constructor(db: DatabaseSync) {
    this.index = new ClueIndex(db)
  }

  resolve(episode: EpisodeRecord): ClueResolution | null {
    const anchors = episode.anchors
    if (!anchors) return null
    const lookup = [...anchors.threads, ...anchors.identity]
    const match = this.index.match(episode.owner, lookup)
    const [first, ...rest] = match.situations
    if (!first || !match.anchor) return null
    return { situationId: first, anchor: match.anchor, merge: rest }
  }

  commitEpisode(episode: EpisodeRecord, situationId: string, merge: readonly string[]): void {
    const anchors = episode.anchors
    if (!anchors) return
    for (const other of merge) {
      this.index.union(episode.owner, situationId, other, `shared anchor via ${episode.episodeId}`, episode.endTs)
    }
    const canonical = this.index.find(episode.owner, situationId)
    const own = [...anchors.identity, ...anchors.threads, ...episode.eventRefs.map(ref => thread(ref, episode))]
    this.index.record(episode.owner, `sit:${canonical}`, own, episode.streamId, episode.endTs)
  }
}
