import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { sessionStateMigration } from '../../core/storage/migrations/069-session-state.ts'
import { sessionAutonomyMigration } from '../../core/storage/migrations/096-session-autonomy.ts'
import { aiLabelMigration } from '../../core/storage/migrations/091-session-ai-label.ts'
import { SessionPreferences, showAiLabel } from '../../core/sessions/state.ts'
import { resolveSendPolicy, AI_CLONE_SUFFIX } from '../../core/outbound/send-plan.ts'

const db=new DatabaseSync(':memory:')
db.exec(sessionStateMigration.sql)
db.exec("INSERT INTO session_state(owner,session_id,level,updated_at) VALUES ('A','dm','ask',1),('B','dm','draft',1)")
assert.equal(showAiLabel(db,'A','session/dm'),true)
aiLabelMigration.run(db)
sessionAutonomyMigration.run(db)
const sessions=new SessionPreferences(db)
const dm={owner:'A',id:'dm',kind:'person'}
assert.equal(sessions.list('A').get('dm').autonomyAt,1)
sessions.apply(dm,{aiLabel:false},2)
assert.equal(sessions.list('A').get('dm').autonomyAt,1)
assert.equal(sessions.list('A').get('dm').updatedAt,2)
sessions.apply(dm,{muted:true},3)
sessionAutonomyMigration.run(db)
assert.equal(sessions.list('A').get('dm').autonomyAt,3)
aiLabelMigration.run(db)
assert.equal(sessions.list('A').get('dm').aiLabel,false)
assert.equal(sessions.list('A').get('dm').level,'ask')
assert.equal(sessions.list('B').get('dm').aiLabel,true)
assert.equal(showAiLabel(db,'A','session/dm'),false)
assert.equal(showAiLabel(db,'B','session/dm'),true)
assert.equal(showAiLabel(db,'A','session/missing'),true)
db.close()
const channelRouter={getDefaults:()=>({}),getChannelConfig:()=>({}),resolveChannelForMode:()=>({
  channel:'source.slack.user',config:{buildTransportArgs:({text})=>['--text',text]},
})}
for(const show of [true,false]){
  const args={channelRouter, policy:{level:'silent_auto',initiative:4},chatId:'r',idempotencyKey:'a',text:'蓝色',showAiLabel:show}
  const plan=resolveSendPolicy(args)
  assert.equal(plan.appendAiCloneSuffix,show)
  assert.equal(plan.suffix,show?AI_CLONE_SUFFIX:'')
  assert.equal(plan.cliArgs[1],show?'蓝色 '+AI_CLONE_SUFFIX:'蓝色')
  assert.equal(resolveSendPolicy({...args,redLines:[{code:'commitment'}]}).level,'ask')
  assert.equal(resolveSendPolicy({...args,channel:'auto_risk'}).level,'ask')
}
console.log('旧数据库自动开启，升级重放保留选择，同名账号隔离，命令参数与预览一致。风险通路和承诺仍先问。')
