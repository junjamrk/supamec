import type { Store } from './store.ts'

// 摘要、SLA 阶段推进都不等于已经打断过。改期后使用新的期限。
export function sent(store: Store, owner: string, ref: string, due?: number) {
  return store.rawDb.prepare(`SELECT 1 FROM attention_ledger WHERE owner=? AND kind='interrupt'
    AND payload_json->>'ref'=? AND payload_json->>'$.alert.due' IS ? LIMIT 1`).get(owner,ref,due ?? null)
}

export function waitingEvidence(store:Store, owner:string, room:string, event:string) {
  return store.rawDb.prepare(`SELECT judgment->>'urgency' urgency,
    EXISTS(SELECT 1 FROM chat_signals c WHERE c.scope=r.scope AND c.version=r.version AND c.root=r.event
      AND c.data->>'$.signal.dueAt' IS NOT NULL) dated
    FROM reading_items r WHERE owner=? AND session=? AND event=? ORDER BY received DESC LIMIT 1`).get(owner,room,event)
}

export function hasRecentAlert(store:Store, owner:string, nowMs:number) {
  return store.rawDb.prepare(`SELECT 1 FROM attention_ledger
    WHERE owner=? AND kind='interrupt' AND created_at>=? AND payload_json->>'alert' IS NOT NULL LIMIT 1`).get(owner,nowMs-86_400_000)
}
