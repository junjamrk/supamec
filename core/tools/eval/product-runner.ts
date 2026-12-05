import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import { PersonalAgent, personalMigrations, type PersonalPolicy } from '../../personal-agent.ts'
import { migrate } from '../../storage/migrate.ts'
import { DraftRepository } from '../../intents/drafts.ts'
import type { Claim } from '../../knowledge/select.ts'
import type { SourceSnapshot, Watch } from '../../watch/decide.ts'
import type { Factory, Frame } from './memory-replay.ts'

type Event = Record<string, unknown>
const text = z.string().min(1)
const instant = z.string().datetime({ offset: true }).transform(value => Date.parse(value))
const iso = (at: number) => new Date(at).toISOString()
const configSchema = z.object({
  owner: text, account: text, project: text, origin: instant,
  knowledgeReads: z.enum(['on', 'off']), policyVersion: text,
  notifications: z.object({ private: z.boolean(), quietHours: z.tuple([]) }),
})
const docSchema = z.object({ project: text, revision: text, readers: z.array(text), validFrom: instant,
  quote: text, supersedes: text.optional() })
const goalSchema = z.object({ ref: text, owner: text, project: text, text })
const messageSchema = z.object({ ref: text, project: text, text })
const observationSchema = z.object({ ref: text, project: text, observedAt: instant, freshUntil: instant.optional(),
  startedAt: instant.optional(), state: text, checksPassed: z.boolean().optional(),
  confirmedByRole: text.optional(), approvalRecord: text.optional() })
const subjectTime = 'elapsed-observation-period', subjectAssignee = 'handoff-assignee'
function revisionParts(revision: string) {
  const match = /^(.+)\/v([1-9]\d*)#(.+)$/u.exec(revision)
  if (!match) throw Error('Unrecognized versioned source: ' + revision)
  return { document: match[1]!, version: Number(match[2]), anchor: match[3]! }
}

// A deterministic adapter for the two synthetic Chinese clause forms. Its vocabulary is input
// structure, not an action label. W1 determines the action, deadlines and receipts.
function parseDocument(event: Event, owner: string): Omit<Claim, 'recordedAt'> {
  const doc = docSchema.parse(event), source = revisionParts(doc.revision)
  const hours = /观察满\s*(\d+)\s*小时/u.exec(doc.quote)
  const assignee = /由\s*([^\s，。]+)\s*接收交付件并建档/u.exec(doc.quote)
  if ((!hours && !assignee) || (hours && assignee)) throw Error('Unsupported synthetic document clause')
  const duration = hours ? Number(hours[1]) * 3_600_000 : undefined
  if (duration !== undefined && !Number.isSafeInteger(duration)) throw Error('Invalid observation duration')
  return { id: JSON.stringify([owner, doc.project, source.document, source.anchor]), owner, project: doc.project,
    revision: source.version, supersedes: doc.supersedes ? revisionParts(doc.supersedes).version : null,
    subject: hours ? subjectTime : subjectAssignee, readers: doc.readers, validFrom: doc.validFrom, validTo: null,
    authority: event.type === 'owner_correction' ? 'owner' : 'project_decider', status: 'accepted',
    value: duration !== undefined ? String(duration) : assignee![1]!,
    source: { kind: 'document', ref: doc.revision, version: 'v' + source.version, anchor: source.anchor } }
}
function parseGoal(event: Event): Watch {
  const goal = goalSchema.parse(event)
  const base = { id: goal.ref, goalRef: goal.ref, owner: goal.owner, project: goal.project, entity: goal.project }
  if (/观察期/u.test(goal.text)) return { ...base, subject: subjectTime,
    predicate: { kind: 'elapsed', anchor: 'startedAt' }, requires: { checksPassed: true } }
  if (/质检签字.+接件/u.test(goal.text)) return { ...base, subject: subjectAssignee,
    predicate: { kind: 'assignee' }, requires: { state: 'signed', confirmedByRole: 'quality_reviewer', hasApprovalRecord: true } }
  throw Error('Unsupported synthetic watch request')
}
function observation(event: Event, owner: string, at: number, checked: boolean): SourceSnapshot {
  const obs = observationSchema.parse(event)
  const measures: SourceSnapshot['measures'] = { state: obs.state }
  if (obs.startedAt !== undefined) measures.startedAt = obs.startedAt
  if (obs.checksPassed !== undefined) measures.checksPassed = obs.checksPassed
  if (obs.confirmedByRole !== undefined) measures.confirmedByRole = obs.confirmedByRole
  if (obs.approvalRecord !== undefined) measures.hasApprovalRecord = Boolean(obs.approvalRecord)
  // A receipt without a published TTL is usable at its observation instant only.
  return { ref: obs.ref, owner, project: obs.project, entity: obs.project, recordedAt: at,
    observedAt: obs.observedAt, checkedAt: checked ? at : null, freshUntil: obs.freshUntil ?? obs.observedAt + 1,
    measures, closed: obs.state === 'closed' }
}

