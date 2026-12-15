import type { DatabaseSync } from 'node:sqlite'

const edgesSql = `
  CREATE TABLE IF NOT EXISTS situation_edges (
    edge_id TEXT PRIMARY KEY,
    owner TEXT NOT NULL,
    src_node TEXT NOT NULL,
    dst_node TEXT NOT NULL,
    relation_kind TEXT NOT NULL,
    trust_tier TEXT NOT NULL CHECK (trust_tier IN ('hard_structural', 'owner_pinned', 'soft_inferred', 'candidate_weak')),
    confidence REAL NOT NULL CHECK (confidence >= 0.0 AND confidence <= 1.0),
    rationale TEXT NOT NULL DEFAULT '',
    source_episode_id TEXT,
    source_audience_scope TEXT NOT NULL,
    sensitivity TEXT NOT NULL DEFAULT 'normal' CHECK (sensitivity IN ('normal', 'l4', 'unknown')),
    t_valid_from INTEGER NOT NULL,
    t_valid_to INTEGER,
    t_created_at INTEGER NOT NULL,
    t_expired_at INTEGER
  ) STRICT;
  CREATE INDEX IF NOT EXISTS idx_edges_src ON situation_edges(owner, src_node, t_valid_to, t_expired_at);
  CREATE INDEX IF NOT EXISTS idx_edges_dst ON situation_edges(owner, dst_node, t_valid_to, t_expired_at);
`
const tombstonesSql = `
  CREATE TABLE IF NOT EXISTS blocked_edge_tombstones (
    owner TEXT NOT NULL,
    node_a TEXT NOT NULL,
    node_b TEXT NOT NULL,
    reason TEXT NOT NULL DEFAULT 'owner_unlinked',
    created_at INTEGER NOT NULL,
    PRIMARY KEY (owner, node_a, node_b)
  ) STRICT;
`

export function initializeCsrScratch(db: DatabaseSync): void {
  db.exec(edgesSql + tombstonesSql)
}

