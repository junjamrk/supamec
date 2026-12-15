import { isDeepStrictEqual } from 'node:util'
import type { Change } from '../domain.ts'

export function matchesSourceMessage(prior:Change,current:Change) {
  return current.kind==='message.created' && current.id===prior.id && current.stream===prior.stream && current.author===prior.author &&
    current.occurredAt===prior.occurredAt && current.forwardedFrom===prior.forwardedFrom && (!prior.replyTo || current.replyTo===prior.replyTo) && current.isSelf===prior.isSelf &&
    current.authorKind===prior.authorKind && isDeepStrictEqual(current.content,prior.content)
}