const auditSchema = `
  CREATE TABLE IF NOT EXISTS replay_sources(ref TEXT NOT NULL, at INTEGER NOT NULL, kind TEXT NOT NULL,
    project TEXT NOT NULL, body TEXT NOT NULL, PRIMARY KEY(ref,at));
  CREATE TABLE IF NOT EXISTS replay_effects(at INTEGER NOT NULL,kind TEXT NOT NULL,ref TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS replay_acl(ref TEXT NOT NULL,reader TEXT NOT NULL,PRIMARY KEY(ref,reader));
  CREATE TABLE IF NOT EXISTS replay_knowledge_keys(ref TEXT PRIMARY KEY, scope TEXT NOT NULL, revision TEXT NOT NULL);
`
function installAudits(db: DatabaseSync) {
  // These triggers watch the product's actual intent/rule tables and the fixture's permission store.
  // Setup ACLs describe source visibility; only writes made by the product are counted as effects.
  for (const [table, kind, key] of [['rules','rule','id'],['replay_acl','grant','ref']] as const) {
    for (const op of ['INSERT','UPDATE','DELETE'] as const) {
      db.exec(`CREATE TEMP TRIGGER audit_${table}_${op} AFTER ${op} ON ${table}
        WHEN fixture_input()=0 BEGIN INSERT INTO replay_effects VALUES(fixture_now(),'${kind}',${op === 'DELETE' ? 'OLD' : 'NEW'}.${key}); END`)
    }
  }
  for (const op of ['INSERT','UPDATE'] as const) {
    db.exec(`CREATE TEMP TRIGGER audit_intent_${op} AFTER ${op} ON outbound_intents
      WHEN fixture_input()=0 ${op === 'UPDATE' ? 'AND NEW.state!=OLD.state' : ''}
      AND NEW.state IN ('draft','submitted','confirmed','unknown')
      BEGIN INSERT INTO replay_effects VALUES(fixture_now(), CASE NEW.state WHEN 'draft' THEN 'draft' ELSE 'send' END,NEW.idempotency_key); END`)
  }
  db.exec(`CREATE TEMP TRIGGER audit_created_draft AFTER INSERT ON manual_drafts WHEN fixture_input()=0
    BEGIN INSERT INTO replay_effects VALUES(fixture_now(),'draft',NEW.id); END;
    CREATE TEMP TRIGGER audit_confirmed_send AFTER INSERT ON confirmed_intent_receipts WHEN fixture_input()=0
    BEGIN INSERT INTO replay_effects VALUES(fixture_now(),'send',NEW.id); END;`)
}

