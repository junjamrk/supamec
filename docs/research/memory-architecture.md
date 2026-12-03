# Memory architecture for a local-first chief-of-staff agent

Date: 2026-12-03. Scope: research for the memory/knowledge redesign. The settled decisions (obligation ledger, observations as hot memory, three tiers, federation, no autonomous side effects in phase 1, gold-set evaluation) are treated as fixed. Every source below is a primary source fetched on this date. Claims marked **[inference]** are my design reasoning, not something a source states.

---

## TL;DR

1. **Build it on SQLite. Borrow ideas from the libraries; don't adopt one.** Every memory library surveyed (Letta, Mem0, LangMem, Zep/Graphiti, Cognee, A-MEM) assumes memory is *extracted from conversation by an LLM*. In this agent the world lives in systems of record (SoR) that can be queried again, and no library models freshness ("how recently did we check?") or obligations. Graphiti comes closest, but it needs a graph database and puts an LLM in the write path.
2. **Hot tier: an HTTP-cache-style freshness model over an append-only observation log.** Each probe result is stored with `max-age`, `stale-while-revalidate` and `stale-if-error` windows ([RFC 9111](https://www.rfc-editor.org/rfc/rfc9111), [RFC 5861](https://www.rfc-editor.org/rfc/rfc5861)). Entity state is a rebuildable projection ([event sourcing](https://martinfowler.com/eaaDev/EventSourcing.html)). No LLM is involved in writing SoR state.
3. **Discover obligations by listing sources, not by scanning chat for URLs.** Each source runs periodic list queries such as "approvals pending me" or "MRs requesting my review", and inbound events act as invalidation hints. This is the Kubernetes list+watch / informer pattern ([client-go cache](https://pkg.go.dev/k8s.io/client-go/tools/cache), [API concepts](https://kubernetes.io/docs/reference/using-api/api-concepts/)). It fixes the audit finding that probes are only ever created from chat URLs.
4. **Use "1.5-temporal" storage, not full bitemporal.** Every row carries `occurred_at`/`source_updated_at` (valid time) and `recorded_at` (system time), following [XTDB](https://docs.xtdb.com/about/time-in-xtdb.html) and [Zep's four timestamps](https://arxiv.org/html/2501.13956v1). That makes it possible to replay "what did the agent believe at time T", which both evaluation and debugging need.
5. **Verify before claiming, enforced by structure rather than by prompt.** The context shows each SoR fact with its age and a FRESH / STALE / EXPIRED label. Expired facts that are about to be shown are re-probed first (read-only, no approval). The rule is "assert FRESH, say 'as of' for STALE, re-probe EXPIRED". This is what removes the constant hedging.
6. **Cold tier is plain-text files in git, compiled into deterministic predicates.** This follows the pattern of [Letta MemFS](https://docs.letta.com/concepts/memfs) and [CLAUDE.md](https://code.claude.com/docs/en/memory). Feedback such as "以后这类不用管" ("don't bother with this kind from now on") becomes a *proposed* rule. The user sees a dry run against history and the gold set, confirms, and the rule is committed. The LLM never edits rules silently, and suppression is applied in code, not in the prompt.
7. **Evaluate by replaying the gold set against the as-of ledger.** Measure must-handle recall, the re-surfacing rate (target 0), and the share of SoR claims backed by a fresh observation (claim-level scoring in the style of [FActScore](https://arxiv.org/abs/2305.14251) and [ALCE](https://arxiv.org/abs/2305.14627)). Public benchmarks ([LongMemEval](https://arxiv.org/abs/2410.10813), [LoCoMo](https://arxiv.org/abs/2402.17753)) only sanity-check the warm tier.

---

## 1. Data-model findings from primary sources

| Concept | What the source says | What we take from it |
|---|---|---|
| Event sourcing | "Capture all changes to an application state as a sequence of events" ([Fowler](https://martinfowler.com/eaaDev/EventSourcing.html)). Snapshots are an optimization and the event stream stays the source of truth. Handlers must be idempotent. Events should capture intent, not just resulting state ([Azure pattern](https://learn.microsoft.com/en-us/azure/architecture/patterns/event-sourcing)). | `event` + `observation` are append-only. `entity_state`, `obligation` and `episode` are projections that can be rebuilt. |
| External queries | Replaying needs the *past* answer to an external query. One fix is a gateway that "remembers the responses to its queries"; "if the external data changes slowly it may be reasonable to only remember changes" ([Fowler](https://martinfowler.com/eaaDev/EventSourcing.html)). | This is the observation log. Store a new observation row only when the normalized fields change; record every probe in a tiny `probe_run` row. That stops hundreds of identical status lookups from bloating storage. |
| CQRS | "For most systems CQRS adds risky complexity" ([Fowler](https://martinfowler.com/bliki/CQRS.html)). | **[inference]** Update projections synchronously in the same SQLite transaction. No async read models and no broker. |
| Bitemporality | System time (when the DB learned something) is distinct from valid time (when it was true in the world). "Any time you hear 'as of' or 'with effect from'… the answer is probably 'valid time'" ([XTDB](https://docs.xtdb.com/about/time-in-xtdb.html); [Fowler](https://martinfowler.com/articles/bitemporal-history.html)). | `source_updated_at`/`occurred_at`/`due_at` are valid time. `recorded_at` is system time. |
| Datomic | Datoms are immutable 5-tuples (E, A, V, Tx, added?) ([data model](https://docs.datomic.com/whatis/data-model.html)), queried with `as-of`/`since`/`history` ([filters](https://docs.datomic.com/reference/filters.html)). Transactions are reified "and can have assertions made about them (provenance etc)" ([tx model](https://docs.datomic.com/transactions/model.html)). | Every derived row points back to the event or observation that produced it (`evidence`). |
| Graphiti/Zep | Edges carry `t_valid`/`t_invalid` (world time) and `t'_created`/`t'_expired` (ingestion time). An LLM detects contradictions, which invalidate old edges rather than delete them. Episodes (message, text or JSON) are a non-lossy store with bidirectional provenance ([Zep paper §2](https://arxiv.org/html/2501.13956v1); [Graphiti](https://github.com/getzep/graphiti)). | Use these four timestamps on `relation` and `durable_fact`. For SoR data, replace LLM contradiction detection with "the newest observation of the same field wins". |
| Kubernetes informer | Its cache is "eventually consistent with the authoritative state". Resync re-delivers cached objects "and does not add any interactions with the authoritative storage" ([client-go](https://pkg.go.dev/k8s.io/client-go/tools/cache)). When watch history is lost (HTTP 410 Gone), clients clear the cache and re-list ([API concepts](https://kubernetes.io/docs/reference/using-api/api-concepts/)). | Run two separate loops. *Re-evaluate* is local and cheap (deadlines, rules). *Re-probe* is remote and governed by TTL. Run a periodic **list** for discovery, and re-list after an event-stream gap. |
| HTTP caching | `response_is_fresh = freshness_lifetime > current_age`. Heuristic freshness is "no more than some fraction of the interval since" Last-Modified, "typically… 10%" ([RFC 9111 §4.2](https://www.rfc-editor.org/rfc/rfc9111)). `stale-while-revalidate` serves stale data while refreshing in the background; `stale-if-error` serves stale data when the origin fails ([RFC 5861](https://www.rfc-editor.org/rfc/rfc5861)). | Per-type TTL, SWR and SIE windows, plus the 10% heuristic for unknown types. This replaces the current "TTL doubling up to 2h". |

---

## 2. Agent memory systems: comparison

| System | Memory model | Time / freshness | Write path | Inspectable / editable | Fit for an SoR-centric chief | Take |
|---|---|---|---|---|---|---|
| **MemGPT → Letta** | Main context = system instructions + working context + FIFO queue (with a recursive summary of evicted turns); external = recall + archival storage; "memory pressure" warning at about 70% of the window ([paper](https://arxiv.org/html/2310.08560v2)). Blocks have label, description, char `limit` and `read_only` ([blocks](https://docs.letta.com/v1-sdk/memory/memory-blocks)). Now **MemFS**: git-backed Markdown; root files are loaded every turn, subdirectories are indexed and loaded on demand, and every edit is a commit ([MemFS](https://docs.letta.com/concepts/memfs)). | None for facts | Agent edits through tools. "Dreaming" subagents consolidate in the background; the optional agent review "does not ask you for approval" ([memory & dreaming](https://docs.letta.com/configuration/memory)) | Strong (files, git diffs) | Good fit for the cold tier. No notion of external state or staleness. | Borrow: pinned blocks with caps, git-backed text, background consolidation. Don't adopt the runtime (it would replace the chief). |
| **Sleep-time compute** | Pre-compute over the context before queries arrive. About 5× less test-time compute, most effective when queries are predictable ([paper](https://arxiv.org/abs/2504.13171)) | n/a | Offline | n/a | Very good fit: "what's on my plate" is the most predictable query there is. | Borrow: background sweeps that pre-render the ledger digest. |
| **Mem0** | LLM extracts facts, then the LLM picks ADD/UPDATE/DELETE/NOOP. The graph variant marks conflicting edges invalid instead of deleting them ([paper](https://arxiv.org/html/2504.19413v1)). The April 2026 algorithm is **ADD-only** ("Memories accumulate; nothing is overwritten") with fused semantic + BM25 + entity retrieval and time-aware ranking ([repo](https://github.com/mem0ai/mem0)). | Ranking only | LLM per message | API | Conversation facts only. It would copy SoR state into stale LLM text. | Borrow: append-only, entity linking, fused retrieval. Note that the project itself moved away from in-place UPDATE/DELETE. |
| **LangMem** | Semantic (collection vs **profile** = one current-state document), episodic, and procedural (prompt rules refined from feedback). Memory can be formed in the hot path (adds latency) or in the background ([guide](https://langchain-ai.github.io/langmem/concepts/conceptual_guide/)) | None | LLM | Store API | The taxonomy is useful. The procedural prompt optimizer rewrites prompts, which is a drift risk. | Borrow: profile vs collection, background formation. Avoid auto-rewritten prompts. |
| **Zep / Graphiti** | Episodes → entities/facts → communities, with bitemporal edges and LLM invalidation ([paper](https://arxiv.org/html/2501.13956v1)). Needs Neo4j, FalkorDB, Neptune or the embedded Relate backend ([repo](https://github.com/getzep/graphiti)) | Validity of truth, but not recency of verification | LLM extraction + resolution | Graph | The closest concept. Heavy infrastructure. **[inference]** LLM writes for hundreds of structured probes a day would be costly and nondeterministic. | Borrow: the 4-timestamp schema and episode provenance. Skip the graph DB. |
| **Cognee** | KG + vectors; `remember`/`recall`/`improve`/`forget`; ontologies; "session distillation" ([repo](https://github.com/topoteretes/cognee)). The paper is about tuning KG-RAG hyperparameters ([paper](https://arxiv.org/abs/2505.24478)) | None | LLM pipeline | Graph view | Oriented to documents and KGs. | Little to borrow beyond ontology-typed extraction. |
| **A-MEM** | Zettelkasten notes (content, time, keywords, tags, context, links). "Memory evolution" rewrites older notes ([paper](https://arxiv.org/html/2502.12110)) | Timestamp | LLM | Weak | Poor fit: mutating history is the drift we want to avoid. | Possibly link generation between warm episodes. |
| **Generative Agents** | Memory stream; retrieval score = recency (0.995 decay per hour) + importance (LLM 1–10) + relevance; reflections trigger when summed importance exceeds 150 ([paper](https://arxiv.org/abs/2304.03442), [full text](https://ar5iv.labs.arxiv.org/html/2304.03442)) | Recency decay | LLM | No | Warm retrieval only. | Borrow: the scoring for episode retrieval. |
| **ChatGPT memory / Pulse** | "Saved memories" plus chat-history reference (Apr 2025) ([post](https://openai.com/index/memory-and-new-controls-for-chatgpt/)). Editable memory summary, "Don't mention this again", and a *Sources* list under answers ([FAQ](https://help.openai.com/en/articles/8590148-memory-faq)). Pulse does nightly asynchronous research from memory, chats, feedback and connected calendar/mail, curated with thumbs up/down. Stated limitation: "you may get tips for a project you already completed" ([Pulse](https://openai.com/index/introducing-chatgpt-pulse/)) | None visible | Product-internal | Summary, sources, feedback history | Proactive, but **not verified against systems of record**. Its own limitation is exactly our re-surfacing failure. | Borrow: nightly digest, one-tap feedback, visible sources, suppression. Add SoR verification. |
| **Claude memory** | Project-scoped memory with a view/edit summary and incognito chats ([announcement](https://www.anthropic.com/news/memory)). The API memory tool is client-side `/memories` files for "just-in-time" retrieval ([docs](https://platform.claude.com/docs/en/agents-and-tools/tool-use/memory-tool)). Claude Code separates human-written CLAUDE.md (rules) from auto memory (types user/feedback/project/reference). Auto memory "skips anything it can derive from the codebase", loads only the first 200 lines / 25KB, and the docs say these files are "context… not enforced configuration"; to block an action, use a hook ([docs](https://code.claude.com/docs/en/memory)) | None | Agent + human | Files | Strong principles. | Borrow: **don't memorize what can be re-probed**; human rules vs agent notes; hard rules belong in code; cap always-on memory. |

**Recommendation: build.** No library has obligations, a probe/TTL model or read-only re-probe. Adopting Letta or Graphiti would bring a second runtime or a graph DB into a system whose main problem is already having about 15 overlapping stores. **[inference]** Target shape: one SQLite file (WAL) plus one git directory of Markdown. Use a single FTS5 index ([external-content table](https://www.sqlite.org/fts5.html)) in place of the current three. Add embeddings only if gold-set evaluation shows FTS + entity joins miss things.

---

## 3. Recommended schema (SQLite DDL sketch)

Principles: `event`, `observation`, `probe_run` and `claim` are append-only. Every other table is a projection that can be rebuilt by replaying them, except `rule`/`durable_fact`, which are compiled caches of git files. All times are UTC ISO-8601. Ids are ULIDs.

```sql
-- Who we read from: CLIs, Feishu, peer agents, dispatched code agents. All read-only in phase 1.
CREATE TABLE source (
  id TEXT PRIMARY KEY, kind TEXT NOT NULL CHECK (kind IN ('cli','im','calendar','peer_agent','code_agent','user')),
  name TEXT NOT NULL, trust TEXT NOT NULL DEFAULT 'authoritative'   -- authoritative | reported | inferred
) STRICT;

-- Inbound + internal events (chat messages, bot notifications, obligation lifecycle, feedback, agent outputs).
CREATE TABLE event (
  id TEXT PRIMARY KEY,
  stream TEXT NOT NULL,                 -- 'thread:<id>' | 'obligation:<id>' | 'entity:<key>'
  type TEXT NOT NULL,                   -- chat.message | bot.notified | obligation.opened | obligation.dismissed | feedback.given ...
  source_id TEXT NOT NULL REFERENCES source(id),
  external_id TEXT,                     -- message id, notification id
  actor TEXT,                           -- person entity id
  occurred_at TEXT NOT NULL,            -- valid time (as stated by source)
  recorded_at TEXT NOT NULL,            -- system time (our clock)
  payload TEXT NOT NULL CHECK (json_valid(payload)),
  UNIQUE (source_id, external_id, type) -- idempotent ingestion
) STRICT;
CREATE INDEX event_stream ON event(stream, occurred_at);

CREATE TABLE entity (
  id TEXT PRIMARY KEY,                  -- canonical key, e.g. 'mr:<repo>!123', 'approval:<id>', 'person:<id>'
  type TEXT NOT NULL,                   -- approval | merge_request | ci_run | ticket | security_risk | thread | calendar_event | person | project
  source_id TEXT REFERENCES source(id), external_id TEXT, title TEXT, url TEXT,
  first_seen_at TEXT NOT NULL
) STRICT;
CREATE TABLE entity_alias (alias TEXT PRIMARY KEY, entity_id TEXT NOT NULL REFERENCES entity(id)) STRICT; -- URLs, short ids

-- Read-only query definitions: per-entity 'get' and per-source discovery 'list'.
CREATE TABLE probe_spec (
  id TEXT PRIMARY KEY, source_id TEXT NOT NULL REFERENCES source(id),
  mode TEXT NOT NULL CHECK (mode IN ('get','list')), entity_type TEXT NOT NULL,
  command TEXT NOT NULL,                -- argv template; must be side-effect-free (allowlisted)
  cadence_s INTEGER                     -- for 'list' discovery sweeps
) STRICT;

-- Every probe execution (tiny; append-only). Proves "we checked at T" even when nothing changed.
CREATE TABLE probe_run (
  id TEXT PRIMARY KEY, probe_spec_id TEXT NOT NULL REFERENCES probe_spec(id), entity_id TEXT,
  started_at TEXT NOT NULL, finished_at TEXT, status TEXT NOT NULL,  -- ok | error | not_found | forbidden | timeout
  trigger TEXT NOT NULL,                -- ttl | event_hint | pre_claim | discovery | user
  observation_id TEXT                   -- set only if state changed (new observation row)
) STRICT;

-- Hot memory: normalized SoR state, written only when fields change (Fowler's "only remember changes").
CREATE TABLE observation (
  id TEXT PRIMARY KEY,
  entity_id TEXT NOT NULL REFERENCES entity(id),
  source_id TEXT NOT NULL REFERENCES source(id),
  fields TEXT NOT NULL CHECK (json_valid(fields)),   -- {"state":"merged","reviewers":[...],"updated_at":...}
  fields_hash TEXT NOT NULL,
  source_updated_at TEXT,               -- valid time as reported by SoR (Last-Modified analogue)
  observed_at TEXT NOT NULL,            -- when we (or the peer) saw it; peers' times are preserved, not re-stamped
  recorded_at TEXT NOT NULL,
  raw_ref TEXT                          -- path/hash of raw CLI output blob, for audit
) STRICT;
CREATE INDEX obs_entity ON observation(entity_id, observed_at DESC);

-- Projection: current state + freshness (rebuildable from observation + probe_run).
CREATE TABLE entity_state (
  entity_id TEXT PRIMARY KEY REFERENCES entity(id),
  state TEXT NOT NULL, fields TEXT NOT NULL, is_terminal INTEGER NOT NULL,
  observation_id TEXT NOT NULL REFERENCES observation(id),
  last_changed_at TEXT NOT NULL,        -- drives heuristic TTL
  last_confirmed_at TEXT NOT NULL,      -- latest ok probe_run, changed or not
  fresh_until TEXT NOT NULL, swr_until TEXT NOT NULL, sie_until TEXT NOT NULL,
  next_probe_at TEXT, consecutive_failures INTEGER NOT NULL DEFAULT 0
) STRICT;

-- Graphiti-style relations (MR implements ticket; person reviews MR; risk belongs to project).
CREATE TABLE relation (
  id TEXT PRIMARY KEY, subject_id TEXT NOT NULL, predicate TEXT NOT NULL, object_id TEXT NOT NULL,
  valid_from TEXT, valid_to TEXT,       -- world time
  recorded_at TEXT NOT NULL, expired_at TEXT,   -- system time; set when superseded, never deleted
  evidence_id TEXT NOT NULL             -- observation or event id
) STRICT;

-- The ledger (projection over events + observations + rules).
CREATE TABLE obligation (
  id TEXT PRIMARY KEY,
  key TEXT NOT NULL UNIQUE,             -- dedupe: 'approval:<id>:me', 'commit:<thread>:<msg>'
  direction TEXT NOT NULL CHECK (direction IN ('i_owe','owed_to_me','waiting_on')),
  kind TEXT NOT NULL,                   -- review | approve | respond | fix_ci | resolve_ticket | remediate_risk | attend | deliver
  origin TEXT NOT NULL CHECK (origin IN ('sor','chat_commitment','peer','user')),
  subject_entity_id TEXT REFERENCES entity(id), counterparty_id TEXT,
  title TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('open','snoozed','done','dismissed','suppressed','superseded')),
  status_reason TEXT, rule_id TEXT,     -- when suppressed by a rule
  due_at TEXT, due_basis TEXT,          -- sor | stated | inferred
  priority INTEGER NOT NULL DEFAULT 2,
  opened_at TEXT NOT NULL, closed_at TEXT, snooze_until TEXT,
  closed_fingerprint TEXT,              -- hash of material SoR fields at close; reopen only if it changes
  verified_observation_id TEXT, verified_at TEXT
) STRICT;
CREATE INDEX obligation_open ON obligation(status, due_at);

CREATE TABLE evidence (                 -- evidence chain for obligations, episodes, facts, rules
  owner_id TEXT NOT NULL, ref_id TEXT NOT NULL,
  ref_kind TEXT NOT NULL CHECK (ref_kind IN ('event','observation','episode','feedback')),
  role TEXT NOT NULL,                   -- created_by | verified_by | closed_by | contradicted_by
  added_at TEXT NOT NULL, PRIMARY KEY (owner_id, ref_id, role)
) STRICT;

-- Warm tier: episodes summarize event spans; raw events remain the non-lossy store.
CREATE TABLE episode (
  id TEXT PRIMARY KEY, kind TEXT NOT NULL,    -- thread | meeting | incident | decision | code_agent_session
  title TEXT NOT NULL, summary TEXT NOT NULL, importance INTEGER,
  started_at TEXT NOT NULL, ended_at TEXT, summarized_through_event_id TEXT,
  recorded_at TEXT NOT NULL
) STRICT;
CREATE TABLE episode_link (episode_id TEXT NOT NULL, ref_id TEXT NOT NULL, ref_kind TEXT NOT NULL,  -- event | entity
  PRIMARY KEY (episode_id, ref_id)) STRICT;

-- Cold tier: compiled caches of git-tracked Markdown (files are the source of truth).
CREATE TABLE durable_fact (
  id TEXT PRIMARY KEY, subject_id TEXT, text TEXT NOT NULL,
  valid_from TEXT, valid_to TEXT, recorded_at TEXT NOT NULL, expired_at TEXT,
  origin TEXT NOT NULL,                 -- user_stated | inferred_confirmed
  file_path TEXT NOT NULL, git_sha TEXT NOT NULL
) STRICT;
CREATE TABLE rule (
  id TEXT PRIMARY KEY, kind TEXT NOT NULL,  -- suppress | demote | digest_only | route | style | playbook
  match TEXT CHECK (match IS NULL OR json_valid(match)), action TEXT,
  enabled INTEGER NOT NULL, review_at TEXT,
  file_path TEXT NOT NULL, git_sha TEXT NOT NULL,
  hits INTEGER NOT NULL DEFAULT 0, last_hit_at TEXT
) STRICT;

-- What the agent asserted, and on what evidence (verify-before-claim + eval).
CREATE TABLE claim (
  id TEXT PRIMARY KEY, turn_event_id TEXT NOT NULL, entity_id TEXT, field TEXT, value TEXT,
  observation_id TEXT, freshness_at_claim TEXT NOT NULL  -- fresh | swr | expired | none
) STRICT;

-- One FTS index (external content) over episode summaries, message text, facts.
CREATE VIRTUAL TABLE search_fts USING fts5(kind, ref_id UNINDEXED, body, content='');
```

Notes. Chat-derived commitments ("I'll send it Friday") enter as `event` rows. An extractor proposes an `obligation` with `origin='chat_commitment'` and `due_basis='stated'`, resolving relative dates against the message timestamp, as Zep does with `t_ref` ([Zep §2.1](https://arxiv.org/html/2501.13956v1)). Peer agents and code agents are just `source` rows. Their reports are observations with `trust='reported'`, which can't close an `i_owe` obligation until an authoritative source confirms it **[inference]**. The [MCP resources spec](https://modelcontextprotocol.io/specification/2025-06-18/server/resources) already defines `resources/subscribe`, update notifications and `lastModified`/`priority` annotations, so it is a candidate transport for the peer Source protocol **[inference]**.

---

## 4. Freshness policy per entity type

The model is RFC 9111/5861 semantics applied to `last_confirmed_at`:

- **FRESH** when `age ≤ ttl`.
- **SWR** when `age ≤ ttl + swr`: serve the value with "as of", and refresh in the background.
- **EXPIRED** otherwise: re-probe (blocking) before asserting. If the probe fails, serve the last-known value with an explicit "as of" and the error, until `sie` runs out.
- TTL drops to the "urgent" value when a linked obligation is due within 4h.
- Unknown types use the heuristic `ttl = clamp(0.1 × (now − last_changed_at), 5 min, 24 h)`, adapted from RFC 9111 §4.2.2.

**All numbers below are [inference] starting points to tune on the gold set (stale-claim rate vs. probe cost).**

| Entity type | Active-state TTL / SWR | Terminal-state TTL | Discovery list (work hrs / off) | Re-probe triggers | Notes |
|---|---|---|---|---|---|
| Approval (pending **me**) | 15 min / 15 min; urgent 5 min | approved/rejected/withdrawn: 7 d | "pending my approval": 15 min / 60 min | approval-bot message; chat mention or link; pre-claim; due < 4 h | Missing it is costly; this is the core of i_owe. |
| Approval (I submitted, waiting) | 60 min / 60 min | 7 d | "my in-flight submissions": 60 min | approver replies in chat; user asks | Drives `waiting_on` nudges. |
| Merge request | review requested of me: 15 min; authored by me: 30 min; SWR = TTL | merged: 7 d (irreversible); closed: 1 d (can reopen) | "MRs requesting my review", "my open MRs": 15 min / 60 min | link in chat; new-commit or comment notification; CI finished on head; pre-claim "merged/approved" | Key by MR id. "Latest CI for MR" is a relation, not a field. |
| CI build/run | queued/running: 3 min with backoff to terminal / 2 min | terminal: immutable (a run id never changes; a rerun is a new entity) | "my failed runs, last 24 h": 30 min | MR update; user asks; "latest run on branch X" is its own query entity (TTL 10 min) | Immutable terminal states make most CI lookups cacheable forever. |
| Oncall ticket | P0/P1 assigned to me: 5 min; other open: 30 min; SWR = TTL | resolved: 1 d (may reopen); closed: 7 d | "assigned to me / my queue": 10 min on shift, 60 min off | incident-group chat activity; shift start; SLA < 1 h; pre-claim | Tie cadence to the oncall schedule. |
| Security risk | open, owned by me: 12 h / 12 h; due ≤ 24 h: 1 h | closed/accepted: 7 d | "risks owned by me/my projects": daily (weekday morning) | security-bot notification; pre-claim; SLA approaching | Changes slowly. The SLA deadline is the main signal. |
| Chat thread | push-based, not probed. Freshness = event-stream lag. "Awaiting my reply" is re-evaluated on every event | thread idle 14 d → close episode | backfill on reconnect or gap (410-Gone-style re-list) | before reminding "X hasn't replied", re-read the thread (TTL 10 min) | Source of chat commitments. Persist raw events. |
| Calendar event | today: 30 min; future: 6 h; SWR = TTL | ended: immutable | "my next 7 days": 60 min | invite/update notification; T−15 min; pre-claim "meeting at…" | Cancellations and moves are the risk. |

---

## 5. Context assembly and verify-before-claim

Grounding: "find the smallest possible set of high-signal tokens", combining pre-loaded context with "just in time" tools that hold lightweight identifiers ([Anthropic context engineering](https://www.anthropic.com/engineering/effective-context-engineering-for-ai-agents)). Models use information at the start and end of the context best ([Lost in the Middle](https://arxiv.org/abs/2307.03172)). MemGPT's FIFO keeps a recursive summary of evicted turns ([MemGPT](https://arxiv.org/html/2310.08560v2)). So the ledger and rules go first, the current message goes last, and anything deeper is a tool call. The ledger is **injected as structured state, not retrieved**: the question "what's on my plate" must never depend on embedding similarity **[inference]**.

```python
def assemble_context(turn, B):                      # B = token budget
    now = clock()
    refs   = resolve_entities(turn.text)             # aliases/URL patterns first; LLM fallback only if unresolved
    ledger = q("SELECT * FROM obligation WHERE status='open' OR (status='snoozed' AND snooze_until<=?)", now)
    top    = sorted(ledger, key=urgency)[:K]          # due proximity, direction(i_owe>waiting_on), priority, age
    focus  = refs | {o.subject_entity_id for o in top}

    # Verify-before-claim, part 1: refresh what we are about to show.
    expired = [e for e in focus if freshness(e, now) == EXPIRED]
    probe_parallel(expired, trigger='pre_claim', timeout=5s)    # read-only allowlisted CLIs; no approval
    for e in focus:
        if freshness(e, now) == SWR: enqueue_background_probe(e) # stale-while-revalidate

    sections = [   # fixed order → stable prefix for prompt caching
      ("rules",    always_on_rules(),                                     0.06*B),
      ("ledger",   render_ledger(top, bucket_counts(ledger)),             0.12*B),  # "+37 more: ledger.query()"
      ("entities", render_states(focus),                                  0.12*B),  # value, age, FRESH|SWR|EXPIRED, obs id
      ("facts",    durable_facts(about=focus | people(turn)),             0.05*B),
      ("episodes", top_episodes(turn, focus, score=recency+importance+relevance), 0.12*B),
      ("history",  recent_turns_with_recursive_summary(turn.thread),      None),    # remainder
    ]
    return pack(sections, B) + [turn.text]            # current message last

def freshness(e, now):
    s, p = entity_state[e], policy(e.type, entity_state[e].state)
    ttl = p.urgent_ttl if due_within(e, 4*h) else (p.ttl or clamp(0.1*(now - s.last_changed_at), 5*m, 24*h))
    age = now - s.last_confirmed_at
    return FRESH if age <= ttl else SWR if age <= ttl + p.swr else EXPIRED
```

Episodes are selected with entity joins first (`episode_link`), then FTS. Scoring follows Generative Agents (recency + importance + relevance), and LangMem's guidance that recall should combine similarity with importance and strength ([LangMem](https://langchain-ai.github.io/langmem/concepts/conceptual_guide/)). Tools for depth: `ledger.query`, `entity.get(refresh=True)`, `episodes.search`, `rules.list`.

**Verify-before-claim policy** **[inference]**, with HTTP semantics as the template:

1. Any statement about SoR state must cite an `observation_id`, and is logged as a `claim` row with `freshness_at_claim`.
2. FRESH: assert plainly with the time ("MR !123 merged, checked 14:02").
3. SWR: assert with "as of 13:20" while the background refresh runs.
4. EXPIRED: re-probe first. If the probe fails, say "last seen *X* at *T*; refresh failed: *reason*" (stale-if-error). Never say a bare "can't confirm".
5. A post-generation checker extracts state claims (FActScore-style atomic claims). Uncited or expired claims are either re-probed and regenerated, or marked as unverified. In phase 1 the checker logs only, feeding the metric in §7.

Background loops, analogous to sleep-time compute ([paper](https://arxiv.org/abs/2504.13171)):

- discovery `list` sweeps
- the TTL refresh queue for entities linked to open obligations
- event-hint invalidation (a chat mention or bot message marks the entity EXPIRED)
- a nightly job that summarizes episodes, reviews rules, compacts observations and pre-renders the morning digest. The digest is Pulse-like, but every item is SoR-verified.

---

## 6. Feedback → durable rules

Lessons from the sources:

- Claude Code keeps human-authored rules separate from agent notes, and says memory files are "context… not enforced configuration"; hard blocks belong in hooks ([docs](https://code.claude.com/docs/en/memory)).
- Letta MemFS commits every memory edit to git, which gives history and diffs ([MemFS](https://docs.letta.com/concepts/memfs)). But its optional pre-apply review is done by the agent, not the user ([dreaming](https://docs.letta.com/configuration/memory)).
- ExpeL manages insights with ADD/EDIT/UPVOTE/DOWNVOTE and an importance count (new insights start at 2 and are removed at 0) to guard against misleading insights ([ExpeL](https://ar5iv.labs.arxiv.org/html/2308.10144)).
- ChatGPT's "Don't mention this again" reduces references without deleting the source ([FAQ](https://help.openai.com/en/articles/8590148-memory-faq)).
- A-MEM's "memory evolution" and LangMem's prompt optimizer rewrite memory automatically. That is the drift to avoid.

Design **[inference]**:

1. **Every feedback is an event first.** Examples: dismiss, done, snooze, not-mine, "以后这类不用管" ("don't bother with this kind from now on"). The item-level effect is immediate. The obligation moves to `dismissed`/`done` with `closed_fingerprint` = a hash of its material SoR fields. It **reopens only if that fingerprint changes** (a new revision, a re-requested review). This is what produces zero re-surfacing.
2. **Generalization is a proposal, never an edit.** For "this kind" feedback, the LLM drafts a rule from a *fixed per-type field vocabulary* (source, entity_type, role, project, pipeline, severity, counterparty…) plus a one-line rationale.
3. **Dry run before commit.** Evaluate the predicate over the last 30–90 days of obligations. Show "would have hidden 14 items" with examples, plus any **collisions with gold-set must-handle items**. Any collision blocks the rule until the user narrows it.
4. **The user confirms with one tap on a card.** A Markdown file is then written and committed to the memory git directory. `rule` in SQLite is a cache rebuilt from files, keyed by `git_sha`. Hand edits are first-class, and invalid predicates fail loudly on load.
5. **Deterministic application.** `suppress`/`demote`/`digest_only` predicates run in the ledger projection, not in the prompt. Suppressed obligations still exist with `status='suppressed'` and `rule_id`, so they can be audited ("hidden by R-0007"). The weekly digest reports "12 items hidden by 3 rules".
6. **Soft rules** (`style`, `playbook`) are prose injected into the always-on block, capped the way Claude Code caps MEMORY.md. ExpeL-style up/down counts may *rank* them. Changes still go through propose → confirm.
7. **Hygiene.** Track `hits`/`last_hit_at`. Rules with zero hits past `review_at` are flagged. Every rule links its originating feedback events through `evidence`.

```markdown
---
id: R-0007
kind: suppress
match: { source: ci, entity_type: ci_run, pipeline_glob: "nightly-*", my_role: watcher }
action: { surface: never, count_in_digest: true }
created_from: [evt_01JE…, evt_01JF…]
review_at: 2027-03-03
---
Nightly pipeline failures where I'm only a watcher are not my obligation.
User said "以后这类不用管" on two such alerts (2026-12-02).
```

---

## 7. Evaluation against the gold set

Public benchmarks test conversational memory: LongMemEval covers extraction, multi-session reasoning, temporal reasoning, knowledge updates and abstention ([paper](https://arxiv.org/abs/2410.10813)); LoCoMo covers very long dialogues ([paper](https://arxiv.org/abs/2402.17753)); MemoryAgentBench adds selective forgetting ([paper](https://arxiv.org/abs/2507.05257)). They don't cover obligations in systems of record, so use them only as warm-tier smoke tests. The core evaluation is the user-labeled gold set, replayed **as-of** using `recorded_at`. That replay is the main practical payoff of keeping system time **[inference]**.

**Gold set.** Over N working days, the user labels three things:

- every obligation that **must be handled**, with its key, the time it became actionable and its deadline
- items that were **handled** (with `handled_at`)
- items that should be **ignored**

To label efficiently, seed the candidates from the union of discovery lists and chat extraction, and let the user add misses.

| Metric | Definition | Target |
|---|---|---|
| Must-handle recall | share of gold must-handle items surfaced before their deadline (also report median time-to-surface) | ≥ 0.95 |
| Precision / noise | share of surfaced items labeled ignore | track; drive down with rules |
| **Re-surfacing rate** | surfacings of items after their gold `handled_at` without a fingerprint change | **0** |
| **Fresh-backed claim share** | among atomic SoR-state claims in outputs, the share citing an observation that was FRESH or SWR at claim time (ALCE citation precision analogue) | ≥ 0.95 |
| Claim correctness | claims matching the SoR state at claim time, judged from later observation history | ≥ 0.98 |
| Unwarranted hedge rate | "can't confirm"-style replies where a fresh observation existed or a probe succeeded | → 0 |
| Abstention correctness | says "unknown/last seen" when the probe fails (LongMemEval abstention analogue) | track |
| Rule safety | gold must-handle items hidden by any rule | 0 |
| Cost | probes/hour per source; p95 latency added by pre-claim probes | budgeted |

Run the eval on every change to the policy table, the rules or the extractors. Every new rule adds its triggering items to the gold set as "should suppress".

---

## 8. Open questions

1. **Probe capabilities.** Do the internal CLIs expose `updated_at` or ETag-like versions (for cheap change detection), list filters for "pending me", and rate limits? This decides whether the TTLs in §4 are affordable.
2. **Push availability.** Which systems of record emit bot or webhook notifications we can ingest as events? Each push source lets polling TTLs be relaxed.
3. **Chat-commitment extraction precision.** What false-positive rate is tolerable for "I'll do X by Friday" obligations? Should they require one-tap confirmation in phase 1?
4. **"Material change" fingerprint.** Which fields per type should reopen a dismissed obligation (new MR revision: yes; new comment: probably not)?
5. **Peer federation semantics.** Which fields may peers share (privacy)? How should conflicts between a peer's report and our own observation resolve? How should freshness propagate (keep the peer's `observed_at`)?
6. **Retention and compaction.** How long to keep `probe_run` rows and raw CLI blobs, and should episodes be summarized on a schedule or at idle?
7. **Embeddings.** Do FTS5 plus entity joins reach target recall on the warm tier, or is a vector index needed?
8. **Migration.** Which of the ~15 current stores contain user-authored content worth importing into the git cold tier (for example, the diverged persona files), and which can simply be dropped because they are re-derivable from systems of record?
