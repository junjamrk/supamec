import type { DualBrainKB } from './dual-brain.ts'
import { scopePrefix } from './scope.ts'
import { removeDocument } from './scoped-documents.ts'
import type { BrainKind, SensitivityLevel, TrustTag } from './trust.ts'

/**
 * Takes every line that states a forgotten fact out of the pages of one brain, and deletes a page that has nothing
 * else to say. Files the owner added and assistants' notes are not pages and stay as they are.
 */
export async function redactPages(input: {
  dualBrain: DualBrainKB
  brain: BrainKind
  /** Whether a lower-cased line states the fact. */
  states: (line: string) => boolean
  /** Also delete a page whose name or title states it. */
  byName?: boolean
  nowMs: number
}): Promise<string[]> {
  const { dualBrain, brain, nowMs } = input
  const states = (text: string) => input.states(text.toLowerCase())
  const without = (text: string) => text.split(/\r?\n/u).filter(line => !states(line)).join('\n').trim()
  const docs = dualBrain.adapterFor(brain).getDatabase().prepare(`
    SELECT slug, title, compiled_truth, trust_tag, sensitivity, source_ref
    FROM kb_docs
    WHERE NOT (slug GLOB 'documents/*' OR slug GLOB 'scoped/*')
  `).all() as Array<{ slug: string; title: string; compiled_truth: string; trust_tag: string; sensitivity: string; source_ref: string }>
  const changed: string[] = []
  const remove = async (slug: string, message: string) => {
    if (await dualBrain.deletePage(brain, slug, `kb(${brain}): ${message} ${slug}`)) changed.push(slug)
  }
  for (const doc of docs) {
    const page = dualBrain.readPage(brain, doc.slug, 'owner')
    const truth = page?.compiledTruth ?? doc.compiled_truth ?? ''
    const timeline = page?.timeline ?? ''
    const frontmatter = page?.frontmatter ?? {}
    if (input.byName && (states(doc.slug) || states(doc.title))) {
      await remove(doc.slug, 'cascading forget')
      continue
    }
    const nextTruth = without(truth)
    const nextTimeline = without(timeline)
    if (nextTruth === truth.trim() && nextTimeline === timeline.trim() && !states(JSON.stringify(frontmatter))) continue
    if (!nextTruth && !nextTimeline) {
      await remove(doc.slug, 'cascading forget empty')
      continue
    }
    const keptFrontmatter: Record<string, string> = {}
    for (const [key, value] of Object.entries(frontmatter)) {
      if (key === 'queries' || key === 'aliases') {
        const terms = String(value).split(',').map(term => term.trim()).filter(term => term && !states(term))
        if (terms.length > 0) keptFrontmatter[key] = terms.join(', ')
      } else if (!states(String(value))) keptFrontmatter[key] = String(value)
    }
    changed.push(doc.slug)
    await dualBrain.writePage({
      brain,
      slug: doc.slug,
      title: doc.title,
      compiledTruth: nextTruth || '_Redacted by owner forget._',
      timelineEntry: nextTimeline,
      appendTimeline: false,
      clearTimeline: !nextTimeline,
      replaceMetadata: true,
      wikilinks: (page?.wikilinks ?? []).filter(link => !states(link)),
      trustTag: (page?.trustTag ?? doc.trust_tag) as TrustTag,
      sensitivity: (page?.sensitivity ?? doc.sensitivity) as SensitivityLevel,
      sourceRef: page?.sourceRef ?? doc.source_ref,
      extraFrontmatter: keptFrontmatter,
      caller: 'owner',
      commitMessage: `kb(${brain}): redact forgotten fact from ${doc.slug}`,
      nowMs,
    })
  }
  return changed
}

/** Drops the notes in which an assistant wrote the fact down for itself. */
export function removeNotesStating(dualBrain: DualBrainKB, owner: string, specIds: readonly string[], states: (text: string) => boolean): void {
  const index = dualBrain.workAdapter
  const db = index.getDatabase()
  for (const specId of specIds) {
    const prefix = scopePrefix(owner, { kind: 'assistant', specId })
    const rows = db.prepare('SELECT slug, title, compiled_truth FROM kb_docs WHERE slug GLOB ?').all(`${prefix}*`)
    const ids = new Set(rows.filter(row => states(`${String(row.title)}\n${String(row.compiled_truth)}`.toLowerCase()))
      .map(row => String(row.slug).slice(prefix.length).split('/')[0]!))
    for (const id of ids) removeDocument(index, owner, { kind: 'assistant', specId }, id)
  }
}
