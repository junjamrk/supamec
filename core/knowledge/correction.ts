import type { Claim } from './select.ts'

export interface OwnerEdit { requestId: string, baseRevision: number, value: string }
export class CorrectionError extends Error {
  readonly status: number
  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

export function revisionRef(current: Pick<Claim,'id'|'revision'>): string {
  return `${current.id}@${current.revision}`
}
export function parseRevisionRef(value: string) {
  const at=value.lastIndexOf('@'), suffix=value.slice(at+1), revision=Number(suffix)
  return at>0 && Number.isSafeInteger(revision) && revision>0 && String(revision)===suffix ? {id:value.slice(0,at),revision} : null
}

/** Apply only the submitted value. The trusted receipt supplies authorship, source and effective time. */
export function buildCorrection(current: Claim, input: OwnerEdit, receivedAt: number): Omit<Claim,'recordedAt'> {
  if (!uuid.test(input.requestId) || !Number.isSafeInteger(input.baseRevision) || input.baseRevision < 1 ||
      !input.value.trim() || input.value.length > 4096) {
    throw new CorrectionError(400,'Invalid correction')
  }
  if (current.status !== 'accepted' || input.baseRevision !== current.revision || !Number.isSafeInteger(current.revision+1)) {
    throw new CorrectionError(409,'Revision no longer editable')
  }
  if (!Number.isSafeInteger(receivedAt) || receivedAt < current.recordedAt || receivedAt < current.validFrom ||
      (current.validTo !== null && receivedAt >= current.validTo)) {
    throw new CorrectionError(409,'Claim is not active at receipt time')
  }
  if (input.value === current.value) throw new CorrectionError(400,'Correction must change the current value')
  return {
    id:current.id, owner:current.owner, project:current.project, subject:current.subject, readers:[...current.readers],
    revision:current.revision+1, supersedes:current.revision, validFrom:receivedAt, validTo:current.validTo,
    status:'accepted', authority:'owner', value:input.value,
    source:{kind:'observation',ref:'host:owner-correction',version:String(receivedAt),anchor:'request:'+input.requestId.toLowerCase()},
  }
}
