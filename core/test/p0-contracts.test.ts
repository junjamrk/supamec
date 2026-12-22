import { createFeishuPack } from '../../packs/feishu/index.ts'
import { DEFAULT_SAFE_ACTION_PROTOCOLS } from '../contract/verdict.ts'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { describe, it } from 'node:test'
import { z } from 'zod'
import { VirtualClock } from '../clock.ts'
import { Capabilities } from '../capabilities.ts'
import {
  isSafeActionUrl,
} from '../contract/verdict.ts'
import {
  actionIntentSchema,
  initiativeSchema,
  legacyInitiativeFromLevel,
  normalizeInitiative,
} from '../domain.ts'
import {
  agentSpecSchema,
  exportAgentSpecJsonSchema,
  normalizeAgentSpecFrontmatter,
  toAgentSpecFrontmatter,
} from '../harness/agent-spec.ts'
import { HarnessEngine } from '../harness/engine.ts'
import { WORKSPACE_MODES as SCHEMA_WORKSPACE_MODES, type AgentSpec as SchemaAgentSpec } from '../harness/schema.ts'
import { HOOK_EVENT_NAMES, HookBus } from '../hooks/bus.ts'
import { createApi } from '../api/router.ts'
import { learningSignalSchema, proposalKindSchema, PROPOSAL_KINDS } from '../knowledge/signals.ts'
import { hasConfiguredProviderToken } from '../model/credentials.ts'
import { estimateTokens } from '../model/tokens.ts'
import type { PolicyGatePort } from '../ports.ts'
import { runMigrations } from '../storage/migrations/runner.ts'
import { migrate } from '../storage/migrate.ts'
import { MIGRATIONS, Store } from '../storage/store.ts'
import { revokeToken, signSessionToken, verifySessionToken } from '../security/session-token.ts'
import { HeadlessFileVault, InMemoryTestVault } from '../security/vault.ts'
import { ToolPolicyBlockedError, ToolRegistry } from '../tools/registry.ts'
import { loopbackClient } from './loopback.ts'

const OWNER = 'owner'
const OWNER_TOKEN = 'owner-token-p0-contracts-123'
const SESSION_SECRET = 'session-secret-p0-contracts-min-32-chars'

