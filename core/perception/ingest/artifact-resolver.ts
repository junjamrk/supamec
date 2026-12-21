import type { DatabaseSync } from 'node:sqlite'
import type { ArtifactPerceptionEvent, EpisodeRecord } from '../types.ts'
import { canonicalNodePair } from '../graph/situation-mappers.ts'
import { scopedReplySituation } from '../storage/unified-core-codecs.ts'
import type { SearchFtsIndex } from '../indexing/cjk-fts.ts'
import type { PeopleIdentity } from '../../pack-ports.ts'
import { ClueLinker } from '../clues/linker.ts'

export interface SituationMatchDecision {
  situationId: string | null
  rationale: string
  mergeSituationIds: string[]
}

/** Only direct source evidence belongs here. The reading queue owns semantic decisions. */
export class CrossSourceResolver {
  private readonly db: DatabaseSync
  private readonly fts: SearchFtsIndex
  private readonly identity: PeopleIdentity
  readonly clues: ClueLinker

  constructor(db: DatabaseSync, fts: SearchFtsIndex, identity: PeopleIdentity) {
    this.db = db
    this.fts = fts
    this.identity = identity
    this.clues = new ClueLinker(db)
  }

  isTombstoned(owner: string, nodeA: string, nodeB: string): boolean {
    const [a, b] = canonicalNodePair(nodeA, nodeB)
    return Boolean(this.db.prepare('SELECT 1 FROM blocked_edge_tombstones WHERE owner=? AND node_a=? AND node_b=?')
      .get(owner, a, b))
  }

  upsertArtifact(event: ArtifactPerceptionEvent): void {
    const author = this.identity.resolveHandleOrId(event.authorId, undefined, event.owner) ?? event.authorId ?? null
    const collaborators = (event.collaboratorIds ?? []).map(id => this.identity.resolveHandleOrId(id, undefined, event.owner) ?? id)
    const written = this.db.prepare(`INSERT INTO artifacts_index(
        artifact_key, owner, artifact_kind, title, summary, author_id, collaborators_json, touched_paths_json,
        explicit_refs_json, state, audience_scope, sensitivity, project_key, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(artifact_key) DO UPDATE SET
        title=excluded.title, summary=excluded.summary, author_id=COALESCE(excluded.author_id, artifacts_index.author_id),
        collaborators_json=excluded.collaborators_json, touched_paths_json=excluded.touched_paths_json,
        explicit_refs_json=excluded.explicit_refs_json, state=excluded.state, updated_at=excluded.updated_at,
        audience_scope=excluded.audience_scope, sensitivity=excluded.sensitivity, embedding_blob=NULL
      WHERE artifacts_index.owner=excluded.owner AND artifacts_index.updated_at<=excluded.updated_at`)
      .run(event.artifactKey, event.owner, event.artifactKind, event.title, event.summary ?? '', author,
        JSON.stringify(collaborators), JSON.stringify(event.touchedPaths ?? []), JSON.stringify(event.explicitRefs ?? []),
        event.state, event.audienceScope, event.sensitivity ?? 'normal', event.projectHint ?? null, event.timestampMs, event.timestampMs)
    if (written.changes) {
      const body = [event.title, event.summary, ...(event.touchedPaths ?? []), ...(event.explicitRefs ?? [])].join(' ')
      this.fts.upsert(`art:${event.artifactKey}`, 'artifact', event.owner, event.title, body)
    }
  }

  resolveEpisodeLinks(episode: EpisodeRecord, replyTo?: string | null): SituationMatchDecision {
    const { owner, episodeId } = episode
    const direct = episode.sourceKind === 'im_subthread' ? scopedReplySituation(this.db, episode, replyTo) : null
    const existing = episode.sourceKind === 'artifact_event'
      ? this.db.prepare('SELECT situation_id FROM artifacts_index WHERE owner=? AND artifact_key=?')
        .get(owner, episode.streamId)?.situation_id
      : this.db.prepare('SELECT situation_id FROM situation_episodes WHERE owner=? AND episode_id=?')
        .get(owner, episodeId)?.situation_id
    const target = typeof existing === 'string' ? existing : direct
    const clue = this.clues.resolve(episode)
    const situationId = target ? this.clues.index.find(owner, target) : clue?.situationId
    const blocked = (id: string) => this.isTombstoned(owner, `ep:${episodeId}`, `sit:${id}`)
    if (!situationId || blocked(situationId)) {
      return { situationId: null, rationale: 'source event', mergeSituationIds: [] }
    }
    const merge = clue && !target ? clue.merge.filter(id => !blocked(id)) : []
    return {
      situationId, mergeSituationIds: merge,
      rationale: existing ? 'source identity' : direct ? 'native reply' : `shared anchor ${clue?.anchor ?? ''}`,
    }
  }
}
