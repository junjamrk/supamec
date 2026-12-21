import { isDeepStrictEqual } from 'node:util'
import type { Change, Ref } from '../domain.ts'
import type { OutboundGate } from '../outbound/gate.ts'
import type { PerceptionJudge } from '../perception/judge.ts'
import { stricterLevel } from '../policy/autonomy.ts'
import { conversation } from '../sessions/authority.ts'
import { handleInbound } from '../sessions/inbound.ts'
import { currentReply } from '../sessions/reply-context.ts'
import { SessionPreferences } from '../sessions/state.ts'
import { sessionMessages } from '../sessions/streams.ts'

export type ReadingDraft = {
  owner: string
  connector: string
  member: Ref
  stream: Ref
  version: string
  event: Ref
  rev: Change['rev']
  replyText: string
  model: string
  needsOwner: boolean
}

type Inbound = Parameters<typeof handleInbound>[0]

// The inbound boundary accepts concrete services. Limit this invocation to the methods it
// actually uses, without ever changing the shared judge, gate or session preferences.
function restrict<T extends object, K extends keyof T>(service: T, methods: Pick<T, K>): T {
  return new Proxy(service, {
    get(_target, key) {
      if (!Object.hasOwn(methods, key)) throw Error('Unexpected reading draft operation')
      return Reflect.get(methods, key)
    },
  })
}

export async function stageReadingDraft(deps: Inbound, draft: ReadingDraft, scopeCurrent: () => boolean) {
  const { owner, source, member, version, row, store, gate } = deps
  const { event, model, replyText } = draft
  if (draft.owner !== owner || draft.connector !== source || draft.member !== member || draft.version !== version ||
      event !== row.id || row.stream !== draft.stream || (row.rev ?? '') !== (draft.rev ?? '') ||
      row.isSelf || row.authorKind !== 'human' || !model || !replyText.trim()) return

  const current = () => {
    if (!scopeCurrent() || store.outbound.isStopped(owner) ||
        store.funnel.isMuted(owner, { stream: row.stream, sender: row.author })) return false
    const latest = store.archive.current(event, { connector: source, sessionOwner: member })
    return !!latest && latest.stream === row.stream && latest.rev === row.rev && !latest.isSelf &&
      latest.author === row.author && isDeepStrictEqual(latest.content, row.content)
  }
  const verify = async () => current() && await deps.verify() && current()
  if (!current()) return

  const evaluate: PerceptionJudge['evaluate'] = async (_scope, grant, anchors) => {
    if (grant !== version || anchors.length !== 1 || anchors[0] !== event) throw Error('Wrong draft evidence')
    return {
      models: { [event]: model }, proofs: [event], items: [],
      ambient: {
        engage: true, attention: draft.needsOwner ? 'needs' : 'suggest', reason: 'direct request',
        triggerEventId: event, sorEvidenceRefs: [event], replyText,
      },
    }
  }
  let published: string | undefined
  const stale = Error('Reading draft superseded')
  const executeAutoSend: OutboundGate['executeAutoSend'] = async input => {
    if (input.inboundMessageId !== event || input.owner !== owner || !await verify()) throw stale
    const entry = await conversation(deps, owner, input.project.slice('session/'.length))
    if (!entry || entry.record.muted || entry.record.level !== input.sessionLevel ||
        sessionMessages(store, entry.seed, 1)[0]?.id !== event || !current()) throw stale
    // Keep all policy, hook and risk checks. The attention channel never authorizes a send.
    const result = await gate.executeAutoSend({ ...input, requestedLevel: stricterLevel('ask', input.requestedLevel ?? 'ask') })
    // A hook or writer check can suspend creation while the owner answers or changes permissions.
    // Reuse the approval path's exact thread snapshot before publishing the new card.
    const prefs = new SessionPreferences(store.rawDb).list(owner).get(entry.record.id)
    if (!current() || prefs?.muted || (prefs?.level ?? null) !== entry.record.level ||
        !currentReply(store, deps.sourceService, entry, result.intent)) {
      const intent = gate.discardDraft(owner, result.intent.idempotencyKey, 'superseded_by_message')
      return { ...result, intent }
    }
    if (result.intent.state === 'draft') published = result.intent.idempotencyKey
    return result
  }
  try {
    await handleInbound({
      ...deps, verify,
      model: { model, async generate() { throw Error('Reading draft already generated') } },
      judge: restrict(deps.judge, { evaluate }),
      gate: restrict(gate, {
        listIntents: gate.listIntents.bind(gate),
        discardDraft: (owner, key, reason) => {
          if (!current()) throw stale
          return gate.discardDraft(owner, key, reason)
        },
        executeAutoSend,
      }),
    })
  } catch (error) {
    if (error !== stale) throw error
  }
  return published
}