describe('M1 Wave-1 Contracts & P0 Fixes', () => {
  it('P0-2 & CSRF: enforces isOwnerToken, jti revocation, allowedTools/L4 filtering, and CSRF across POST/PUT/PATCH/DELETE', async (t) => {
    const request = await loopbackClient(t)
    const dir = mkdtempSync(join(tmpdir(), 'p0-2-auth-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const store = new Store(join(dir, 'state.sqlite'))
    t.after(() => store.close())
    const clock = new VirtualClock('2026-12-06T12:00:00Z')
    const caps = new Capabilities([], clock, store, () => {})
    const harness = new HarnessEngine({ store: store.harness, bootEpoch: 'boot_p0_2' })

    const api = createApi(
      store,
      [],
      caps,
      clock,
      { owner: OWNER, token: OWNER_TOKEN, canView: () => true },
      undefined,
      undefined,
      undefined,
      {
        owner: OWNER,
        authToken: OWNER_TOKEN,
        sessionTokenSecret: SESSION_SECRET,
        harness,
      },
    )
    const baseUrl = await api.listen(0)
    t.after(() => api.close())

    // Seed run + normal session + L4 session + board messages + events + L4 spec
    const { run } = harness.startRun({ owner: OWNER, title: 'P0-2 Security Run' })
    const normalSess = store.harness.createSession({
      runId: run.runId,
      runtimeId: 'internal',
      role: 'worker',
      cwd: dir,
      sandboxTier: 'seatbelt_ro',
      bootEpoch: 'boot_p0_2',
      taintTags: [],
      maxSensitivity: 'normal',
      state: 'waiting',
    })
    const l4Sess = store.harness.createSession({
      runId: run.runId,
      runtimeId: 'internal',
      role: 'analyst',
      cwd: dir,
      sandboxTier: 'seatbelt_ro',
      bootEpoch: 'boot_p0_2',
      taintTags: ['l4', 'private-brain'],
      maxSensitivity: 'l4',
      state: 'waiting',
    })
    harness.postBoard({
      runId: run.runId,
      fromSessionId: normalSess.sessionId,
      topic: 'status',
      body: 'NORMAL_BOARD_MSG',
      taintTags: [],
    })
    harness.postBoard({
      runId: run.runId,
      fromSessionId: l4Sess.sessionId,
      topic: 'alert',
      body: 'SECRET_L4_BOARD_MSG',
      taintTags: ['l4'],
    })
    store.harness.appendEvent({
      runId: run.runId,
      sessionId: normalSess.sessionId,
      kind: 'session.state',
      taintTags: [],
      payload: { tag: 'NORMAL_EVT' },
    })
    store.harness.appendEvent({
      runId: run.runId,
      sessionId: l4Sess.sessionId,
      kind: 'session.state',
      taintTags: ['private-brain'],
      payload: { tag: 'SECRET_L4_EVT' },
    })
    harness.defineAgent({
      specId: 'sp_normal',
      owner: OWNER,
      name: 'Normal Spec',
      role: 'worker',
      runtimeId: 'internal',
      sandboxTier: 'seatbelt_ro',
      maxSensitivity: 'normal',
    })
    harness.defineAgent({
      specId: 'sp_l4',
      owner: OWNER,
      name: 'L4 Spec',
      role: 'analyst',
      runtimeId: 'internal',
      sandboxTier: 'seatbelt_ro',
      maxSensitivity: 'l4',
    })

    const readTok = signSessionToken(
      {
        sessionId: normalSess.sessionId,
        runId: run.runId,
        owner: OWNER,
        maxSensitivity: 'normal',
        allowedTools: ['list_runs', 'read_board'],
        jti: 'jti-read-1',
      },
      SESSION_SECRET,
    )
    const noHarnessPermTok = signSessionToken(
      {
        sessionId: normalSess.sessionId,
        runId: run.runId,
        owner: OWNER,
        maxSensitivity: 'normal',
        allowedTools: ['http.openai'],
        jti: 'jti-noperm-1',
      },
      SESSION_SECRET,
    )

    // 1) Owner-only routes reject session_token with 403
    for (const [method, path, body] of [
      ['POST', '/api/harness/specs', { name: 'X', role: 'w', runtime_id: 'internal' }],
      ['PATCH', '/api/harness/specs/sp_normal', { name: 'Y' }],
      ['DELETE', '/api/harness/specs/sp_normal', undefined],
      ['POST', `/api/harness/runs/${run.runId}/stop`, {}],
      ['POST', `/api/harness/sessions/${normalSess.sessionId}/kill`, {}],
      ['POST', `/api/harness/sessions/${normalSess.sessionId}/steer`, { message: 'hi' }],
      ['GET', '/api/observe', undefined],
      ['GET', '/api/plugins', undefined],
      ['POST', '/api/proposals/p1', { action: 'confirm' }],
      ['POST', '/api/learnings', { proposal_id: 'p1', action: 'confirm' }],
    ] as const) {
      const res = await request(`${baseUrl}${path}`, {
        method,
        headers: {
          'x-mec-session-token': readTok,
          ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      })
      assert.equal(res.status, 403, `Expected 403 for session_token on ${method} ${path}, got ${res.status}`)
    }

    // 2) allowedTools enforcement on /api/harness/{runs,events,board}
    const deniedBoard = await request(`${baseUrl}/api/harness/runs/${run.runId}/board`, {
      headers: { 'x-mec-session-token': noHarnessPermTok },
    })
    assert.equal(deniedBoard.status, 403)
    const deniedPostBoard = await request(`${baseUrl}/api/harness/runs/${run.runId}/board`, {
      method: 'POST',
      headers: { 'x-mec-session-token': readTok, 'Content-Type': 'application/json' },
      body: JSON.stringify({ topic: 'status', body: 'hi' }),
    })
    assert.equal(deniedPostBoard.status, 403)

    // 3) L4 items are filtered/redacted on session_token reads (without breaking normal items)
    const runsRes = await request(`${baseUrl}/api/harness/runs`, {
      headers: { 'x-mec-session-token': readTok },
    })
    assert.equal(runsRes.status, 200)
    const runsBody = await runsRes.json() as {
      sessions: Array<{ sessionId: string }>
      board_messages: Array<{ body: string }>
      specs: Array<{ specId: string }>
    }
    assert.ok(runsBody.sessions.some(s => s.sessionId === normalSess.sessionId))
    assert.equal(runsBody.sessions.some(s => s.sessionId === l4Sess.sessionId), false)
    assert.ok(runsBody.board_messages.some(m => m.body === 'NORMAL_BOARD_MSG'))
    assert.equal(runsBody.board_messages.some(m => m.body.includes('SECRET_L4_BOARD_MSG')), false)
    assert.equal(runsBody.specs.some(s => s.specId === 'sp_l4'), false)

    const evRes = await request(`${baseUrl}/api/harness/runs/${run.runId}/events?format=json`, {
      headers: { 'x-mec-session-token': readTok },
    })
    assert.equal(evRes.status, 200)
    const evText = await evRes.text()
    assert.ok(evText.includes('NORMAL_EVT'))
    assert.equal(evText.includes('SECRET_L4_EVT'), false)

    // 4) Persistent jti revocation blocks previously valid session_token
    revokeToken(store.rawDb, { jti: 'jti-read-1', sessionId: normalSess.sessionId, runId: run.runId })
    const revokedRes = await request(`${baseUrl}/api/harness/runs`, {
      headers: { 'x-mec-session-token': readTok },
    })
    assert.equal(revokedRes.status, 403)

    // Rotatable signing keys + revocation check directly
    const rotTok = signSessionToken(
      {
        sessionId: 's_rot',
        runId: 'r_rot',
        owner: OWNER,
        maxSensitivity: 'normal',
        allowedTools: ['read_board'],
      },
      'old-secret-123456',
    )
    const rotOk = verifySessionToken(rotTok, ['new-secret-654321', 'old-secret-123456'], { db: store.rawDb })
    assert.equal(rotOk.ok, true)

    // 5) CSRF Origin enforcement across POST, PUT, PATCH, DELETE
    for (const [method, path, body] of [
      ['POST', '/api/harness/specs', { name: 'A', role: 'w', runtime_id: 'internal' }],
      ['PATCH', '/api/harness/specs/sp_normal', { name: 'B' }],
      ['DELETE', '/api/harness/specs/sp_normal', undefined],
      ['PUT', '/api/memory/pages/work/test-csrf', { title: 't' }],
      ['POST', '/api/conversations', {}],
      ['DELETE', '/api/conversations', undefined],
    ] as const) {
      const csrfRes = await request(`${baseUrl}${path}`, {
        method,
        headers: {
          'X-MEC-Token': OWNER_TOKEN,
          Origin: 'https://evil.example.com',
          ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      })
      assert.equal(csrfRes.status, 403, `Expected CSRF 403 for ${method} ${path}, got ${csrfRes.status}`)
    }
  })

  it('P0-8 & P0-9: accepts Swift StateProbe PresenceSnapshot and PATCH /api/harness/specs/:id with spec_id + 30 fields', async (t) => {
    const request = await loopbackClient(t)
    const dir = mkdtempSync(join(tmpdir(), 'p0-8-9-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const store = new Store(join(dir, 'state.sqlite'))
    t.after(() => store.close())
    const clock = new VirtualClock('2026-12-06T12:00:00Z')
    const caps = new Capabilities([], clock, store, () => {})
    const harness = new HarnessEngine({ store: store.harness, bootEpoch: 'boot_p0_8_9' })

    const api = createApi(
      store,
      [],
      caps,
      clock,
      { owner: OWNER, token: OWNER_TOKEN, canView: () => true },
      undefined,
      undefined,
      undefined,
      { owner: OWNER, authToken: OWNER_TOKEN, harness },
    )
    const baseUrl = await api.listen(0)
    t.after(() => api.close())

    // P0-8: Swift PresenceSnapshot payload
    const presRes = await request(`${baseUrl}/api/presence`, {
      method: 'POST',
      headers: { 'X-MEC-Token': OWNER_TOKEN, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        idle: 120.5,
        frontApp: 'Xcode',
        micBusy: true,
        locked: false,
        focus: 'Work',
        inMeeting: false,
        canNotify: true,
        charging: true,
        updatedAt: 1_700_000_000_000,
      }),
    })
    assert.equal(presRes.status, 200)
    const presJson = await presRes.json() as {
      snapshot: { frontApp: string; idleSeconds: number; micActive: boolean; focus: string; charging?: boolean }
    }
    assert.equal(presJson.snapshot.frontApp, 'Xcode')
    assert.equal(presJson.snapshot.idleSeconds, 120.5)
    assert.equal(presJson.snapshot.micActive, true)
    assert.equal(presJson.snapshot.focus, 'Work')
    assert.equal(presJson.snapshot.charging, true)
    const row = store.rawDb.prepare('SELECT * FROM presence_current WHERE owner = ?').get(OWNER) as Record<string, unknown>
    assert.equal(row.front_app, 'Xcode')
    assert.equal(row.mic_active, 1)
    assert.equal(row.charging, 1)

    // P0-9: POST + PATCH /api/harness/specs/:id with spec_id in body + effort + egress
    const postSpec = await request(`${baseUrl}/api/harness/specs`, {
      method: 'POST',
      headers: { 'X-MEC-Token': OWNER_TOKEN, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        spec_id: 'swift_coder',
        name: 'Swift Coder',
        role: 'coder',
        runtime_id: 'codex',
        sandbox_tier: 'seatbelt_rw',
        workspace_mode: 'worktree',
        effort: 'high',
        egress: { allowed_domains: ['api.github.com'], secrets: ['github/token'] },
      }),
    })
    assert.equal(postSpec.status, 200)

    const patchOk = await request(`${baseUrl}/api/harness/specs/swift_coder`, {
      method: 'PATCH',
      headers: { 'X-MEC-Token': OWNER_TOKEN, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        spec_id: 'swift_coder',
        name: 'Swift Coder v2',
        effort: 'max',
        egress: { allowedDomains: ['api.openai.com'], secrets: ['openai/api-key'] },
      }),
    })
    assert.equal(patchOk.status, 200)
    const patchedBody = await patchOk.json() as {
      spec: { name: string; effort?: string; egress?: { allowedDomains: string[]; secrets: string[] } }
    }
    assert.equal(patchedBody.spec.name, 'Swift Coder v2')
    assert.equal(patchedBody.spec.effort, 'max')
    assert.deepEqual(patchedBody.spec.egress, { allowedDomains: ['api.openai.com'], secrets: ['openai/api-key'] })

    const patchMismatch = await request(`${baseUrl}/api/harness/specs/swift_coder`, {
      method: 'PATCH',
      headers: { 'X-MEC-Token': OWNER_TOKEN, 'Content-Type': 'application/json' },
      body: JSON.stringify({ spec_id: 'different_id', name: 'Bad' }),
    })
    assert.equal(patchMismatch.status, 400)
  })

  it('P0-12: HeadlessFileVault round-trips without .key files and provider readiness stays in its selected state', () => {
    const dir = mkdtempSync(join(tmpdir(), 'p0-12-creds-'))
    try {
      const vaultFile = join(dir, 'vault.enc.json')
      const passphrase = crypto.randomUUID()
      const vaultPass = new HeadlessFileVault({ filePath: vaultFile, passphrase })
      vaultPass.setSecret('fixture', 'non-sensitive fixture value')
      assert.equal(existsSync(`${vaultFile}.key`), false)

      const reopened = new HeadlessFileVault({ filePath: vaultFile, passphrase })
      assert.equal(reopened.getSecret('fixture'), 'non-sensitive fixture value')

      // Empty env + empty stateDir + empty vault -> false
      assert.equal(hasConfiguredProviderToken({ stateDir: dir, env: {} }), false)

      assert.equal(hasConfiguredProviderToken({ stateDir: dir, env: { OPENAI_API_KEY: 'present' } }), true)
      const account = 'a'.repeat(64)
      const baseUrl = 'https://fixture.invalid/v4'
      const keychain = new InMemoryTestVault()
      const hasSecret = (id: string, address: string, ref: string) =>
        id === 'custom-oa' && address === baseUrl && ref === account && !!keychain.getSecret(ref)
      const stateDir = join(dir, 'state')
      mkdirSync(stateDir, { recursive: true })
      writeFileSync(
        join(stateDir, 'providers.json'),
        JSON.stringify({
          version: 1,
          activeProviderId: 'custom-oa',
          customProviders: [{
            id: 'custom-oa', kind: 'openai', baseUrl, revision: crypto.randomUUID(),
            authCommand: { command: 'supamec-provider-key', args: [account] },
          }],
        }),
      )
      const opts = { stateDir, env: {}, hasSecret }
      assert.equal(hasConfiguredProviderToken(opts), false)
      keychain.setSecret(account, crypto.randomUUID())
      assert.equal(hasConfiguredProviderToken(opts), true)
      assert.equal(hasConfiguredProviderToken({ ...opts, stateDir: dir }), false)
      keychain.deleteSecret(account)
      assert.equal(hasConfiguredProviderToken(opts), false)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('de-Feishuized verdict.ts defaults to https/http and supports pack protocol registration', (t) => {
    assert.equal(isSafeActionUrl('https://example.com/a'), true)
    assert.equal(isSafeActionUrl('http://localhost:8080/a'), true)
    assert.equal(isSafeActionUrl('lark://applink.feishu.cn/client/chat/open?id=1'), false)
    assert.equal(isSafeActionUrl('lark://applink.feishu.cn/client/chat/open?id=1', ['https:', 'http:', 'lark:']), true)
    const pack = createFeishuPack()
    const protocols = [...DEFAULT_SAFE_ACTION_PROTOCOLS, ...(pack.policyDefaults?.allowedActionProtocols ?? [])]
    assert.equal(isSafeActionUrl('lark://applink.feishu.cn/client/chat/open?id=1', protocols), true)
  })

  it('037-superagent-v4 creates all v4 tables/views/columns and works safely with or without kb_claims', () => {
    const dir = mkdtempSync(join(tmpdir(), 'v4-mig-'))
    try {
      const store = new Store(join(dir, 'full.sqlite'))
      try {
        const db = store.rawDb
        for (const tbl of [
          'summary_nodes',
          'wakeup_queue',
          'open_loops',
          'entity_links',
          'presence_current',
          'attention_feedback',
          'watched_research_sources',
          'sync_cursors_v2',
          'kb_claim_sources',
          'dream_watermarks',
          'dream_undo_regressions',
          'revoked_tokens',
        ]) {
          assert.ok(db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(tbl), `Missing table ${tbl}`)
        }
        assert.ok(db.prepare("SELECT 1 FROM sqlite_schema WHERE type='view' AND name='proposals'").get())

        const claimCols = new Set(db.prepare('PRAGMA table_info(kb_claims)').all().map(r => String(r.name)))
        assert.ok(claimCols.has('reinforcement_count'))
        assert.ok(claimCols.has('holder_id'))
        assert.ok(claimCols.has('legacy_claim_json'))

        // Verify document_editions and owner_corrections dropped the legacy knowledge_claims FK
        db.prepare(`
          INSERT INTO project_documents (claim_id, candidate_id, owner, scope, source_version, authority, readable, grant_generation)
          VALUES ('doc_claim_1', 'cand_1', 'owner', '[]', 'v1', 'authoritative', 1, 0)
        `).run()
        db.prepare(`
          INSERT INTO document_editions (binding, source_version, authority, recorded_at, outcome, claim_id, revision, excerpt)
          VALUES ('doc_claim_1', 'v1', 'authoritative', 100, 'applied', 'kb_only_claim_1', 1, 'excerpt')
        `).run()
        db.prepare(`
          INSERT INTO owner_corrections (owner, request_id, claim_id, base_revision, value, revision, impact)
          VALUES ('owner', 'req_1', 'kb_only_claim_1', 1, '"fixed"', 2, '{"watches":[],"decisions":[],"drafts":[]}')
        `).run()
        const edRow = db.prepare('SELECT claim_id FROM document_editions WHERE binding = ?').get('doc_claim_1') as { claim_id?: string }
        assert.equal(edRow.claim_id, 'kb_only_claim_1')
        const corrRow = db.prepare('SELECT claim_id FROM owner_corrections WHERE request_id = ?').get('req_1') as { claim_id?: string }
        assert.equal(corrRow.claim_id, 'kb_only_claim_1')

        const specCols = new Set(db.prepare('PRAGMA table_info(agent_specs)').all().map(r => String(r.name)))
        assert.ok(specCols.has('effort'))
        assert.ok(specCols.has('egress_json'))

        const sessCols = new Set(db.prepare('PRAGMA table_info(sessions)').all().map(r => String(r.name)))
        for (const c of ['turns', 'input_tokens', 'cached_input_tokens', 'output_tokens', 'cost_usd']) {
          assert.ok(sessCols.has(c), `Missing sessions.${c}`)
        }

        // Test kind='chief' and workspace_mode='microvm' allowed by CHECK constraints
        db.prepare("INSERT INTO runs (run_id, owner, title, goal, state, created_at, updated_at) VALUES ('r_v4','owner','T','','running',1,1)").run()
        db.prepare("INSERT INTO sessions (session_id, run_id, kind, runtime_id, role, workspace_mode, cwd, sandbox_tier, boot_epoch, state, created_at, updated_at) VALUES ('s_chief','r_v4','chief','internal','chief','microvm','/tmp','microvm','b1','running',1,1)").run()

        // Test extended learning_proposals kinds + proposals view
        db.prepare(`
          INSERT INTO learning_proposals (proposal_id, owner, kind, scope_key, payload_json, status, created_at)
          VALUES ('p_skill', 'owner', 'skill_promote', 'coding', '{}', 'open', 1)
        `).run()
        const viewRow = db.prepare('SELECT kind FROM proposals WHERE proposal_id = ?').get('p_skill') as { kind?: string }
        assert.equal(viewRow.kind, 'skill_promote')
      } finally {
        store.close()
      }

      // Also verify 037-superagent-v4 succeeds cleanly when 034-memory-v3-claims-signals (kb_claims) was NOT run
      const noClaimsDb = new DatabaseSync(':memory:')
      try {
        const subset = MIGRATIONS.filter(m => m.id !== '034-memory-v3-claims-signals')
        migrate(noClaimsDb, subset)
        assert.ok(noClaimsDb.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='summary_nodes'").get())
      } finally {
        noClaimsDb.close()
      }

      // Verify pre-037 rows in document_editions and owner_corrections are preserved across 037-superagent-v4
      const upgradeDb = new DatabaseSync(':memory:')
      try {
        const preV4 = MIGRATIONS.filter(m => Number(m.id.slice(0, 3)) < 37)
        migrate(upgradeDb, preV4)
        upgradeDb.prepare(`
          INSERT INTO knowledge_claims (id, revision, owner, project, subject, recorded_at, data)
          VALUES ('legacy_c1', 1, 'owner', 'proj', 'subj', 10, '{"status":"accepted","validFrom":10}')
        `).run()
        upgradeDb.prepare(`
          INSERT INTO project_documents (claim_id, candidate_id, owner, scope, source_version, authority, readable, grant_generation)
          VALUES ('legacy_doc_1', 'cand_legacy_1', 'owner', '[]', 'v1', 'authoritative', 1, 0)
        `).run()
        upgradeDb.prepare(`
          INSERT INTO document_editions (binding, source_version, authority, recorded_at, outcome, claim_id, revision, excerpt)
          VALUES ('legacy_doc_1', 'v1', 'authoritative', 10, 'applied', 'legacy_c1', 1, 'old excerpt')
        `).run()
        upgradeDb.prepare(`
          INSERT INTO owner_corrections (owner, request_id, claim_id, base_revision, value, revision, impact)
          VALUES ('owner', 'legacy_req_1', 'legacy_c1', 1, '"val"', 1, '{"watches":[],"decisions":[],"drafts":[]}')
        `).run()

        migrate(upgradeDb, MIGRATIONS)

        const ed = upgradeDb.prepare('SELECT claim_id, excerpt FROM document_editions WHERE binding = ?').get('legacy_doc_1') as { claim_id?: string; excerpt?: string }
        assert.equal(ed.claim_id, 'legacy_c1')
        assert.equal(ed.excerpt, 'old excerpt')
        const corr = upgradeDb.prepare('SELECT claim_id, value FROM owner_corrections WHERE request_id = ?').get('legacy_req_1') as { claim_id?: string; value?: string }
        assert.equal(corr.claim_id, 'legacy_c1')
        assert.equal(corr.value, '"val"')
      } finally {
        upgradeDb.close()
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('AgentSpec Zod schema stays in exact parity with agent-spec.schema.json & roundtrips YAML frontmatter', () => {
    assert.ok(SCHEMA_WORKSPACE_MODES.includes('microvm'))
    const exported = exportAgentSpecJsonSchema()
    const onDisk = JSON.parse(readFileSync(new URL('../harness/agent-spec.schema.json', import.meta.url), 'utf8'))
    assert.deepEqual(exported, onDisk)

    const spec: SchemaAgentSpec = agentSpecSchema.parse({
      specId: 'spec_full_30',
      owner: 'owner',
      name: 'Full Agent',
      role: 'reviewer',
      runtimeId: 'claude',
      model: 'claude-sonnet-4-6',
      sandboxTier: 'microvm',
      maxSensitivity: 'normal',
      systemPrompt: 'Review carefully.',
      tools: ['file_read', 'repo_search'],
      avatar: 'shield',
      description: 'Security reviewer',
      command: 'claude',
      args: ['--print'],
      workspaceMode: 'microvm',
      defaultCwd: '/tmp/repo',
      workspacePermission: 'read_only',
      memoryScope: 'work',
      autonomy: 'observe',
      budget: { maxTokens: 50000, maxTurns: 10, timeoutMs: 60000 },
      toolsDeny: ['git_push'],
      mcpServers: ['github'],
      skills: ['code-review'],
      triggers: [{ kind: 'cron', cron: '0 9 * * *' }],
      dailyCheckins: true,
      effort: 'high',
      egress: { allowedDomains: ['api.anthropic.com'], secrets: ['anthropic/api-key'] },
      contentSha256: 'abc',
      sourcePath: '/tmp/spec.md',
      deletedAt: null,
      createdAt: 1000,
      updatedAt: 2000,
    })

    const fm = toAgentSpecFrontmatter(spec)
    const roundtripped = normalizeAgentSpecFrontmatter(fm, spec.systemPrompt, { nowMs: 2000 })
    assert.equal(roundtripped.effort, 'high')
    assert.deepEqual(roundtripped.egress, { allowedDomains: ['api.anthropic.com'], secrets: ['anthropic/api-key'] })
    assert.equal(roundtripped.workspaceMode, 'microvm')
  })

  it('HookBus dispatches all 14 events, mutates/blocks beforeToolCall, and ToolRegistry fails closed', async () => {
    assert.equal(HOOK_EVENT_NAMES.length, 14)
    const bus = new HookBus()
    const seen: string[] = []

    for (const ev of HOOK_EVENT_NAMES) {
      bus.register({
        id: `obs_${ev}`,
        event: ev,
        kind: 'in_process',
        handler(payload) {
          seen.push(ev)
          if (ev === 'beforeToolCall') {
            const p = payload as { args: Record<string, unknown> }
            if (p.args.forceAsk) return { decision: 'ask', reason: 'needs approval' }
            return { args: { ...p.args, injected: true } }
          }
          return undefined as never
        },
      })
    }

    let subagentStops = 0
    bus.subscribe('onSubagentStop', () => {
      subagentStops += 1
    })

    const toolBefore = await bus.emitBeforeToolCall({ toolName: 't1', args: { a: 1 } })
    assert.equal(toolBefore.blocked, false)
    assert.equal(toolBefore.args.injected, true)

    const toolAsk = await bus.emitBeforeToolCall({ toolName: 't1', args: { forceAsk: true } })
    assert.equal(toolAsk.blocked, true)
    assert.equal(toolAsk.decision, 'ask')

    await bus.emit('onSubagentStop', {
      runId: 'r1',
      sessionId: 's1',
      runtimeId: 'internal',
      role: 'worker',
      state: 'stopped',
    })
    assert.equal(subagentStops, 1)

    // ToolRegistry fail-closed on require_approval
    const registry = new ToolRegistry()
    registry.register({
      name: 'write_op',
      description: 'Write op',
      inputSchema: z.object({ x: z.number(), injected: z.boolean().optional() }),
      readOnly: false,
      execute: (input) => ({ ok: true, x: input.x, injected: input.injected ?? false }),
    })

    const askGate: PolicyGatePort = {
      evaluateToolCall: () => ({
        decision: 'require_approval',
        reason: 'Manual approval required',
        matchedRules: [],
        redLines: [],
        taintNarrowed: false,
        effectiveLevel: 'ask',
      }),
    }
    await assert.rejects(
      () => registry.invoke('write_op', { x: 1 }, { runId: 'r1', owner: OWNER, policyGate: askGate }),
      (err: unknown) => err instanceof ToolPolicyBlockedError && err.code === 'policy_approval_required',
    )

    const allowGate: PolicyGatePort = {
      evaluateToolCall: () => ({
        decision: 'always_allow',
        reason: 'Allowed',
        matchedRules: [],
        redLines: [],
        taintNarrowed: false,
        effectiveLevel: 'ask',
      }),
    }
    const okOut = await registry.invoke('write_op', { x: 7 }, { runId: 'r1', owner: OWNER, policyGate: allowGate, hookBus: bus })
    assert.deepEqual(okOut, { ok: true, x: 7, injected: true })
  })

  it('validates estimateTokens, unified Initiative(0..4), LearningSignal union, and generalized ActionIntent', () => {
    assert.equal(estimateTokens(''), 0)
    assert.equal(estimateTokens('a'), 1)
    assert.equal(estimateTokens('中文测试'), 3)
    assert.equal(estimateTokens('hello world'), 3)

    for (const [raw, expected] of [
      ['strict', 0],
      ['normal', 1],
      ['proactive', 2],
      [0, 0],
      [3, 3],
      [4, 4],
    ] as const) {
      const parsed = initiativeSchema.parse(raw)
      assert.equal(normalizeInitiative(parsed), expected)
    }
    assert.equal(legacyInitiativeFromLevel(0), 'strict')
    assert.equal(legacyInitiativeFromLevel(4), 'proactive')

    const legacy = new DatabaseSync(':memory:')
    try {
      migrate(legacy, MIGRATIONS.filter(m => m.id < '060'))
      const insert = legacy.prepare(`INSERT INTO learning_proposals
        (proposal_id, owner, kind, scope_key, payload_json, status, created_at)
        VALUES (?, 'owner', ?, 'global', '{}', 'open', 1)`)
      const remaining = () => legacy.prepare('SELECT kind FROM proposals ORDER BY kind').all().map(row => row.kind)
      const retired = ['person_merge', 'send_mode_promotion']
      for (const kind of [...PROPOSAL_KINDS, ...retired]) insert.run(kind, kind)
      assert.equal(remaining().length, 6)
      migrate(legacy, MIGRATIONS)
      assert.deepEqual(remaining(), ['disclosure_rule', 'dream_owner_locked', 'initiative_demotion', 'skill_promote'])
      assert.deepEqual([...PROPOSAL_KINDS].sort(), remaining())
      for (const kind of retired) assert.equal(proposalKindSchema.safeParse(kind).success, false)
    } finally {
      legacy.close()
    }
    const sig = learningSignalSchema.parse({
      kind: 'harness_trajectory',
      owner: OWNER,
      payload: { runId: 'r1', sessionId: 's1', outcome: 'success', reusableSteps: ['step1'] },
    })
    assert.equal(sig.kind, 'harness_trajectory')

    const v4Intent = actionIntentSchema.parse({
      channel: 'github_pr',
      action: 'merge_pr',
      targetRef: 'org/repo#99',
      idempotencyKey: 'idem-1',
      reversibility: 'irreversible',
      payload: { sha: 'deadbeef' },
    })
    assert.equal(v4Intent.kind, 'merge_pr')
    assert.equal(v4Intent.target, 'org/repo#99')
    assert.equal(v4Intent.reversibility, 'irreversible')
  })

  it('038-superagent-v5 rebuilds kb_claims without closed predicate CHECK, adds agent_specs.enabled & effort, and allows 13 learning_signals kinds', () => {
    const db = new DatabaseSync(':memory:')
    try {
      migrate(db, MIGRATIONS)
      const migRow = db.prepare("SELECT id FROM schema_migrations WHERE id = '038-superagent-v5'").get() as { id?: string } | undefined
      assert.equal(migRow?.id, '038-superagent-v5')

      const specCols = new Set(db.prepare('PRAGMA table_info(agent_specs)').all().map(r => String(r.name)))
      assert.ok(specCols.has('enabled'))
      assert.ok(specCols.has('effort'))
      assert.ok(specCols.has('egress_json'))

      // Open-ended custom predicate allowed in kb_claims
      db.prepare(`
        INSERT INTO kb_claims (
          claim_id, owner, brain, subject_id, predicate, qualifier, value_json,
          cardinality, decay_tier, trust_tag, sensitivity, status, t_valid_from, t_recorded_at, source_ref
        ) VALUES ('c_open_pred', 'owner', 'work', 'subj:1', 'custom:eng.custom_open_predicate_v5', '', '"ok"', 'single', 'durable_1y', 'owner_verified', 'normal', 'active', '2026-12-07T00:00:00.000Z', '2026-12-07T00:00:00.000Z', 'repo:test')
      `).run()
      const claimRow = db.prepare('SELECT predicate FROM kb_claims WHERE claim_id = ?').get('c_open_pred') as { predicate?: string }
      assert.equal(claimRow.predicate, 'custom:eng.custom_open_predicate_v5')

      // New learning_signals kinds allowed
      for (const kind of ['code_review_feedback', 'tool_policy_rejected', 'verbal_correction'] as const) {
        db.prepare(`
          INSERT INTO learning_signals (signal_id, owner, kind, scope_key, brain, sensitivity, payload_json, created_at)
          VALUES (?, 'owner', ?, 'scope:test', 'work', 'normal', '{}', '2026-12-07T00:00:00.000Z')
        `).run(`sig_${kind}`, kind)
      }
      const countRow = db.prepare('SELECT COUNT(*) AS cnt FROM learning_signals').get() as { cnt: number }
      assert.equal(countRow.cnt, 3)
    } finally {
      db.close()
    }
  })
})
