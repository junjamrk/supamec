// Show the manual ceiling independently of first contact, red lines and model tiers.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SourceService } from '../../core/connectors/source-service.ts'
import { SourceStore } from '../../core/connectors/source-store.ts'
import { HookBus } from '../../core/hooks/bus.ts'
import { OutboundGate } from '../../core/outbound/gate.ts'
import { OutboundChannelRouter } from '../../core/outbound/router.ts'
import { UnifiedPolicyGate } from '../../core/policy/gate.ts'
import { stageReadingDraft } from '../../core/reading/draft.ts'
import { sessionAllowed } from '../../core/sessions/authority.ts'
import { handleInbound } from '../../core/sessions/inbound.ts'
import { sessionDirectory } from '../../core/sessions/providers.ts'
import { SessionPreferences } from '../../core/sessions/state.ts'
import { Store } from '../../core/storage/store.ts'
import { workPack } from '../../packs/work/index.ts'

async function checkDraftCeiling() {
  const owner = 'local', source = 'offline', version = 'grant-1'
  const member = 'ref:slack/fixture/participant/local'
  const peer = 'ref:slack/fixture/participant/other'
  const stream = 'ref:slack/fixture/conversation/chat'
  const root = mkdtempSync(join(tmpdir(), 'reading-draft-'))
  const store = new Store(join(root, 'isolated.sqlite'))
  store.context.packRegistry.register(workPack)
  let now = Date.UTC(2026, 0, 1)
  const clock = { now: () => new Date(now) }
  const policyGate = new UnifiedPolicyGate(store.rawDb, { nowMs: () => now })
  const channelRouter = new OutboundChannelRouter()
  const hookBus = new HookBus()
  const installations = new SourceStore(store.rawDb, owner)
  let writes = 0
  const connector = {
    ownerDeliveryEnabled: true,
    me: async () => ({owner:member, grantVersion:version}),
    probe: async () => ({actions:{send:'user'}}),
    write: async () => { writes++; throw Error('Unexpected outbound action') },
  }
  const adapter = {
    id: 'offline.user', platform:'slack', connectorId:source, name:'Offline', identity:'owner',
    capabilities: {history:true, realtime:true, send:true, media:false},
    risk: {level:'low', note:'Offline'}, setup: {account: () => ({id:owner,label:owner})},
    connect: () => connector,
  }
  const sourceService = new SourceService({
    owner, clock, store:installations, adapters:[adapter], router:channelRouter, live:false, writeEnabled:true,
    mount: () => ({start:async () => {}, stop:async () => {}, ready:() => true}),
  })
  const auth = {store, clock, sourceService, policyGate, owner, source, member, version}
  const gate = new OutboundGate({
    clock, store:store.outbound, breaker:store.breaker, channelRouter, policyGate, connector, hookBus,
    sessionAllowed: (intent, mode) => sessionAllowed(auth, owner, intent, mode),
  })
  const drafts = () => gate.listIntents(owner, {state:'draft'})
  const model = 'fixture'
  const replyText = 'Thanks'
  function receive(isSelf = false) {
    now += 1000
    const row = {
      id:'ref:slack/fixture/message/' + now, stream, author:isSelf ? member : peer, authorKind:'human', isSelf,
      kind:'message.created', occurredAt:clock.now().toISOString(),
      content:{blocks:[{type:'text',spans:[{type:'text',text:'How are you?'}]}]},
    }
    store.ingest(source, row, stream, true, row.occurredAt, member)
    const draft = {owner, connector:source, member, stream, version, event:row.id, rev:row.rev, replyText, model, needsOwner:true}
    const ambient = {engage:true, attention:'needs', triggerEventId:row.id, replyText}
    const deps = {
      ...auth, row, gate, at:now, sensitivity:'normal', verify:async () => true, changed:() => {},
      model:{model}, judge:{ evaluate:async () => ({ambient, models:{[row.id]:model}}) },
    }
    return {draft, deps}
  }

  try {
    installations.install(adapter.id, member, now)
    await sourceService.restore()
    store.directory(stream, {ref:stream,kind:'dm',title:'DM',members:[peer,member]}, clock.now().toISOString())
    receive(true)
    const baseline = receive()
    const record = (await sessionDirectory(auth, owner)).list().find(item => item.kind === 'person')
    const preferences = new SessionPreferences(store.rawDb)
    preferences.apply(record, {level:'auto_undo'}, now)
    policyGate.setDial(owner, peer, 'initiative', 2, now)
    await handleInbound(baseline.deps)
    assert.equal(drafts()[0]?.autonomy, 'auto_undo')
    assert.equal(drafts()[0].redLines.length, 0)
    for (const level of ['auto_undo', 'silent_auto', 'draft']) {
      preferences.apply(record, {level}, now)
      const {draft, deps} = receive()
      await stageReadingDraft(deps, draft, () => true)
      assert.equal(drafts().length, 1)
      const [intent] = drafts()
      assert.equal(JSON.parse(intent.sourceRef)[2], draft.event)
      assert.equal(intent.autonomy, level === 'draft' ? 'draft' : 'ask')
      assert.equal(intent.redLines.length, 0)
      assert.deepEqual(await gate.sweepAutoUndo(owner), [])
      assert.equal(writes, 0)
    }
    console.log('PASS known peer with no red lines permits auto_undo on the original path. Reading caps auto_undo and silent_auto at ask and preserves draft.')
    const prior = drafts()[0].idempotencyKey
    const {draft, deps} = receive()
    for (const changed of [{rev:'wrong'}, {member:peer}, {version:'revoked'}, {owner:'other'}]) {
      await stageReadingDraft(deps, {...draft,...changed}, () => true)
      assert.equal(drafts()[0]?.idempotencyKey, prior)
    }
    let allowed = true
    const verify = async () => { allowed = false; return true }
    await stageReadingDraft({...deps, verify}, draft, () => allowed)
    assert.equal(drafts().length, 0)
    assert.equal(writes, 0)
    console.log('PASS wrong revision, account, grant and owner leave existing work untouched. Losing access during verification blocks the new draft.')
    const delayed = receive()
    let changed = false
    hookBus.subscribe('beforeDraftCreate', () => {
      receive(true)
      changed = true
    })
    await stageReadingDraft(delayed.deps, delayed.draft, () => true)
    assert.equal(changed, true)
    assert.equal(drafts().length, 0, 'the owner answered while draft creation was suspended')
    assert.equal(writes, 0)
    console.log('PASS a reply from the owner during an asynchronous draft hook supersedes the delayed result')
  } finally {
    await sourceService.close()
    store.close()
    rmSync(root, {recursive:true, force:true})
  }
}

if (import.meta.main) await checkDraftCeiling()