export const PERCEPTION_DDL_SQL = `
  CREATE TABLE IF NOT EXISTS actors (
    person_id TEXT PRIMARY KEY,
    owner TEXT NOT NULL,
    canonical_name TEXT NOT NULL,
    aliases_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(aliases_json)),
    handles_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(handles_json)),
    email TEXT,
    pinyin TEXT,
    surname TEXT,
    team TEXT,
    vip_weight REAL NOT NULL DEFAULT 1.0,
    is_owner INTEGER NOT NULL DEFAULT 0 CHECK (is_owner IN (0, 1)),
    updated_at INTEGER NOT NULL
  ) STRICT;

  CREATE TABLE IF NOT EXISTS stream_rosters (
    owner TEXT NOT NULL,
    stream_id TEXT NOT NULL,
    audience_scope TEXT NOT NULL,
    members_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(members_json)),
    external_members_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(external_members_json)),
    sensitivity TEXT NOT NULL DEFAULT 'normal' CHECK (sensitivity IN ('normal', 'l4', 'unknown')),
    is_playful_group INTEGER NOT NULL DEFAULT 0 CHECK (is_playful_group IN (0, 1)),
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (owner, stream_id)
  ) STRICT;

  CREATE TABLE IF NOT EXISTS presence_spans (
    span_id TEXT PRIMARY KEY,
    owner TEXT NOT NULL,
    front_app TEXT NOT NULL,
    window_title TEXT,
    active_url TEXT,
    context_key TEXT,
    ax_error_snippet TEXT,
    mic_active INTEGER NOT NULL DEFAULT 0 CHECK (mic_active IN (0, 1)),
    idle_seconds REAL NOT NULL DEFAULT 0,
    start_ts INTEGER NOT NULL,
    end_ts INTEGER NOT NULL,
    duration_ms INTEGER NOT NULL,
    workflow_state TEXT NOT NULL
  ) STRICT;
  CREATE INDEX IF NOT EXISTS idx_presence_owner_end ON presence_spans(owner, end_ts DESC);
  CREATE INDEX IF NOT EXISTS idx_presence_ctx ON presence_spans(owner, context_key, end_ts DESC);

  CREATE TABLE IF NOT EXISTS situations (
    situation_id TEXT PRIMARY KEY,
    owner TEXT NOT NULL,
    brain TEXT NOT NULL DEFAULT 'work' CHECK (brain IN ('private', 'work')),
    title TEXT NOT NULL,
    lifecycle TEXT NOT NULL DEFAULT 'active'
      CHECK (lifecycle IN ('emerging', 'active', 'blocked', 'resolved', 'collapsed')),
    synthesized_context TEXT NOT NULL DEFAULT '',
    context_revision INTEGER NOT NULL DEFAULT 1,
    primary_dri_id TEXT,
    bottleneck_actor_id TEXT,
    max_sensitivity TEXT NOT NULL DEFAULT 'normal' CHECK (max_sensitivity IN ('normal', 'l4', 'unknown')),
    project_key TEXT,
    embedding_blob BLOB,
    first_seen_at INTEGER NOT NULL,
    last_activity_at INTEGER NOT NULL,
    resolved_at INTEGER
  ) STRICT;
  CREATE INDEX IF NOT EXISTS idx_situations_active ON situations(owner, lifecycle, last_activity_at DESC);

  CREATE TABLE IF NOT EXISTS situation_episodes (
    episode_id TEXT PRIMARY KEY,
    owner TEXT NOT NULL,
    situation_id TEXT REFERENCES situations(situation_id) ON DELETE SET NULL,
    source_kind TEXT NOT NULL CHECK (source_kind IN ('im_subthread', 'meeting_window', 'workstream_rollup', 'artifact_event')),
    stream_id TEXT NOT NULL,
    audience_scope TEXT NOT NULL,
    sensitivity TEXT NOT NULL DEFAULT 'normal' CHECK (sensitivity IN ('normal', 'l4', 'unknown')),
    start_ts INTEGER NOT NULL,
    end_ts INTEGER NOT NULL,
    participants_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(participants_json)),
    event_refs_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(event_refs_json)),
    ack_actors_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(ack_actors_json)),
    clean_digest TEXT NOT NULL,
    embedding_blob BLOB,
    disentangle_mode TEXT NOT NULL CHECK (disentangle_mode IN ('hard_anchor', 'centroid_fast', 'llm_dla_sc')),
    created_at INTEGER NOT NULL
  ) STRICT;
  CREATE INDEX IF NOT EXISTS idx_episodes_sit ON situation_episodes(owner, situation_id, end_ts DESC);
  CREATE INDEX IF NOT EXISTS idx_episodes_stream ON situation_episodes(owner, stream_id, end_ts DESC);

  CREATE TABLE IF NOT EXISTS artifacts_index (
    artifact_key TEXT PRIMARY KEY,
    owner TEXT NOT NULL,
    situation_id TEXT REFERENCES situations(situation_id) ON DELETE SET NULL,
    artifact_kind TEXT NOT NULL,
    title TEXT NOT NULL,
    summary TEXT NOT NULL DEFAULT '',
    author_id TEXT,
    collaborators_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(collaborators_json)),
    touched_paths_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(touched_paths_json)),
    explicit_refs_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(explicit_refs_json)),
    state TEXT NOT NULL DEFAULT 'open',
    audience_scope TEXT NOT NULL,
    sensitivity TEXT NOT NULL DEFAULT 'normal' CHECK (sensitivity IN ('normal', 'l4', 'unknown')),
    project_key TEXT,
    embedding_blob BLOB,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  ) STRICT;
  CREATE INDEX IF NOT EXISTS idx_artifacts_author_time ON artifacts_index(owner, artifact_kind, author_id, updated_at DESC);

${edgesSql}
  CREATE TABLE IF NOT EXISTS pending_intent_anchors (
    anchor_id TEXT PRIMARY KEY,
    owner TEXT NOT NULL,
    episode_id TEXT NOT NULL,
    situation_id TEXT,
    actor_id TEXT,
    expected_kind TEXT NOT NULL,
    keywords_json TEXT NOT NULL CHECK (json_valid(keywords_json)),
    audience_scope TEXT NOT NULL,
    embedding_blob BLOB,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    matched_artifact_key TEXT
  ) STRICT;
  CREATE INDEX IF NOT EXISTS idx_pending_anchors ON pending_intent_anchors(owner, matched_artifact_key, expires_at);

${tombstonesSql}
  CREATE VIRTUAL TABLE IF NOT EXISTS search_fts USING fts5(
    doc_id UNINDEXED,
    doc_kind UNINDEXED,
    owner UNINDEXED,
    title_seg,
    body_seg,
    tokenize = 'porter unicode61'
  );
`

