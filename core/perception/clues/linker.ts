import type { DatabaseSync } from 'node:sqlite'
import { createHash } from 'node:crypto'
import type { ArtifactPerceptionEvent, ChatPerceptionEvent, EpisodeRecord, RelationKind } from '../types.ts'
import { type Anchor, anchorsFromRefs, extractAnchors } from './anchors.ts'
import { ClueIndex } from './clue-index.ts'

export interface RelatedAnchors { identity: Anchor[], blocks: Anchor[], follows: Anchor[] }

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

/** Multiple ids in prose may name different things. Only source metadata can declare their relationship. */
export function episodeAnchors(messages: readonly AnchorSource[]): EpisodeAnchors {
  const identity = new Set<Anchor>(), threads = new Set<Anchor>()
  for (const message of messages) {
    const card = message.cardMeta?.entityKey
    if (card) identity.add(`thread:entity:${card}`)
    else {
      const [anchor, ...others] = extractAnchors(message.text)
      if (anchor && others.length === 0) identity.add(anchor)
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
 * Link only source references and hard identifiers.
 * Writes happen only in `commitEpisode`/`recordArtifact`, inside the caller's sync transaction.
 */
export class ClueLinker {
  readonly index: ClueIndex
  private readonly db: DatabaseSync

  constructor(db: DatabaseSync) {
    this.db = db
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
    for (const other of merge) this.index.union(episode.owner, situationId, other, `shared anchor via ${episode.episodeId}`, episode.endTs)
    const canonical = this.index.find(episode.owner, situationId)
    const own = [...anchors.identity, ...anchors.threads, ...episode.eventRefs.map(ref => thread(ref, episode))]
    this.index.record(episode.owner, `sit:${canonical}`, own, episode.streamId, episode.endTs)
    this.relate(episode, canonical, anchors.blocks, 'BLOCKS')
    this.relate(episode, canonical, anchors.follows, 'FOLLOWS')
  }

  private relate(episode: EpisodeRecord, situationId: string, anchors: readonly Anchor[], kind: Extract<RelationKind, 'BLOCKS' | 'FOLLOWS'>) {
    if (!anchors.length) return
    const target = this.index.match(episode.owner, anchors)
    for (const other of target.situations) {
      if (other === situationId) continue
      const edgeId = `edge_${createHash('sha256').update(`${episode.owner}|${situationId}|${other}|${kind}`).digest('hex').slice(0, 24)}`
      this.db.prepare(`INSERT OR IGNORE INTO situation_edges(edge_id, owner, src_node, dst_node, relation_kind, trust_tier,
          confidence, rationale, source_episode_id, source_audience_scope, sensitivity, t_valid_from, t_created_at)
        VALUES (?,?,?,?,?,'hard_structural',1,?,?,?,?,?,?)`).run(edgeId, episode.owner, `sit:${situationId}`, `sit:${other}`, kind,
        `explicit ${kind.toLowerCase()} anchor ${target.anchor ?? ''}`, episode.episodeId, episode.audienceScope,
        episode.sensitivity, episode.endTs, episode.endTs)
    }
  }
}
