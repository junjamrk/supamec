import assert from 'node:assert/strict'
import { it,type TestContext } from 'node:test'
import { randomUUID } from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdirSync,mkdtempSync,readdirSync,rmSync,writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { ChatLine } from '../derive/chat-intake.ts'
import type { FeedClient } from '../../packs/feishu/connectors/feishu/connector.ts'
import { HttpModel } from '../model/structured.ts'
import { VirtualClock } from '../clock.ts'
import { formatRef } from '../domain.ts'
import { personalLedgerResponse,personalInboxResponse,personalDecisionResponse,messageContextResponse } from '../api/schemas.ts'
import { snoozeMigration } from '../storage/snoozes.ts'
import { replyWaitMigration } from '../storage/reply-waits.ts'
import { chatActionsMigration } from '../storage/migrations/index.ts'
import { fixtureDocument } from './document-fixture.ts'
import { loopbackClient } from './loopback.ts'

const hour=3_600_000,start=Date.parse('2031-03-10T01:00:00Z'),at=(hours:number)=>start+hours*hour
const me='100000',peer='200000',room='300000',rootId='300001',followId='300002',project='发布 A'
const token='synthetic-chat-actions',headers={'X-MEC-Token':token},claim=project+'/聊天请求提醒时限'
const ref=(kind:'participant'|'message',nativeId:string)=>formatRef({platform:'feishu',tenant:'demo',kind,nativeId})
function report(name:string,data:object) {
  const dir=process.env.MEC_CHAT_ACTION_REPORTS
  if(dir){mkdirSync(dir,{recursive:true});writeFileSync(join(dir,name+'.json'),JSON.stringify(data,null,2)+'\n')}
}

it('migrates a v20 database with a live business reply wait and keeps both kinds of source foreign keys',()=>{
  const db=new DatabaseSync(':memory:')
  try {
    db.exec("PRAGMA foreign_keys=ON; CREATE TABLE events(id TEXT PRIMARY KEY,data TEXT,occurred_at TEXT,kind TEXT); "+
      "CREATE TABLE personal_obligations(id TEXT PRIMARY KEY); CREATE TABLE chat_signals(scope TEXT,version TEXT,item TEXT,anchor TEXT,root TEXT,PRIMARY KEY(scope,version,anchor));")
    db.exec(snoozeMigration.sql);db.exec(replyWaitMigration.sql)
    db.exec("INSERT INTO events(id) VALUES('message'); INSERT INTO personal_obligations VALUES('business'); INSERT INTO obligation_actions VALUES('owner','a','business',4,'epoch','pending_me',100,'{}'); "+
      "INSERT INTO reply_waits VALUES('owner','a','business','binding','v1','connector','account','stream','root',NULL,'anchor','peer',12,'message',101); "+
      "INSERT INTO reply_wait_checks VALUES('owner','a',7,101,1,'message');")
    db.exec('BEGIN IMMEDIATE');db.exec(chatActionsMigration.sql);db.exec('COMMIT')
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[])
    const migrated=db.prepare('SELECT * FROM obligation_actions').get()!
    assert.equal(migrated.seq,4);assert.equal(migrated.business_ref,'business');assert.equal(migrated.chat_scope,null)
    assert.equal(db.prepare('SELECT matched FROM reply_waits').get()?.matched,'message')
    assert.equal(db.prepare('SELECT seq FROM reply_wait_checks').get()?.seq,7)
    const insert=db.prepare("INSERT INTO obligation_actions VALUES('owner','c',?,1,'epoch','pending_me',105,'{}',NULL,'s','v','m')")
    assert.throws(()=>insert.run('chat'))
    db.exec("INSERT INTO chat_signals VALUES('s','v','chat','m','m')")
    assert.throws(()=>insert.run('different'));insert.run('chat')
    assert.throws(()=>db.exec("DELETE FROM personal_obligations"));assert.throws(()=>db.exec("DELETE FROM chat_signals"))
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[])
  }finally{db.close()}
})
