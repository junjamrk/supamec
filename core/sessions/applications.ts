import type { AppMarket } from '../extensions/app-market.ts'
import type { SessionMessage, SessionSeed } from './model.ts'

export function applicationSeeds(market: AppMarket | undefined, owner: string): SessionSeed[] {
  if (market?.owner !== owner) return []
  return market.activeGrants().map(grant => {
    const { manifest, installation } = grant
    const entries = market.feed(grant)
    const latest = entries[0]?.signal
    const signals = {
      needs: entries.filter(e => e.status === 'failed').length,
      working: entries.filter(e => e.status === 'pending' || e.status === 'running').length,
      suggest: entries.filter(e => e.status === 'completed' && e.progress.decision && !e.progress.feedback).length,
    }
    return {
      kind: 'app', scenario: manifest.id, key: [installation], packId: manifest.id, title: manifest.name,
      subtitle: latest?.title ?? manifest.description, surface: manifest.sessions[0]!.surface,
      updatedAt: latest ? Date.parse(latest.observedAt) : 0, signals,
      runIds: entries.flatMap(e => Object.values(e.progress.results ?? {}).map(r => r.runId)),
    }
  })
}

export function applicationMessages(
  market: AppMarket | undefined, owner: string, seed: Extract<SessionSeed, { kind: 'app' }>,
): SessionMessage[] {
  if (market?.owner !== owner) return []
  const grant = market.activeGrants().find(g => g.manifest.id === seed.packId && g.installation === seed.key[0])
  if (!grant) return []
  return market.feed(grant).map(({ id, signal, progress }) => {
    const answers = grant.manifest.assistants.flatMap(assistant => {
      const result = progress.results?.[assistant.id]
      return result ? [assistant.name + ' · ' + result.body.slice(0, 4096)] : []
    })
    return {
      id, stream: signal.subject, author: seed.packId, name: grant.manifest.name,
      text: [signal.title, signal.summary, ...answers].filter(Boolean).join('\n'),
      isSelf: false, at: Date.parse(signal.observedAt),
    }
  })
}