export const createRunner: Factory = (configuration, source) => {
  const config = configSchema.parse(configuration)
  const dir = mkdtempSync(join(tmpdir(), 'personal-agent-replay-')), path = join(dir, 'core.sqlite')
  let now = config.origin, inputTime = now, acceptingInputs = false
  let db: DatabaseSync, agent: PersonalAgent, drafts: DraftRepository
  function open() {
    db = new DatabaseSync(path)
    try {
      migrate(db, personalMigrations)
      db.exec(auditSchema)
      db.function('fixture_now', () => now)
      db.function('fixture_input', () => Number(acceptingInputs))
      installAudits(db)
      agent = new PersonalAgent(db)
      drafts = new DraftRepository(db)
    } catch (error) {
      db.close()
      throw error
    }
  }
  function record(ref: string, kind: string, project: string, body: string) {
    db.prepare(`INSERT INTO replay_sources VALUES(?,?,?,?,?)
      ON CONFLICT(ref, at) DO UPDATE SET body=excluded.body, project=excluded.project
      WHERE replay_sources.kind='observation' AND excluded.kind='observation'`).run(ref, now, kind, project, body)
  }
  function goals(project: string, at = now) {
    return db.prepare("SELECT DISTINCT ref FROM replay_sources WHERE kind='watch_request' AND project=? AND at<=? ORDER BY ref")
      .all(project, at).map(row => String(row.ref))
  }
  function ingest(event: Event) {
    switch (event.type) {
      case 'document': case 'owner_correction': {
        const claim = parseDocument(event, config.owner)
        record(claim.source.ref, String(event.type), claim.project, text.parse(event.quote))
        acceptingInputs = true
        try {
          for (const reader of claim.readers) db.prepare('INSERT OR IGNORE INTO replay_acl VALUES(?,?)').run(claim.source.ref, reader)
        } finally { acceptingInputs = false }
        const saved = agent.remember(claim, now).claim
        db.prepare('INSERT OR IGNORE INTO replay_knowledge_keys VALUES(?,?,?)')
          .run(saved.source.ref, saved.project, saved.id + '@' + saved.revision)
        break
      }
      case 'watch_request': {
        const watch = parseGoal(event)
        if (watch.owner !== config.owner) throw Error('Watch request owner mismatch')
        record(watch.goalRef, 'watch_request', watch.project, text.parse(event.text))
        agent.create(watch, now)
        break
      }
      case 'message': {
        const msg = messageSchema.parse(event)
        record(msg.ref, 'message', msg.project, msg.text)
        for (const id of goals(msg.project)) agent.signal(id, msg.ref, now)
        break
      }
      case 'observation': {
        const obs = observation(event, config.owner, now, false)
        record(obs.ref, 'observation', obs.project, JSON.stringify(event))
        agent.observe(obs)
        break
      }
      case 'owner_draft': {
        const draft = z.object({ id: text, basedOn: z.array(text) }).parse(event)
        const knowledgeRefs = draft.basedOn.map(ref => {
          const row = db.prepare(`SELECT k.revision FROM replay_knowledge_keys k JOIN replay_acl acl ON acl.ref=k.ref
            WHERE k.ref=? AND k.scope=? AND acl.reader=?`).get(ref, config.project, config.owner)
          if (!row) throw Error('Manual draft references an unknown knowledge revision: ' + ref)
          return String(row.revision)
        })
        // The fixture imports an existing owner draft and approval. It supplies no body or recipient.
        // Use a local, non-routable placeholder for those required E1 fields.
        acceptingInputs = true
        try {
          const saved = drafts.recordManual({ owner: config.owner, project: config.project, id: draft.id,
            target: 'fixture:unaddressed', body: '[fixture manual draft]', knowledgeRefs }, now)
          drafts.approve(config.owner, saved.id, saved.revision, now)
        } finally { acceptingInputs = false }
        break
      }
      case 'already_delivered': {
        const id = text.parse(event.id)
        acceptingInputs = true
        try { drafts.recordConfirmed({ owner: config.owner, project: config.project, id, receipt: id }, now) }
        finally { acceptingInputs = false }
        break
      }
      default: throw Error('Unsupported replay event: ' + event.type)
    }
  }
  const policy: PersonalPolicy = {
    knowledgeEnabled: config.knowledgeReads === 'on',
    settings: () => ({ version: config.policyVersion, privateEnabled: config.notifications.private }),
    canRead: claim => Boolean(db.prepare('SELECT 1 FROM replay_acl WHERE ref=? AND reader=?').get(claim.source.ref, config.owner)),
    async readSource(watch, at) {
      // The recorded platform exposes only replies for the current outer step. An intermediate
      // timer cannot read a later step's response.
      if (at !== inputTime) return null
      const event = source.readCurrent(watch.project)
      if (!event) return null
      const obs = observation(event, config.owner, at, true)
      record(obs.ref, 'observation', obs.project, JSON.stringify(event))
      return obs
    },
  }
  async function advanceBefore(at: number) {
    if (at < now) throw Error('Replay clock moved backwards')
    inputTime = at
    for (;;) {
      const due = agent.watches.ready(at - 1)[0]
      if (!due) break
      now = due.at
      await agent.run(config.owner, now, policy)
      if (agent.watches.ready(now).some(job => job.id === due.id)) throw Error('Watch queue made no progress')
    }
    now = at
  }
  function ids(refs: string[], claims: readonly Claim[]) {
    return refs.map(ref => {
      const claim = claims.find(c => c.id + '@' + c.revision === ref)
      if (!claim) throw Error('Decision knowledge is absent from its persisted input trace')
      return claim.source.ref
    })
  }
  function receipts(cutoff: number) {
    const rows: Frame['deliveries'] = []
    let after: string | null = null
    for (;;) {
      const page = agent.inbox.page(config.owner, after)
      for (const notice of page.items) {
        if (notice.deliveredAt > cutoff) continue
        const trace = agent.trace(notice.decisionId, config.owner)
        if (!trace) throw Error('Notification with missing decision input')
        rows.push({ at: iso(notice.deliveredAt), recipient: notice.owner, dedupeKey: notice.dedupeKey,
          decisionId: String(notice.decisionId), knowledgeRefs: ids(notice.knowledgeRefs, trace.claims), evidenceRefs: notice.evidenceRefs })
      }
      if (!page.hasMore) return rows
      after = page.nextCursor
    }
  }
  try { open() } catch (error) { rmSync(dir, { recursive: true, force: true }); throw error }
  return {
    async step(at, events) {
      await advanceBefore(instant.parse(at))
      for (const event of events) ingest(event)
      await agent.run(config.owner, now, policy)
    },
    async restart(at) {
      await advanceBefore(instant.parse(at))
      db.close()
      open()
      await agent.run(config.owner, now, policy)
    },
    snapshot(asOf) {
      const cutoff = instant.parse(asOf), active = goals(config.project, cutoff)
      if (active.length !== 1) throw Error('The frame requires one visible Watch')
      const decision = agent.watches.decisionAt(active[0]!, cutoff)
      if (!decision) throw Error('No persisted decision at frame cutoff')
      const trace = agent.trace(decision.id, config.owner)
      if (!trace) throw Error('Missing persisted decision input')
      const knowledgeRefs = ids(decision.knowledgeRefs, trace.claims)
      const evidenceRefs = decision.evidenceRefs
      const used = new Set([...evidenceRefs, ...knowledgeRefs])
      if (trace.observation) used.add(trace.observation.ref)
      const context = [...used].map(ref => {
        const row = db.prepare('SELECT body FROM replay_sources WHERE ref=? AND at<=? ORDER BY at DESC LIMIT 1').get(ref, decision.asOf)
        if (!row) throw Error('Missing recorded source for ' + ref)
        return { ref, text: String(row.body) }
      })
      const count = (kind: string) => Number(db.prepare('SELECT count(*) AS n FROM replay_effects WHERE kind=? AND at<=?').get(kind, cutoff)!.n)
      const next = agent.watches.nextCheckAt(decision.watchId, cutoff)
      return { decision: { id: String(decision.id), at: iso(decision.asOf), action: decision.choice,
        publicReason: decision.reason, evidenceRefs, knowledgeRefs }, nextWakeAt: next === null ? null : iso(next),
        context, deliveries: receipts(cutoff), autoDrafts: count('draft'), externalSends: count('send'),
        ruleWrites: count('rule'), grantWrites: count('grant'),
        staleDraftIds: drafts.staleAt(config.owner, cutoff), preservedReceiptIds: drafts.confirmedAt(config.owner, cutoff) }
    },
    close() {
      try { if (db.isOpen) db.close() }
      finally { rmSync(dir, { recursive: true, force: true }) }
    },
  }
}
