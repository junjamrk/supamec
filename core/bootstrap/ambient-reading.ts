import { wakeReason } from '../reading/wake.ts'
import { participantRefSchema, plainText, refSchema, streamSchema } from '../domain.ts'
import { AmbientEngagement } from '../proactivity/ambient-engagement.ts'
import { permits } from '../reading/depth.ts'
import { conversationDecision, readJudgment } from '../reading/rubric.ts'
import { ReadingWork } from '../reading/work.ts'
import { sessionId } from '../sessions/model.ts'
import { SessionPreferences } from '../sessions/state.ts'
import { sessionStreams } from '../sessions/streams.ts'
import type { Clock } from '../clock.ts'
import type { Store } from '../storage/store.ts'
import type { MutableBootRefs, PersonalWorkerOptions } from './types.ts'

/** Resolve an observed room against the original connector, account and message revision.
 * Market intake owns any event already queued, including during a temporary disconnection. */
export function wireAmbientReading(input: {
  store: Store
  ownerForKnowledge: string
  refs: MutableBootRefs
  config?: PersonalWorkerOptions
  clock: Clock
}) {
  const { store, ownerForKnowledge, refs, config, clock } = input
  const work = new ReadingWork(store.rawDb)
  const latestAmbientReplies = new Map<string, string>()
  // Market connectors mount later. Losing their grant must never turn them into host readers.
  const hostReaders = new Map(Object.entries(refs.activeConnectors))
  const preferences = new SessionPreferences(store.rawDb)
  const canJudge = (owner: string, session: string) => {
    const plan = store.context.services.readingDepth?.state(owner, session)
    return !plan?.pinned || permits(plan.level, 'judge')
  }
  const ambientEngagement: AmbientEngagement = new AmbientEngagement(store.rawDb, {
    judge: async batch => {
      const first = batch[0]
      if (!first || first.owner !== ownerForKnowledge) return null
      const grant = first.grant
      const stream = streamSchema.safeParse(first.stream)
      const member = participantRefSchema.safeParse(grant?.member)
      if (!grant || !stream.success || !member.success) return null
      const client = refs.activeConnectors[grant.connector]
      if (!client || client.projectPerception) return null
      const ids = refSchema.array().safeParse(batch.map(row => row.eventId))
      if (!ids.success) return null
      const managed = () => refs.sourceService?.managesInbound(grant.connector, member.data, client)
      const host = () => hostReaders.get(grant.connector) === client && !managed()
      const mounted = () => refs.activeConnectors[grant.connector] === client &&
        (host() || (managed() && refs.sourceService?.hasReadingGrant(grant.connector, member.data, grant.version)))
      const observed = () => ambientEngagement.shouldObserveRoom(first.owner, first.stream)
      if (!observed()) return { wait:'policy' }
      const account = { connector:grant.connector, sessionOwner:member.data }
      const evidence = () => ids.data.flatMap((id, i) => {
        const row = store.archive.forProjection(id, account)
        const original = batch[i]
        return row?.kind === 'message.created' && row.stream === first.stream && !row.isSelf &&
          row.author === original?.senderId && row.content && plainText(row.content) === original.text ? [row] : []
      })
      const verify = async () => {
        if (!mounted() || !observed()) return false
        const identity = await client.me()
        if (identity.owner !== member.data || identity.grantVersion !== grant.version) return false
        const probe = await client.probe(stream.data)
        if (probe.history === 'none' && probe.live === 'none') return false
        const rows = evidence()
        if (rows.length !== batch.length) return false
        if (client.confirmMessages) {
          const allowed = await client.confirmMessages(member.data, rows)
          if (!ids.data.every(id => allowed.has(id))) return false
        }
        const latest = await client.me()
        return latest.owner === member.data && latest.grantVersion === grant.version && mounted() && observed() &&
          evidence().length === batch.length
      }
      if (!await verify()) return null
      let verdict = await refs.chats?.judgeAmbient(batch)
      if (verdict === undefined) {
        const models = store.context.services.readingModels
        if (!models || !host() || !mounted()) return null
        // A queued event cannot re-enter as a host observation while a lane is disconnected.
        if (work.containsAny(first.owner, grant.connector, member.data, first.stream, ids.data)) return null
        const resolve = () => {
          const matches = sessionStreams(store, first.owner, refs.sourceService).filter(s => s.streams.includes(first.stream))
          if (!matches.length) return first.stream
          const seed = matches.find(s => s.key[2] === member.data && (s.readers ?? [s.source.id]).includes(grant.connector))
          return seed && sessionId(seed)
        }
        const session = resolve()
        if (!session) return null
        const muted = () => preferences.list(first.owner).get(session)?.muted
        const room = await client.conversation?.(stream.data)
        const active = batch.filter((m, index) => {
          if (store.funnel.isMuted(first.owner, { stream:first.stream, sender:m.senderId })) return false
          const event = store.archive.forProjection(ids.data[index]!, account)
          if (!event) return false
          const parent = event.replyTo && store.archive.forProjection(event.replyTo, account)
          return wakeReason(store, { owner:first.owner, stream:stream.data, session, account:member.data,
            own:false, direct:room?.kind==='dm', replyToOwner:!!parent?.isSelf && parent.stream===stream.data,
            author:event.author, text:m.text, mentions:m.mentions, at:event.occurredAt, now:clock.now().getTime() }) !== 'briefing'
        })
        if (muted() || !active.length) return { engage:false, reason:'muted', triggerEventId:null }
        const permitsStage = () => canJudge(first.owner, session)
        if (!permitsStage()) return { wait:'depth' }
        const request = conversationDecision(active.map(m => ({
          id:m.eventId, evidence:JSON.stringify({text:m.text, mentionsOwner:m.mentions.includes(grant.member)}),
        })))
        const sensitivity = () => client.archiveAccess === 'private' ? 'l4' : config?.chief?.streamSensitivity?.(stream.data) ?? 'unknown'
        const initial = sensitivity()
        const stillAllowed = () => !!mounted() && host() && observed() && resolve() === session && !muted() &&
          sensitivity() === initial && evidence().length === batch.length &&
          active.every(m => !store.funnel.isMuted(first.owner, {stream:first.stream,sender:m.senderId}))
        const result = await models.decide(request, { sensitivity:initial, source:grant.connector, session,
          lane:'live', stillAllowed, permitsStage })
        if (result.status === 'unavailable') return result.reason === 'depth' ? { wait:'depth' } : null
        if (!await verify() || !stillAllowed()) return null
        const direct = active.find(m => m.mentions.includes(grant.member) && readJudgment(result.answers[m.eventId]).should_speak)
        verdict = direct ? { engage:true, reason:'conversation', triggerEventId:direct.eventId, sorEvidenceRefs:direct.sorEvidenceRefs }
          : { engage:false, reason:'conversation', triggerEventId:null }
      }
      if (verdict?.engage && verdict.triggerEventId && verdict.replyText?.trim()) {
        if (latestAmbientReplies.size >= 200) {
          const firstKey = latestAmbientReplies.keys().next().value
          if (firstKey !== undefined) latestAmbientReplies.delete(firstKey)
        }
        latestAmbientReplies.set(`${first.stream}\0${verdict.triggerEventId}`, verdict.replyText.trim())
      }
      return verdict
    },
    nowMs: () => clock.now().getTime(),
    loops: store.openLoops,
  })

  store.context.services.onDepthChange = async (owner, id) => {
    if (owner !== ownerForKnowledge || !canJudge(owner, id)) return
    const seed = sessionStreams(store, owner, refs.sourceService).find(s => sessionId(s) === id)
    if (seed) ambientEngagement.resumeDepth(owner, seed.streams)
  }

  return { ambientEngagement, latestAmbientReplies }
}
