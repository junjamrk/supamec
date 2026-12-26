import { createHash } from 'node:crypto'

export interface ChatEvidence {
  kind?: 'chat'
  accountId?: string
  stream: string
  eventId: string
}

/** Native event ids need both the account and room. No message text or inferred identity enters the key. */
export function chatEpisodeId(owner: string, ref: ChatEvidence): string {
  const digest = createHash('sha256').update(JSON.stringify([owner, ref.accountId, ref.stream, ref.eventId])).digest('hex')
  return (ref.accountId || ref.stream.startsWith('ref:') ? 'ep_channel_' : 'ep_') + digest.slice(0, 32)
}

export function artifactEpisodeId(owner: string, eventId: string): string {
  return 'ep_art_' + createHash('sha256').update(`${owner}|${eventId}`).digest('hex').slice(0, 16)
}
