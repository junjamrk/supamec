import type { Store } from '../../storage/store.ts'
import type { ChatWorker } from '../../derive/chat-worker.ts'
import type { CardInput, DisplayLine } from './task-canvas.ts'
import { refSchema } from '../../domain.ts'
import { projected, readingEvidence } from '../../reading/artifacts.ts'

export type Closure = { edge: DisplayLine; merge: string; current: () => boolean }

/** 连接的是两条明确的任务。普通交叉引用、同仓库和相似的标题都不足以证明关闭。 */
export async function taskClosures(store: Store, owner: string, worker: ChatWorker, visible: CardInput[]) {
  const states = store.rawDb.prepare(`SELECT r.scope,r.version,r.event,c.root FROM chat_signals c
    JOIN reading_items r ON r.scope=c.scope AND r.version=c.version AND r.owner=? AND r.rules IS NULL
    JOIN events e ON e.id=r.event AND e.kind='source.observed'
    WHERE c.item=? AND c.anchor=c.root ORDER BY r.occurred DESC,e.rowid DESC`)
  type Fact = { id: string; event: string; current: () => boolean }
  const merged = new Map<string, Fact | null>()
  const closed: (Fact & { key: string })[] = []
  for (const item of visible) {
    if (item.systemOfRecord !== 'chat') continue
    for (const row of states.all(owner, item.id)) {
      const scope = String(row.scope), version = String(row.version)
      if (!item.evidence.some(e => e.ref === row.root)) continue
      const lane = worker.readingLane(owner, scope, version)
      if (!lane?.client.projectPerception) break
      const id = refSchema.parse(row.event)
      const source = readingEvidence(store, lane, id)
      const event = source && projected(lane, source)
      if (event?.kind !== 'artifact' || !event.explicitRefs?.includes(String(row.root))) continue
      if (event.state === 'updated') continue
      // 最新状态重新打开，或最新版本无法核实，都不能退回旧的关闭记录。
      const pr = event.artifactKind === 'pr' && event.state === 'merged'
      const ticket = event.artifactKind === 'ticket' && event.state === 'closed'
      const sha = pr ? event.attributes?.mergeCommitSha : ticket ? event.attributes?.closingCommitSha : undefined
      if (!event.projectHint || typeof sha !== 'string' || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/iu.test(sha)) break
      if (!await worker.verifiedArtifact(lane, version, id).catch(() => undefined)) break
      const key = JSON.stringify([lane.scope.connector, lane.scope.sessionOwner, event.projectHint, sha.toLowerCase()])
      const fact = { id: item.id, event: id, current: () => worker.readingLane(owner, scope, version) === lane }
      if (pr) merged.set(key, merged.has(key) ? null : fact)
      else closed.push({ ...fact, key })
      break
    }
  }
  const result: Closure[] = []
  for (const issue of closed) {
    const pr = merged.get(issue.key)
    if (!pr || pr.id === issue.id) continue
    result.push({
      edge: { from: pr.id, to: issue.id, kind: 'order', origin: 'closure', event: issue.event },
      merge: pr.event, current: () => pr.current() && issue.current(),
    })
  }
  return result
}
