import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import { undoStatusOf } from '../../core/outbound/undo.ts'
import { inject } from '../connect-reading/inject.mjs'
import { demo } from './fixture.mjs'
import { arm } from './1.3.mjs'

await demo(async ctx => {
  const {d,url} = await arm(ctx)
  const {db, api, command, receipts, deliveries} = ctx
  const intent = JSON.parse(db.prepare("SELECT data FROM personal_outbound_intents WHERE state='draft'").get().data)
  assert(intent.sourceAuto)
  for (const ms of [0,59999,60000,60001]) {
    const status=undoStatusOf(db,intent,d.createdAt+ms,0)
    assert.equal(status.remainingMs,Math.max(0,60000-ms))
    assert.equal(status.phase,ms<60000?'counting':'elapsed')
    console.log('创建后毫秒',ms,status)
  }
  await api(url,'PATCH',{level:'observe'})
  await inject(command,[],61000)
  await command('restart')
  await delay(16500)
  const after=(await deliveries()).find(item=>item.id===d.id)
  console.log('倒计时中收回授权，重启并清扫',after?.state,after?.level)
  assert(after && (after.state==='denied' || after.level==='ask'))
  assert.equal((await receipts()).length,1)
})
