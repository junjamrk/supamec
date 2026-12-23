import assert from 'node:assert/strict'
import { HarnessEngine, HarnessPolicyError } from '../../core/harness/engine.ts'
import { RuntimeRegistry } from '../../core/runtime/adapter.ts'
import { Store } from '../../core/storage/store.ts'
const store = new Store(':memory:')
const mismatches = []
try {
  const runtimeRegistry = new RuntimeRegistry()
  for (const name of ['codex','claude','fixture']) {
    runtimeRegistry.register({id:'acp:'+name, probe:async()=>({available:true,canaryPassed:true,supportedTiers:['seatbelt_ro','seatbelt_egress','seatbelt_rw']})})
  }
  runtimeRegistry.register({id:'pty', probe:async()=>({available:true,canaryPassed:true,supportedTiers:['srt','seatbelt_egress']})})
  const engine = new HarnessEngine({store:store.harness,runtimeRegistry})
  const cwd = process.cwd()
  const check = async (key, expected, action) => {
    let actual = '允许'
    try { await action() } catch (error) {
      if (error instanceof HarnessPolicyError && error.invariant === 'I7' && error.code === 'sandbox_violation') actual = 'I7 拒绝'
      else throw error
    }
    console.log(key, '期望',expected, '实际',actual)
    if (expected !== actual) mismatches.push(key)
  }
  for (const [runtimeId, adapterId, tiers] of [
    ...['codex','local:codex','claude','local:claude','acp:fixture'].map(id => [id, id.replace(/^(local:)?(codex|claude)$/, 'acp:$2'), ['seatbelt_ro','seatbelt_egress','seatbelt_rw','srt','microvm','ssh_remote']]),
    ['pty','pty',['srt','seatbelt_egress','seatbelt_ro']],
    ['local:opencode','pty',['srt','seatbelt_egress','seatbelt_ro']],
  ]) {
    assert.equal(engine.resolveRuntimeAdapter(runtimeId)?.id,adapterId)
    for (const sandboxTier of tiers) {
      const expected = (adapterId === 'pty' ? sandboxTier !== 'seatbelt_ro' : sandboxTier.startsWith('seatbelt_')) ? '允许' : 'I7 拒绝'
      const session = {runtimeId,sandboxTier,cwd}
      await check(runtimeId+' '+sandboxTier+' 根', expected, ()=>engine.startRun({owner:'owner',title:'初始',rootSession:session}))
      const {run} = engine.startRun({owner:'owner',title:'派工',rootSession:{runtimeId:'internal',cwd,sandboxTier:'seatbelt_rw'}})
      await check(runtimeId+' '+sandboxTier+' 子', expected, ()=>engine.spawn({runId:run.runId,source:'owner_ui',mode:'single',...session}))
    }
  }
  assert.deepEqual(mismatches,[])
} finally {
  store.close()
}
