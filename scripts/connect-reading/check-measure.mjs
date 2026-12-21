import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import assert from 'node:assert/strict'
import { withDemo } from '../session-model/demo-driver.mjs'
import { demoReading,addReader } from './check-wait.mjs'
await withDemo(demoReading, async ctx=>{
  await addReader(ctx)
  const {stdout,stderr} = await promisify(execFile)(process.execPath, ['scripts/connect-reading/measure.mjs','--reader','reading','--web',ctx.web])
  assert(stdout.includes('needs_owner') && stdout.includes('zh') && stdout.includes('en'))
  assert(stderr.includes('400/400'))
  const log=ctx.rows("SELECT origin, count(*) n FROM model_usage WHERE purpose='benchmark' GROUP BY origin")
  assert.equal(log.length,1)
  assert.equal(log[0].n,16)
  assert.equal(log[0].origin,'owner')
  console.log('PASS owner command through the Web proxy, 400 bilingual examples, no key arguments, 16 measured foreground calls')
  console.log(stdout)
})
