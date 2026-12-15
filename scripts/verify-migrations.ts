import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { changeSchema, plainText } from '../core/domain.ts'
import { migrate } from '../core/storage/migrate.ts'
import { PERCEPTION_CORE_STANDALONE_CLAIMS_LOOPS_SQL } from '../core/storage/migrations/perception-schema.ts'
import { MIGRATIONS } from '../core/storage/migrations/index.ts'
import { copyMirrorSnapshot } from '../core/tools/recorder/mirror.ts'

function tableCounts(db: DatabaseSync): Map<string, number> {
  const tables = db.prepare(`
    SELECT name FROM pragma_table_list
    WHERE schema = 'main' AND type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name
  `).all()
  return new Map(tables.map(row => {
    const name = String(row.name)
    const result = db.prepare('SELECT count(*) AS n FROM "' + name.replaceAll('"', '""') + '"').get()
    return [name, Number(result?.n)]
  }))
}

function seedFixture(db: DatabaseSync) {
  migrate(db, MIGRATIONS.filter(migration => Number(migration.id.slice(0, 3)) < 50))
  db.exec(PERCEPTION_CORE_STANDALONE_CLAIMS_LOOPS_SQL)
  db.exec(`
    INSERT INTO situation_loops(loop_id,owner,stream_id,audience_scope,dedupe_key,state,direction,title,source_ref,opened_at,updated_at)
      VALUES('old-loop','alice','room','dm:room','ack','pending_me','i_owe','Review','event-1',10,20);
    INSERT INTO situation_claims(claim_id,owner,brain,subject_id,predicate,value_text,cardinality,trust_tag,
      sensitivity,audience_scope,status,t_valid_from,t_recorded_at,source_ref)
      VALUES('old-claim','alice','work','ticket','decision','value','single','owner_verified','l4','dm:room','active',10,20,'event-1');
    INSERT INTO proactive_proposals(proposal_id,owner,kind,level,title,rationale,evidence_refs_json,im_score,net_utility,
      workflow_state,status,created_at,updated_at) VALUES('old-proposal','alice','pending','L3','Review','requested',
      '["event-1"]',0.8,0.7,'DEEP_FLOW','active',10,20);
    INSERT INTO attention_posteriors VALUES('alice','request',3.0,4.0,2,13000,20);
    INSERT INTO attention_deferred_proposals VALUES('alice','old-proposal');
  `)
  const statement = db.prepare('INSERT INTO knowledge_claims VALUES(?,?,?,?,?,?,?)')
  for (const revision of [1, 2]) {
    const claim = { id: 'policy', revision, supersedes: revision === 1 ? null : 1, owner: 'alice',
      project: 'project', subject: 'sla', readers: revision === 1 ? ['alice','bob'] : ['alice'],
      recordedAt: 30 + revision, validFrom: 20 + revision, validTo: null, status: 'accepted',
      authority: 'owner', value: revision === 1 ? '24h' : '48h',
      source: { ref: 'doc', version: String(revision), anchor: 'para' } }
    statement.run(claim.id, revision, claim.owner, claim.project, claim.subject, claim.recordedAt, JSON.stringify(claim))
    db.prepare('INSERT INTO claim_sources VALUES(?,?,?,?,?)').run(claim.id,revision,'doc',String(revision),'para')
  }
  const changes = readFileSync(new URL('../core/test/fixtures/replay/changes.jsonl', import.meta.url), 'utf8')
  const insert = db.prepare('INSERT INTO events VALUES (?, ?, ?, ?, ?, ?, ?)')
  for (const line of changes.trim().split('\n')) {
    const row = changeSchema.parse(JSON.parse(line))
    insert.run(row.id, row.stream, row.kind, line, row.content ? plainText(row.content) : '', row.occurredAt, row.occurredAt)
  }
}

const retired = ['proactive_proposals', 'attention_posteriors', 'attention_deferred_proposals',
  'situation_claims', 'situation_loops', 'knowledge_claims', 'claim_sources'] as const

function snapshotLineage(db: DatabaseSync, counts: Map<string, number>) {
  return new Map(retired.map(table => [table, counts.has(table)
    ? db.prepare('SELECT ' + (table === 'attention_deferred_proposals' ? 'rowid,' : '') + '* FROM ' + table).all() : []]))
}

