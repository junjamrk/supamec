import assert from 'node:assert/strict'
import { generateKeyPairSync, sign } from 'node:crypto'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { buildCanonicalScenarioSigningPayload, computeScenarioDirectoryDigest } from '../../packs/scenario-loader-security.ts'
import { VirtualClock } from '../clock.ts'
import { ChiefAgent } from '../chief/agent.ts'
import { EvolutionService } from '../knowledge/evolution/service.ts'
import { createSuperAgentDaemon } from '../main.ts'
import { createEngine } from '../main.ts'
import { HarnessEngine } from '../harness/engine.ts'
import { getSessionFinishedOutput } from '../harness/finish-contract.ts'
import { projectSourceChange } from '../perception/source-events.ts'
import type { Change } from '../domain.ts'
import { Store } from '../storage/store.ts'
import { loopbackClient } from './loopback.ts'

test('signed external Pack polls a new ticket, projects an artifact and dispatches the authorized routine once across restart', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'source-pack-'))
  t.after(() => rmSync(dir, { recursive:true, force:true }))
  await loopbackClient(t)
  const pluginsDir = join(dir,'plugins'), pkg = join(pluginsDir,'ticket-journal')
  mkdirSync(pkg,{recursive:true})
  const code = readFileSync(new URL('../../packs/templates/artifact-source/index.mjs', import.meta.url))
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  const spec = { id:'ticket-journal',version:'1.0.0' }
  writeFileSync(join(pkg,'index.mjs'),code)
  const manifest = {
    ...spec, protocol: 'supamec.scenario.v1', name: 'Journal', author: 'Fixture', description: 'Local ticket source',
    trust: 'trusted-worker', publicKeyId: 'developer',
    sources: { reads: [], brings: [spec.id] }, sessions: [], assistants: [], tools: { mcp: [] },
    actions: [], automations: [], skills: [],
    worker: { kind: 'connector', permissions: ['fs'], entrypoint: 'index.mjs', engineVersion: '^4.0.0', hooks: [] },
  }
  const pluginGrants = { [spec.id]: { permissions: ['fs'] as const } }
  writeFileSync(join(pkg,'scenario.json'),JSON.stringify(manifest))
  const hash = computeScenarioDirectoryDigest(pkg)
  const signature = sign(null, buildCanonicalScenarioSigningPayload(spec,hash),privateKey)
  writeFileSync(join(pkg,'scenario.json'),JSON.stringify({...manifest,
    integrity:'sha256-'+hash,signature:'ed25519:'+signature.toString('base64')}))
  const dbPath = join(dir,'state.sqlite'), journalPath = join(dir,'tickets.jsonl')
  writeFileSync(journalPath,'')
  const clock = new VirtualClock('2030-01-01T00:01:00Z')
  const engine = createEngine({dbPath, clock, packs:[], packIds:[spec.id], packConfigs:{[spec.id]:{journalPath}},
    trustedPublicKeys:{developer: publicKey.export({type:'spki',format:'pem'}).toString()},
    pluginGrants,connectors:{},capabilities:[],pluginsDir,apiPort:0})
  await engine.start()
  t.after(() => engine.stop())
  assert.equal(engine.packRegistry()?.get(spec.id)?.manifest?.trust, 'trusted-worker')
  // The loader created by the engine enforces the directory checksum even for a signed pack.
  const manifestPath = join(pkg, 'scenario.json')
  const sealedManifest = readFileSync(manifestPath, 'utf8')
  writeFileSync(manifestPath, JSON.stringify({...manifest, signature: 'ed25519:' + signature.toString('base64')}))
  try {
    await assert.rejects(engine.packRegistry()!.loadDynamicPack(pkg), /missing required SHA-256 integrity/i)
  } finally {
    writeFileSync(manifestPath, sealedManifest)
  }
  engine.routineScheduler()!.createRoutine({owner:'owner',routineId:'review-ticket',kind:'event',title:'Review local ticket',
    state:'active',match:{eventKind:'artifact',source:'ticket-journal',action:'harness'}})
  writeFileSync(journalPath,JSON.stringify({revision:'r1',key:'T17',state:'open',title:'Review queue delay',at:'2030-01-01T00:01:04Z'})+'\n')
  await clock.advanceBy(14_000)
  await engine.sensorBus()!.drain()
  const db = new DatabaseSync(dbPath,{readOnly:true})
  t.after(() => db.close())
  const artifact = db.prepare('SELECT artifact_kind, state FROM artifacts_index WHERE artifact_key=? AND owner=?')
  assert.deepEqual({...artifact.get('ticket:T17','owner')},{artifact_kind:'ticket',state:'open'})
  const routine = engine.routineScheduler()!.getRoutine('review-ticket')
  assert.equal(routine?.lastOccurrenceKey,'ref:journal/local/message/r1')
  assert.ok(db.prepare('SELECT run_id FROM runs WHERE origin_ref=? AND origin_stream=?')
    .get('ref:journal/local/message/r1','ref:journal/local/conversation/tickets'))
  const runs = db.prepare("SELECT count(*) n FROM runs WHERE title='Routine: Review local ticket'")
  assert.equal(runs.get()!.n,1)
  await engine.stop()
  await engine.start()
  await clock.advanceBy(14_000)
  await engine.sensorBus()!.drain()
  assert.equal(runs.get()!.n,1)
  assert.equal(db.prepare('SELECT COUNT(*) n FROM pending_inbound_projections').get()!.n,0)
  await engine.packRegistry()!.disableDynamicPack(spec.id)
  writeFileSync(journalPath,JSON.stringify({revision:'r2',key:'T18',state:'open',title:'Revoked event',at:'2030-01-01T00:01:30Z'})+'\n')
  await clock.advanceBy(16_000)
  await engine.sensorBus()!.drain()
  assert.equal(artifact.get('ticket:T18','owner'),undefined)
  assert.equal(runs.get()!.n,1)
  await engine.stop()
  const daemon = createSuperAgentDaemon({clock, hasModelCredentials:() => false, profile:'minimal',
    config:{owner:'owner',stateDir:dir,dbPath,apiPort:0,observeOnly:true,packs:{enabled:[spec.id],
      pluginGrants: { [spec.id]: { permissions: ['fs'] } },
      trustedPublicKeys:{developer:publicKey.export({type:'spki',format:'pem'}).toString()},config:{[spec.id]:{journalPath}}}}})
  t.after(() => daemon.stop())
  await daemon.start()
  assert.equal(daemon.packRegistry()?.get(spec.id),undefined)
  const enabled = await daemon.packRegistry()!.enableDynamicPack(spec.id)
  assert.equal(enabled?.loaded,true)
  await daemon.stop()
  await daemon.start()
  await clock.advanceBy(16_000)
  assert.equal(artifact.get('ticket:T18','owner')?.state,'open')
})

