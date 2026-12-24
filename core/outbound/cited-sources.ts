import type { MemoryAttributionSourceKind } from '../knowledge/memory/attribution.ts'
import type { BrainKind } from '../knowledge/trust.ts'
import type { OutboundIntentRecord } from './intents.ts'
import type { DatabaseSync } from 'node:sqlite'

export function hasMemoryAttributionsTable(db: DatabaseSync): boolean {
  try {
    return Boolean(
      db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'memory_attributions'").get(),
    )
  } catch {
    return false
  }
}

export function collectCitedSources(
  intent: OutboundIntentRecord,
): Array<{ brain?: BrainKind; sourceKind: MemoryAttributionSourceKind; sourceId: string }> {
  const out: Array<{ brain?: BrainKind; sourceKind: MemoryAttributionSourceKind; sourceId: string }> = []
  const seen = new Set<string>()
  const pushSource = (sourceKind: MemoryAttributionSourceKind, sourceId: string, brain?: BrainKind) => {
    const clean = sourceId.trim()
    if (!clean) return
    const k = `${sourceKind}\0${clean}`
    if (seen.has(k)) return
    seen.add(k)
    out.push({ sourceKind, sourceId: clean, ...(brain ? { brain } : {}) })
  }
  if (intent.claimRevisions) {
    const ids = Array.isArray(intent.claimRevisions)
      ? intent.claimRevisions.map(s => String(s).split('@')[0] ?? '')
      : Object.keys(intent.claimRevisions)
    for (const id of ids) pushSource('claim', id)
  }
  if (intent.kbPageShas) {
    const entries = Array.isArray(intent.kbPageShas)
      ? intent.kbPageShas
      : Object.keys(intent.kbPageShas)
    for (const entry of entries) {
      const m = /^(work|private):([^:\s]+)/u.exec(String(entry))
      if (m) pushSource('page', `${m[1]}:${m[2]}`, m[1] as BrainKind)
      else pushSource('page', String(entry))
    }
  }
  for (const rev of intent.knowledgeRevisions) {
    const clean = rev.trim()
    const pageMatch = /^(work|private):([^\s@]+?)(?:@.*)?$/u.exec(clean)
    if (pageMatch) {
      pushSource('page', `${pageMatch[1]}:${pageMatch[2]}`, pageMatch[1] as BrainKind)
    } else if (clean.startsWith('clm_')) {
      pushSource('claim', clean.split('@')[0] ?? clean)
    }
  }
  return out
}
