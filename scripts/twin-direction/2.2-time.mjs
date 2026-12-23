import assert from 'node:assert/strict'
import { parseGroundedDeadline } from '../../core/derive/chat-intake-deadline.ts'
import { wakeReason } from '../../core/reading/wake.ts'
import { Store } from '../../core/storage/store.ts'

const at='2026-12-10T10:15:00+08:00',timeZone='Asia/Shanghai'
const store=new Store(':memory:')
try {
  const arrival={owner:'z',stream:'test',own:false,direct:false,mentions:[],account:'me',replyToOwner:false,now:Date.parse(at),at,timeZone}
  const cases=[
    ['十分钟后截止','deadline',10],['今天 10:30 前提交','deadline',15],['今天中午前交件','deadline',105],
    ['明天 10:30 前提交','briefing',1455],['还有 2 小时内完成','deadline',120],
    ['限时 121 分钟内完成','briefing',121],['下个月聚餐','briefing',null],
    ['今天上午八点前交件','briefing',-135],['下午三点前结束','briefing',285],
    ['半小时内截止','deadline',30],['要在 10:48 之前提交','deadline',33],
  ]
  for(const [text,expected,minutes] of cases) {
    const due=parseGroundedDeadline(at,text,null,timeZone).dueAt
    const reason=wakeReason(store,{...arrival,text})
    const delta=due?(Date.parse(due)-Date.parse(at))/60000:null
    console.log(text,reason,delta)
    assert.deepEqual([reason,delta],[expected,minutes])
  }
} finally {store.close()}