test('semantic projection binds ID, time and private audience to the archive, rejecting owner overrides', () => {
  const row: Change = { id:'ref:journal/lab/message/e1', occurredAt:'2030-01-01T00:00:00Z',
    stream:'ref:journal/lab/conversation/stream', author:'ref:journal/lab/participant/worker',
    kind:'message.created', authorKind:'bot', isSelf:false }
  const source = {kind:'artifact',artifactKind:'ticket',artifactKey:'t1',title:'ticket',state:'open',audienceScope:'repo:work'} as const
  const projected = projectSourceChange(source,'me',row,true)
  assert.deepEqual(projected,{...source,owner:'me',eventId:row.id,timestampMs:Date.parse(row.occurredAt),audienceScope:'local_private',sensitivity:'l4'})
  assert.throws(() => projectSourceChange({...source,owner:'other'} as typeof source,'me',row,true))
})

test('a new reviewer turn cannot consume a previous structured finish after restart, including after six rounds', () => {
  const store = new Store(':memory:')
  try {
    const clock = new VirtualClock('2030-01-01T00:00:00Z')
    const engine = new HarnessEngine({store:store.harness,nowMs:() => clock.now().getTime()})
    const { rootSession } = engine.startRun({owner:'me',title:'review',rootSession:{ runtimeId:'internal', cwd:tmpdir(), sandboxTier:'seatbelt_rw' }})
    const id = rootSession!.sessionId
    const schema = {type:'object',properties:{round:{type:'integer'}},required:['round']}
    for (let round=1;round<=7;round++) {
      engine.bindFinishContract(id,{outputSchema:schema,resetSatisfied:true})
      store.rawDb.prepare("INSERT INTO harness_events(run_id,session_id,kind,taint_tags_json,payload_json,created_at) VALUES (?,?,?,'[]',?,?)")
        .run(rootSession!.runId,id,'session.finish_contract_satisfied',JSON.stringify({output:{round}}),round)
    }
    const recovered = new HarnessEngine({store:store.harness,nowMs:() => clock.now().getTime()})
    assert.deepEqual(recovered.getFinishedOutput(id),{round:7})
    recovered.bindFinishContract(id,{outputSchema:schema,resetSatisfied:true})
    assert.equal(recovered.getFinishedOutput(id),undefined)
    assert.equal(getSessionFinishedOutput(recovered.store,id),undefined)
    assert.equal(new HarnessEngine({store:store.harness,nowMs:() => clock.now().getTime()}).getFinishedOutput(id),undefined)
  } finally {store.close()}
})

test('a rule in an accepted Chief answer receives zero adoptions from self-validation', async () => {
  const store = new Store(':memory:')
  try {
    const clock = new VirtualClock('2030-01-01T00:00:00Z')
    const evo = new EvolutionService({db:store.rawDb, owner:'owner', nowMs:() => clock.now().getTime()})
    const marker = 'Use a numbered list for release notes.'
    const rule = evo.applyExplicitRule({owner:'owner',scopeKey:'project:lab',sourceKind:'style_rule',title:'Format',ruleText:marker})
    let sawRule = false
    const chief = new ChiefAgent({model:'local/fixture', async turn(req) {
      sawRule ||= JSON.stringify(req).includes(marker)
      return {text:'1. Check the release notes.',toolCalls:[],model:'local/fixture',latencyMs:0,
        usage:{inputTokens:12,cachedInputTokens:0,outputTokens:8,totalTokens:20}}
    }}, [], () => clock.now().getTime(), 'attribution-test')
    const answer = await chief.ask({question:'Give me a release note formatting tip.'},
      {owner:'owner',store,clock,origin:'owner_local',defaultProject:'lab',evolutionService:evo})
    assert.ok(sawRule)
    assert.equal(answer.validation?.outcome,'accepted')
    const stored = evo.listRules('owner',{scopeKey:'project:lab'}).find(r => r.ruleId === rule.ruleId)
    assert.equal(stored?.adoptionCount,rule.adoptionCount)
  } finally {store.close()}
})
