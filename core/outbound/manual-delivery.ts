import { isAutoLevel } from '../policy/autonomy.ts'
import type { Op, Ref } from '../domain.ts'
import type { ManualDelivery, WriteResult } from '../ports.ts'
import { sha256Hex } from '../security/webhook.ts'
import type { OutboundIntentRecord } from './intent-types.ts'

export interface ManualTarget {
  readonly id: string
  readonly kind: 'dm' | 'group'
  readonly allowSend?: boolean
  message(id: string): Ref
}

export interface ManualTransport<T extends ManualTarget> {
  /** Returns the provider's message id, or undefined when the provider only accepted the request. */
  send(target: T, text: string, key: string, audience: Ref[]): Promise<string | undefined>
  /** Independent read-back of the sent message against the approved text hash. */
  verify?(target: T, id: string, textHash: string): Promise<boolean>
}

/** Owner-approved sends to exact allowlisted targets. Never eligible for automatic writes. */
export function createManualDelivery<T extends ManualTarget>(
  targets: ReadonlyMap<Ref, T>, grantVersion: string, transport: ManualTransport<T> | undefined,
  owner: string | undefined, writable: boolean, check: () => void,
): ManualDelivery {
  // The approval ledger persists idempotency across restarts. Never re-send
  // when reconciling a provider timeout, even if the read-back reference is lost.
  type Pending = { target: Ref; textHash: string; id?: string; result?: Promise<WriteResult> }
  const pending = new Map<string, Pending>()
  const allowed = (i: OutboundIntentRecord) => {
    const target = targets.get(i.target)
    return transport && writable && target?.allowSend && target.kind === i.targetKind &&
      i.owner === owner && i.grantVersion === grantVersion && i.approvedAt != null &&
      !(i.autonomy !== undefined && isAutoLevel(i.autonomy)) && (!i.redLines.length || i.acknowledgedRedLines) ? target : undefined
  }
  async function inspect(intent: OutboundIntentRecord): Promise<WriteResult> {
    const entry = pending.get(intent.idempotencyKey)
    const target = allowed(intent)
    if (!entry || entry.target !== intent.target || !target) return { state: 'unknown' }
    try { check() } catch { return { state: 'unknown' } }
    if (!entry.id) return { state: 'unknown' }
    const receipt = target.message(entry.id)
    try {
      if (await transport?.verify?.(target, entry.id, entry.textHash)) {
        check()
        return { state: 'confirmed', receipt, evidence: { kind: 'read_back', reference: receipt, version: entry.id } }
      }
    } catch { /* Provider acceptance alone never confirms delivery. */ }
    return { state: 'unknown', evidence: { kind: 'provider_accepted', reference: receipt } }
  }
  async function deliver(intent: OutboundIntentRecord, target: T, text: string, entry: Pending): Promise<WriteResult> {
    try {
      const receipt = await transport!.send(target, text, intent.idempotencyKey, intent.audience)
      check()
      if (!receipt) return { state: 'unknown', evidence: { kind: 'provider_accepted' } }
      entry.id = receipt
      return await inspect(intent)
    } catch { return { state: 'unknown' } }
  }
  return {
    targets: [...targets.keys()], grantVersion,
    async submit(i: OutboundIntentRecord, op: Op): Promise<WriteResult> {
      const target = allowed(i)
      if (!target || i.state !== 'submitted' || !i.idempotencyKey || op.kind !== 'send' || op.mentions?.length ||
          !op.text.trim() || op.text.length > 4000 || i.op.kind !== 'send' || i.op.text !== op.text) return { state: 'denied' }
      try { check() } catch { return { state: 'denied' } }
      const textHash = sha256Hex(op.text)
      const previous = pending.get(i.idempotencyKey)
      if (previous) return previous.target === i.target && previous.textHash === textHash ? previous.result! : { state: 'denied' }
      const entry: Pending = { target: i.target, textHash }
      pending.set(i.idempotencyKey, entry)
      entry.result = deliver(i, target, op.text, entry)
      return entry.result
    },
    inspect,
  }
}