function verifyLineage(db: DatabaseSync, before: ReturnType<typeof snapshotLineage>) {
  for (const [name, rows] of before) {
    assert.equal(db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(name), undefined, name)
    for (const row of rows) {
      if (name === 'proactive_proposals' || name === 'attention_posteriors') {
        const target = name === 'proactive_proposals' ? 'attention_proposals' : 'attention_pattern_state'
        const predicates = Object.keys(row).map(key => '"' + key.replaceAll('"','""') + '" IS ?').join(' AND ')
        assert.ok(db.prepare('SELECT 1 FROM ' + target + ' WHERE ' + predicates).get(...Object.values(row)), name)
      } else if (name === 'attention_deferred_proposals') {
        assert.ok(db.prepare('SELECT 1 FROM attention_proposals WHERE owner=? AND proposal_id=? AND deferred_order=?')
          .get(row.owner!, row.proposal_id!, row.rowid!), name)
      } else if (name === 'situation_loops' || name === 'situation_claims') {
        const found = name === 'situation_loops'
          ? db.prepare("SELECT j.value AS data FROM open_loops l, json_each(l.metadata_json,'$.legacySituationLoops') j WHERE l.owner=? AND json_extract(j.value,'$.loop_id')=?").get(row.owner!,row.loop_id!)
          : db.prepare("SELECT j.value AS data FROM kb_claims k, json_each(k.legacy_claim_json,'$.situationRevisions') j WHERE owner=? AND json_extract(j.value,'$.claim_id')=?").get(row.owner!,row.claim_id!)
        assert.deepEqual(JSON.parse(String(found?.data)), { ...row }, name)
      } else if (name === 'knowledge_claims') {
        const found = db.prepare(`SELECT legacy_claim_json FROM kb_claims WHERE owner=? AND ((
          json_extract(legacy_claim_json,'$.id')=? AND json_extract(legacy_claim_json,'$.revision')=?) OR (
          json_extract(legacy_claim_json,'$.sealedProjectRevision.id')=? AND json_extract(legacy_claim_json,'$.sealedProjectRevision.revision')=?))`)
          .get(row.owner!,row.id!,row.revision!,row.id!,row.revision!)
        const value = JSON.parse(String(found?.legacy_claim_json))
        if (value.sealedProjectRevision) assert.equal(value.sealedProjectRevision.data, row.data)
        else assert.deepEqual(value, JSON.parse(String(row.data)), name)
      } else {
        assert.ok(db.prepare(`SELECT 1 FROM kb_claim_sources s JOIN kb_claims k USING(claim_id) WHERE s.source_ref=?
          AND coalesce(json_extract(legacy_claim_json,'$.id'),json_extract(legacy_claim_json,'$.sealedProjectRevision.id'))=?
          AND coalesce(json_extract(legacy_claim_json,'$.revision'),json_extract(legacy_claim_json,'$.sealedProjectRevision.revision'))=?`)
          .get(row.ref + '@' + row.source_version + '#' + row.anchor,row.claim_id!,row.revision!), name)
      }
    }
  }
}

function verify(sourcePath?: string) {
  const dir = mkdtempSync(join(tmpdir(), 'supamec-verify-migrations-'))
  try {
    const path = join(dir, 'super-agent.sqlite')
    if (sourcePath && !copyMirrorSnapshot(sourcePath, path)) {
      throw new Error('Source database changed while copying. Retry with a stable snapshot.')
    }
    const copy = new DatabaseSync(path)
    try {
      if (!sourcePath) seedFixture(copy)
      const before = tableCounts(copy)
      const lineage = snapshotLineage(copy, before)
      const hasLedger = before.has('schema_migrations')
      const version = hasLedger
        ? String(copy.prepare('SELECT id FROM schema_migrations ORDER BY rowid DESC LIMIT 1').get()?.id)
        : String(copy.prepare('PRAGMA user_version').get()?.user_version)
      migrate(copy, MIGRATIONS)
      const after = tableCounts(copy)
      const applied = (after.get('schema_migrations') ?? 0) - (before.get('schema_migrations') ?? 0)
      assert.equal(copy.prepare('PRAGMA quick_check').get()?.quick_check, 'ok')
      assert.deepEqual(copy.prepare('PRAGMA foreign_key_check').all(), [])
      if (applied > 0) {
        const snapshot = new DatabaseSync(path + '.bak-' + encodeURIComponent(version), { readOnly: true })
        try { assert.deepEqual(tableCounts(snapshot), before) } finally { snapshot.close() }
      }
      for (const [table, n] of before) {
        if (table === 'schema_migrations' || retired.some(name => name === table)) continue
        if (['kb_claims','kb_claim_sources','open_loops','attention_proposals','attention_pattern_state'].includes(table)) {
          assert.ok((after.get(table) ?? 0) >= n, table + ' lost records')
        } else assert.equal(after.get(table) ?? 0, n, table + ' row count changed')
      }
      verifyLineage(copy, lineage)
      migrate(copy, MIGRATIONS)
      verifyLineage(copy, lineage)
      assert.deepEqual(tableCounts(copy), after)
      console.log(JSON.stringify({ dataset: sourcePath ? 'read-only copy' : 'replay fixture', from: version,
        applied, retiredRowsVerified: [...lineage.values()].reduce((sum,rows) => sum + rows.length, 0), tablesChecked: before.size, events: after.get('events'), repeat: 'unchanged' }))
    } finally { copy.close() }
  } finally { rmSync(dir, { recursive: true, force: true }) }
}

verify()
if (process.argv[2]) verify(process.argv[2])
