import { sessionId, sessionRecordSchema, transitionAttention } from './model.ts'
import type { SessionAttribution, SessionProvider, SessionRecord, SessionSeed } from './model.ts'
import type { SessionPreferences } from './state.ts'
import { sessionAvatar } from './avatar.ts'

const ranks = { needs: 0, undoable: 1, suggest: 2, working: 3, quiet: 4 }

function order(a: SessionRecord, b: SessionRecord): number {
  const rank = (s: SessionRecord) => s.kind === 'superagent' ? -3 : s.kind === 'brain' ? -2 : s.pinned ? -1 : 0
  return rank(a) - rank(b) || ranks[a.attention] - ranks[b.attention] ||
    b.updatedAt - a.updatedAt || a.id.localeCompare(b.id)
}

/** The left side holds what the owner added, and any assistant that is working or waiting on them. */
function unlisted(seed: SessionSeed, listed: boolean | null | undefined): boolean {
  if (seed.kind !== 'assistant' || seed.signals?.needs || seed.signals?.working) return false
  return !(listed ?? !seed.supplied)
}

type Entry = { record: SessionRecord; seed: SessionSeed }

export class SessionDirectory {
  private readonly index = new Map<string, Entry>()
  private readonly byRef = new Map<string, Set<string>>()
  private readonly roster: Set<string>

  constructor(owner: string, providers: readonly SessionProvider[], state: SessionPreferences) {
    const preferences = state.list(owner)
    const seeds = providers.flatMap(provider => provider.list(owner))
    this.roster = new Set(seeds.flatMap(s => s.kind === 'assistant' ? [s.specId] : []))
    for (const seed of seeds) {
      const id = sessionId(seed)
      if (this.index.has(id)) throw new Error(`Duplicate session identity for ${seed.kind}`)
      const choice = preferences.get(id)
      const foreground = seed.kind === 'worktree' && choice?.foregroundSpecId && this.roster.has(choice.foregroundSpecId)
        ? choice.foregroundSpecId : undefined
      const record = sessionRecordSchema.parse({
        ...seed, id, owner, avatar: sessionAvatar({ ...seed, id, avatar: seed.specAvatar }),
        ...transitionAttention({ type: 'reconcile', signals: seed.signals ?? {} }),
        ...((seed.kind === 'person' || seed.kind === 'group') && { aiLabel: choice?.aiLabel ?? true }),
        level: choice?.level ?? null, muted: !!choice?.muted || 'quickMuted' in seed && !!seed.quickMuted,
        pinned: seed.kind === 'superagent' || seed.kind === 'brain' || !!choice?.pinned,
        updatedAt: Math.max(seed.updatedAt, choice?.updatedAt ?? 0),
        ...(seed.kind === 'worktree' && { remote: seed.key[0] === 'remote' }),
        ...(unlisted(seed, choice?.listed) && { listed: false }),
        ...(foreground && { foregroundSpecId: foreground }),
      })
      this.index.set(id, { record, seed })
      this.link('runId', id, seed.runIds)
      this.link('entityKey', id, seed.entityKeys)
      if ('streams' in seed) {
        this.link('stream', id, seed.streams)
        this.link('author', id, seed.authors)
      }
    }
  }

  private link(kind: keyof SessionAttribution, id: string, values?: readonly string[]): void {
    for (const ref of values ?? []) {
      const key = kind + ':' + ref
      const linked = this.byRef.get(key) ?? new Set<string>()
      linked.add(id)
      this.byRef.set(key, linked)
    }
  }

  hasAssistant(id: string): boolean { return this.roster.has(id) }

  get(id: string): Entry | undefined { return this.index.get(id) }

  list(): SessionRecord[] {
    return Array.from(this.index.values(), entry => entry.record).sort(order)
  }

  attribute(ref: SessionAttribution): string[] {
    const result = new Set<string>()
    for (const [kind, value] of Object.entries(ref)) {
      if (value) for (const id of this.byRef.get(kind + ':' + value) ?? []) result.add(id)
    }
    return [...result]
  }

  related(id: string): string[] {
    const record = this.get(id)?.record
    if (!record) return []
    const links = [
      ...(record.authors ?? []).map(author => ({ author })),
      ...(record.runIds ?? []).map(runId => ({ runId })),
    ]
    const result = new Set(links.flatMap(ref => this.attribute(ref)))
    result.delete(id)
    return [...result]
  }
}
