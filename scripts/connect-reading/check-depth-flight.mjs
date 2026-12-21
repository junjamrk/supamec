import assert from 'node:assert/strict'
import { isolate } from './core.mjs'
import { startFixture } from './fixture-server.mjs'
import { calibration, toItem } from './corpus.mjs'
import { conversationDecision } from '../../core/reading/rubric.ts'
import { addReader } from './check-wait.mjs'

async function checkDepthFlight() {
  const started = Promise.withResolvers()
  const finish = Promise.withResolvers()
  const first = await startFixture({ respond: async () => { started.resolve(); await finish.promise } })
  const second = await startFixture()
  const core = await isolate({allow:[first.url,second.url]})
  try {
    const daemon = await core.start()
    await addReader({api:core.api,provider:first.url})
    await addReader({api:core.api,provider:second.url}, 'fixture-b', 'shadow')
    const request = conversationDecision(calibration.slice(0,2).map(toItem))
    let allowed = true
    const context = { compare:true, source:'messages', session:'live', sensitivity:'normal', permitsStage:()=>allowed }
    const pending = daemon.readingModels().decide(request, context)
    await started.promise
    allowed=false
    finish.resolve()
    const answer=await pending
    assert.equal(answer.status,'answered')
    assert.equal(core.rows("SELECT id FROM model_usage WHERE stage='judge'").length,1)
    assert.equal(second.calls.length,0)
    console.log('PASS pin took effect mid-request. No shadow dispatch and the paid answer is usable.')
    const held=await daemon.readingModels().decide(request, context)
    assert.equal(held.status,'unavailable')
    assert.equal(held.reason,'depth')
    assert.equal(core.rows("SELECT id FROM model_usage WHERE stage='judge'").length,1)
    allowed=true
    const recovered=await daemon.readingModels().decide(request, context)
    assert.equal(recovered.status,'answered')
    assert.equal(core.rows("SELECT id FROM model_usage WHERE stage='judge'").length,3)
    assert.equal(second.calls.length,1)
    console.log('PASS depth deferral adds no cost. Both readers can participate after recovery.')
  } finally {
    finish.resolve()
    await core.stop()
    await Promise.all([first.close(),second.close()])
  }
}

if (import.meta.main) await checkDepthFlight()