export const PERCEPTION_CORE_BASE_DDL_SQL = PERCEPTION_DDL_SQL + `
  CREATE TABLE IF NOT EXISTS proactive_proposals (
    proposal_id TEXT PRIMARY KEY,
    owner TEXT NOT NULL,
    situation_id TEXT,
    kind TEXT NOT NULL,
    level TEXT NOT NULL,
    title TEXT NOT NULL,
    rationale TEXT NOT NULL,
    suggested_draft TEXT,
    target_audience_scope TEXT,
    evidence_refs_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(evidence_refs_json)),
    soft_edge_tainted INTEGER NOT NULL DEFAULT 0 CHECK (soft_edge_tainted IN (0, 1)),
    redline_flags_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(redline_flags_json)),
    im_score REAL NOT NULL,
    net_utility REAL NOT NULL,
    workflow_state TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('active', 'cancelled_oob', 'accepted', 'dismissed', 'expired')),
    cancelled_reason TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  ) STRICT;
  CREATE INDEX IF NOT EXISTS idx_proposals_status ON proactive_proposals(owner, status, created_at DESC);

  CREATE TABLE IF NOT EXISTS attention_posteriors (
    owner TEXT NOT NULL,
    pattern_key TEXT NOT NULL,
    alpha REAL NOT NULL DEFAULT 2.0,
    beta REAL NOT NULL DEFAULT 2.0,
    consecutive_dismissals INTEGER NOT NULL DEFAULT 0,
    cooldown_until INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (owner, pattern_key)
  ) STRICT;
`

export const PERCEPTION_CORE_STANDALONE_CLAIMS_LOOPS_SQL = `
  CREATE TABLE IF NOT EXISTS situation_claims (
    claim_id TEXT PRIMARY KEY,
    owner TEXT NOT NULL,
    brain TEXT NOT NULL DEFAULT 'work' CHECK (brain IN ('private', 'work')),
    situation_id TEXT REFERENCES situations(situation_id) ON DELETE SET NULL,
    subject_id TEXT NOT NULL,
    predicate TEXT NOT NULL,
    topic_key TEXT NOT NULL DEFAULT 'default',
    value_text TEXT NOT NULL,
    cardinality TEXT NOT NULL CHECK (cardinality IN ('single', 'multi')),
    trust_tag TEXT NOT NULL CHECK (trust_tag IN ('owner_verified', 'sor_authoritative', 'repo_declared', 'agent_inferred', 'third_party_untrusted')),
    sensitivity TEXT NOT NULL DEFAULT 'normal' CHECK (sensitivity IN ('normal', 'l4', 'unknown')),
    audience_scope TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('active', 'contested', 'superseded', 'retracted', 'expired')),
    supersedes_id TEXT,
    t_valid_from INTEGER NOT NULL,
    t_valid_to INTEGER,
    t_recorded_at INTEGER NOT NULL,
    t_expired_at INTEGER,
    source_ref TEXT NOT NULL,
    source_quote TEXT,
    holder_id TEXT,
    confidence REAL NOT NULL DEFAULT 0.85,
    reinforcement_count INTEGER NOT NULL DEFAULT 0,
    readd_blocked_until INTEGER
  ) STRICT;
  CREATE INDEX IF NOT EXISTS idx_claims_slot ON situation_claims(owner, brain, subject_id, predicate, topic_key, status);
  CREATE INDEX IF NOT EXISTS idx_claims_sit ON situation_claims(owner, situation_id, status);

  CREATE TABLE IF NOT EXISTS situation_loops (
    loop_id TEXT PRIMARY KEY,
    owner TEXT NOT NULL,
    situation_id TEXT REFERENCES situations(situation_id) ON DELETE SET NULL,
    stream_id TEXT NOT NULL,
    audience_scope TEXT NOT NULL,
    dedupe_key TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('pending_me', 'waiting_other', 'peer_claimed', 'answered_unverified', 'done', 'snoozed', 'ignored')),
    direction TEXT NOT NULL CHECK (direction IN ('i_owe', 'waiting_on')),
    priority TEXT NOT NULL DEFAULT 'P2' CHECK (priority IN ('P0', 'P1', 'P2', 'P3')),
    category TEXT NOT NULL DEFAULT 'general',
    title TEXT NOT NULL,
    source_quote TEXT NOT NULL DEFAULT '',
    source_ref TEXT NOT NULL,
    counterparty_id TEXT,
    claimed_by_peer_id TEXT,
    resolution TEXT,
    due_at INTEGER,
    opened_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    closed_at INTEGER,
    UNIQUE(owner, dedupe_key)
  ) STRICT;
  CREATE INDEX IF NOT EXISTS idx_loops_owner_state ON situation_loops(owner, state, updated_at DESC);
  CREATE INDEX IF NOT EXISTS idx_loops_sit ON situation_loops(owner, situation_id, state);
`

export const PERCEPTION_CORE_DDL_SQL = `${PERCEPTION_CORE_BASE_DDL_SQL}\n${PERCEPTION_CORE_STANDALONE_CLAIMS_LOOPS_SQL}`
