import type { DatabaseSync } from 'node:sqlite'
import type { Ref } from '../domain.ts'
import type { ChatSignal } from '../derive/chat-intake.ts'

import { chatLinksMigration } from './migrations/index.ts'

// A quote is only a lookup hint. Every caller verifies the structured forward, source and reader.
const candidate="kind='message.created' AND upper(json_extract(data,'$.raw.msg_type_name'))='MERGE_FORWARD'"
const quote="json_extract(data,'$.content.blocks[#-1].ref')"
export { chatLinksMigration }
export type LinkedSignal={scope:string,version:string,root:Ref,otherScope:string,otherVersion:string,bridge:Ref,parents:Ref[],signal:ChatSignal}
export class ChatLinks {
  private db:DatabaseSync
  constructor(db:DatabaseSync){this.db=db}
  forwards(root:Ref) {
    return this.db.prepare("SELECT id FROM events WHERE "+candidate+" AND "+quote+"=? ORDER BY occurred_at,id")
      .all(root).map(r=>r.id as Ref)
  }
  forRoot(scope:string,version:string,root:Ref):LinkedSignal[] {
    return this.db.prepare('SELECT data FROM chat_linked_signals WHERE scope=? AND version=? AND root=? ORDER BY event').all(scope,version,root)
      .map(r=>JSON.parse(String(r.data)) as LinkedSignal)
  }
  origins(event:Ref) {
    return this.db.prepare("SELECT DISTINCT root FROM chat_linked_signals WHERE event=? OR bridge=? UNION SELECT "+quote+
      " AS root FROM events WHERE "+candidate+" AND id=?").all(event,event,event).flatMap(r=>r.root?[r.root as Ref]:[])
  }
  forBridge(scope:string,version:string,bridge:Ref) {
    return !!this.db.prepare('SELECT 1 FROM chat_linked_signals WHERE other_scope=? AND other_version=? AND bridge=? LIMIT 1').get(scope,version,bridge)
  }
  local(scope:string,version:string,event:Ref):LinkedSignal[] {
    return this.db.prepare('SELECT data FROM chat_linked_signals WHERE other_scope=? AND other_version=? AND event=?').all(scope,version,event)
      .map(r=>JSON.parse(String(r.data)) as LinkedSignal)
  }
  record(row:LinkedSignal) {
    return this.db.prepare('INSERT OR IGNORE INTO chat_linked_signals VALUES(?,?,?,?,?,?,?,?)')
      .run(row.scope,row.version,row.root,row.otherScope,row.otherVersion,row.bridge,row.signal.anchor,JSON.stringify(row)).changes!==0
  }
  recheckReplies(bridge:Ref,scope:string,version:string) {
    this.db.prepare(`WITH RECURSIVE descendants(id) AS (
      VALUES(?) UNION SELECT e.id FROM events e JOIN descendants p ON json_extract(e.data,'$.replyTo')=p.id WHERE e.kind='message.created')
      UPDATE chat_work SET done=0,retry_at=0 WHERE scope=? AND version=? AND event IN descendants`).run(bridge,scope,version)
  }
}
