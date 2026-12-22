import type { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import { chatOutput, type ChatVerdict } from '../derive/chat-intake-types.ts'
import type { ModelPort, ModelRequest } from '../ports.ts'
import type { AmbientVerdict, ObservedAmbientMessage } from '../proactivity/ambient-engagement.ts'
import { migrateJudgeReceipts } from '../storage/migrations/050-judge.ts'

const ambientOutput = z.object({
  attention: z.enum(['needs', 'suggest']).optional(),
  engage: z.boolean(), reason: z.string(), triggerEventId: z.string().nullable(),
  sorEvidenceRefs: z.array(z.string()).optional(), replyText: z.string().nullable().optional(),
})
const judgeOutput = chatOutput.extend({ ambient: ambientOutput.optional() })
export type Judgment = { models: Record<string,string>; proofs: string[]; items: ChatVerdict[]; ambient: AmbientVerdict | null }
type ChatRequest = ModelRequest<{ items: ChatVerdict[] }>
// This cache only assembles isolated draft results after inbound policy and evidence checks.
export class PerceptionJudge {
  private readonly pending = new Map<string, Promise<Judgment>>()

  private readonly db: DatabaseSync

  private readonly now: () => number

  constructor(db: DatabaseSync, now: () => number = Date.now) {
    this.db = db
    this.now = now
    migrateJudgeReceipts(db)
  }

  async evaluate(
    scope: string, version: string, anchors: readonly string[], model: ModelPort,
    request: (missing: readonly string[]) => ChatRequest, proofs: readonly string[] = [],
  ): Promise<Judgment> {
    const waiting = new Map<string, Promise<Judgment>>()
    const missing: string[] = []
    const key = (id: string) => JSON.stringify([scope, version, id])
    for (const id of new Set(anchors)) {
      const row = this.db.prepare('SELECT verdict FROM perception_judgments WHERE scope=? AND grant_version=? AND event_id=?').get(scope, version, id)
      const known = row ? Promise.resolve(JSON.parse(String(row.verdict)) as Judgment) : this.pending.get(key(id))
      if (known) waiting.set(id, known)
      else missing.push(id)
    }
    if (missing.length) {
      const batch = Promise.resolve().then(async () => {
        const req = request(missing)
        const combined = judgeOutput.parse(await model.generate({
          ...req, purpose: 'draft', schemaName: 'inbound_draft', output: judgeOutput,
        }))
        if (!combined.ambient || (combined.ambient.engage &&
          (!combined.ambient.triggerEventId || !missing.includes(combined.ambient.triggerEventId)))) {
          throw Error('invalid_draft')
        }
        const result = new Map<string, Judgment>()
        this.db.exec('SAVEPOINT perception_judgment')
        try {
          const save = this.db.prepare('INSERT OR IGNORE INTO perception_judgments VALUES(?,?,?,?)')
          for (const id of missing) {
            const ambient = combined.ambient
            const verdict = { judgedAt: this.now(), models: { [id]: model.model }, proofs: [...proofs], items: combined.items.filter(i => i.anchor === id),
              ambient: ambient && (!ambient.engage || ambient.triggerEventId === id) ? ambient : null }
            result.set(id, verdict)
            save.run(scope, version, id, JSON.stringify(verdict))
          }
          this.db.exec('RELEASE perception_judgment')
        } catch (err) {
          this.db.exec('ROLLBACK TO perception_judgment; RELEASE perception_judgment')
          throw err
        }
        return result
      })
      for (const id of missing) {
        const promise = batch.then(results => results.get(id)!).finally(() => this.pending.delete(key(id)))
        this.pending.set(key(id), promise)
        waiting.set(id, promise)
      }
    }
    const judgments = await Promise.all([...new Set(anchors)].map(id => waiting.get(id)!))
    return {
      models: Object.assign({}, ...judgments.map(j => j.models)),
      proofs: [...new Set(judgments.flatMap(j => j.proofs ?? []))],
      items: judgments.flatMap(j => j.items),
      ambient: judgments.find(j => j.ambient?.engage)?.ambient ?? judgments.find(j => j.ambient)?.ambient ?? null,
    }
  }
}

export interface ObservationGrant { connector: string; member: string; version: string }

export function ambientRequest(batch: readonly ObservedAmbientMessage[]): ChatRequest {
  return {
    purpose: 'draft', promptVersion: 'inbound-draft-v1', sensitivity: 'normal', instructions: 'Draft only for the authorized triggering message. Return items=[] and the draft under ambient. Do not use tools or any other evidence.',
    schemaName: 'inbound_draft', output: chatOutput,
    context: JSON.stringify({ messages: batch.map(m => ({ eventId: m.eventId, stream: m.stream,
      senderId: m.senderId, authorKind: m.authorKind, text: m.text, mentions: m.mentions,
      sorEvidenceRefs: m.sorEvidenceRefs, observedAt: m.observedAt })) }),
  }
}
