import { createHash, randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import { ensureBrainMemoryControlsSchema } from '../storage/migrations/100-brain-memory-controls.ts'
import type { Store } from '../storage/store.ts'
import { isContentOrSlugTombstoned } from './claims-store/mutations.ts'
import type { ClaimsStore } from './claims-store.ts'
import { type DualBrainKB, normalizePageSlug } from './dual-brain.ts'
import { containsSecret } from './ingest/document.ts'
import { detectL4OrSecretLeak } from './memfs-guards.ts'
import type { BrainKind } from './trust.ts'

export interface ExternalMemoryImportInput {
  owner: string
  format: 'markdown' | 'claude' | 'chatgpt'
  payload: unknown
  targetBrain?: 'work' | 'private' | 'auto'
  allowPrivate?: boolean
  nowMs?: number
}

export interface ExternalMemoryImportResult {
  importId: string
  format: 'markdown' | 'claude' | 'chatgpt'
  importedPages: number
  importedClaims: number
  skippedDuplicates: number
  quarantinedL4: number
  slugs: string[]
}

interface ExtractedImportNote {
  title: string
  slug: string
  body: string
  contentSha256: string
  requiresPrivateL4: boolean
  claims: Array<{ subjectId: string; predicate: string; value: string }>
}

const markdownNoteEntrySchema = z.object({
  path: z.string().max(1024).optional(),
  title: z.string().max(500).optional(),
  content: z.string(),
})

const markdownPayloadSchema = z.union([
  z.string(),
  markdownNoteEntrySchema,
  z.array(markdownNoteEntrySchema),
])

const conversationEntrySchema = z.union([
  z.string(),
  z.object({
    id: z.string().optional(),
    uuid: z.string().optional(),
    title: z.string().optional(),
    name: z.string().optional(),
    content: z.string().optional(),
    memory: z.string().optional(),
    text: z.string().optional(),
    about_user_message: z.string().optional(),
    about_model_message: z.string().optional(),
    chat_messages: z.array(z.record(z.string(), z.unknown())).optional(),
    mapping: z.record(z.string(), z.unknown()).optional(),
  }).passthrough(),
])

const exportPayloadSchema = z.union([
  z.string(),
  z.array(conversationEntrySchema),
  z.object({
    memories: z.array(conversationEntrySchema).optional(),
    conversations: z.array(conversationEntrySchema).optional(),
    items: z.array(conversationEntrySchema).optional(),
  }).passthrough(),
])

function canonicalHash(text: string): string {
  return createHash('sha256').update(text.replace(/\r\n/gu, '\n').trim(), 'utf8').digest('hex')
}

function buildCollisionFreeSlug(
  prefix: string,
  title: string,
  identityHint: string,
  usedSlugs: Set<string>,
  idx: number,
): string {
  const asciiPart = title
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/gu, '-')
    .replace(/^-+|-+$/gu, '')
    .slice(0, 40)
  const baseTail = asciiPart || `note-${idx + 1}`
  const idDigest = createHash('sha256').update(identityHint, 'utf8').digest('hex').slice(0, 8)
  const primary = normalizePageSlug(`${prefix}/${baseTail}`)
  if (!usedSlugs.has(primary) && !identityHint.includes('/')) {
    usedSlugs.add(primary)
    return primary
  }
  const disambiguated = normalizePageSlug(`${prefix}/${baseTail}-${idDigest}`)
  usedSlugs.add(disambiguated)
  return disambiguated
}

function classifyFullNoteL4OrSecret(title: string, body: string, explicitSens?: unknown): boolean {
  if (typeof explicitSens === 'string' && explicitSens.trim().toLowerCase() === 'l4') return true
  const combined = `${title}\n${body}`
  return containsSecret(combined) || detectL4OrSecretLeak(combined).leaked
}

function splitLongNoteParts(note: {
  title: string
  baseSlug: string
  body: string
  requiresPrivateL4: boolean
  usedSlugs: Set<string>
  claims: Array<{ subjectId: string; predicate: string; value: string }>
}): ExtractedImportNote[] {
  const MAX_PART_CHARS = 16_000
  const normalizedBody = note.body.replace(/\r\n/gu, '\n').trim()
  if (normalizedBody.length <= MAX_PART_CHARS) {
    return [{
      title: note.title,
      slug: note.baseSlug,
      body: normalizedBody,
      contentSha256: canonicalHash(normalizedBody),
      requiresPrivateL4: note.requiresPrivateL4,
      claims: note.claims,
    }]
  }
  const parts: ExtractedImportNote[] = []
  let offset = 0
  let partIdx = 1
  while (offset < normalizedBody.length) {
    let end = Math.min(normalizedBody.length, offset + MAX_PART_CHARS)
    if (end < normalizedBody.length) {
      const nl = normalizedBody.lastIndexOf('\n', end)
      if (nl > offset + 2_000) end = nl
    }
    const slice = normalizedBody.slice(offset, end).trim()
    if (slice) {
      let partSlug = normalizePageSlug(`${note.baseSlug}-part-${partIdx}`)
      let suffix = 2
      while (note.usedSlugs.has(partSlug)) {
        partSlug = normalizePageSlug(`${note.baseSlug}-part-${partIdx}-${suffix}`)
        suffix += 1
      }
      note.usedSlugs.add(partSlug)
      parts.push({
        title: `${note.title} (Part ${partIdx})`,
        slug: partSlug,
        body: slice,
        contentSha256: canonicalHash(slice),
        requiresPrivateL4: note.requiresPrivateL4,
        claims: partIdx === 1 ? note.claims : [],
      })
      partIdx += 1
    }
    offset = end
  }
  return parts
}

function extractChatMessagesSummary(rec: Record<string, unknown>): string {
  const lines: string[] = []
  if (Array.isArray(rec.chat_messages)) {
    for (const msg of rec.chat_messages.slice(0, 24)) {
      if (!msg || typeof msg !== 'object') continue
      const m = msg as Record<string, unknown>
      const sender = typeof m.sender === 'string' ? m.sender : (typeof m.role === 'string' ? m.role : 'message')
      const txt = typeof m.text === 'string' ? m.text.trim() : ''
      if (txt) lines.push(`- **${sender}**: ${txt.slice(0, 600)}`)
    }
  } else if (rec.mapping && typeof rec.mapping === 'object') {
    for (const node of Object.values(rec.mapping as Record<string, unknown>).slice(0, 32)) {
      if (!node || typeof node !== 'object') continue
      const message = (node as { message?: unknown }).message
      if (!message || typeof message !== 'object') continue
      const m = message as { author?: { role?: unknown }; content?: { parts?: unknown } }
      const role = typeof m.author?.role === 'string' ? m.author.role : 'message'
      if (role === 'system') continue
      const parts = Array.isArray(m.content?.parts) ? m.content.parts.filter((p): p is string => typeof p === 'string') : []
      const joined = parts.join('\n').trim()
      if (joined) lines.push(`- **${role}**: ${joined.slice(0, 600)}`)
    }
  }
  return lines.join('\n').trim()
}

export function parseExternalMemoryPayload(
  format: 'markdown' | 'claude' | 'chatgpt',
  payload: unknown,
): ExtractedImportNote[] {
  const notes: ExtractedImportNote[] = []
  const usedSlugs = new Set<string>()

  if (format === 'markdown') {
    const parsed = markdownPayloadSchema.safeParse(payload)
    if (!parsed.success) throw new Error('Invalid markdown import payload')
    const items = typeof parsed.data === 'string'
      ? [{ content: parsed.data }]
      : Array.isArray(parsed.data)
        ? parsed.data
        : [parsed.data]

    for (let i = 0; i < items.length; i += 1) {
      const item = items[i]!
      const body = item.content.trim()
      if (!body) continue
      const heading = /^#\s+(.+)$/mu.exec(body)?.[1]?.trim()
      const title = (item.title ?? heading ?? item.path?.split('/').at(-1)?.replace(/\.md$/iu, '') ?? `Imported Note ${i + 1}`).trim()
      const identityHint = item.path?.trim() || `${title}:${canonicalHash(body).slice(0, 12)}`
      const baseSlug = buildCollisionFreeSlug('imports/markdown', title, identityHint, usedSlugs, i)
      const requiresPrivateL4 = classifyFullNoteL4OrSecret(title, body, (item as { sensitivity?: unknown }).sensitivity)
      notes.push(...splitLongNoteParts({ title, baseSlug, body, requiresPrivateL4, usedSlugs, claims: [] }))
    }
    return notes
  }

  const parsedJson = typeof payload === 'string'
    ? (() => { try { return JSON.parse(payload) as unknown } catch { return [payload] } })()
    : payload
  const validated = exportPayloadSchema.safeParse(parsedJson)
  if (!validated.success) throw new Error(`Invalid ${format} import payload`)

  const rawArray: unknown[] = Array.isArray(validated.data)
    ? validated.data
    : (typeof validated.data === 'string'
        ? [validated.data]
        : (validated.data.memories ?? validated.data.conversations ?? validated.data.items ?? [validated.data]))

  for (let i = 0; i < rawArray.length; i += 1) {
    const entry = rawArray[i]
    if (typeof entry === 'string' && entry.trim()) {
      const body = entry.trim()
      const title = `${format === 'claude' ? 'Claude' : 'ChatGPT'} Memory ${i + 1}`
      const baseSlug = buildCollisionFreeSlug(`imports/${format}`, title, canonicalHash(body), usedSlugs, i)
      const requiresPrivateL4 = classifyFullNoteL4OrSecret(title, body)
      notes.push(...splitLongNoteParts({
        title,
        baseSlug,
        body,
        requiresPrivateL4,
        usedSlugs,
        claims: [{ subjectId: 'owner', predicate: 'preference', value: body.slice(0, 400) }],
      }))
      continue
    }
    if (!entry || typeof entry !== 'object') continue
    const rec = entry as Record<string, unknown>

    const aboutUser = typeof rec.about_user_message === 'string' ? rec.about_user_message.trim() : ''
    const aboutModel = typeof rec.about_model_message === 'string' ? rec.about_model_message.trim() : ''
    const directText = typeof rec.content === 'string'
      ? rec.content.trim()
      : typeof rec.memory === 'string'
        ? rec.memory.trim()
        : typeof rec.text === 'string'
          ? rec.text.trim()
          : [aboutUser, aboutModel].filter(Boolean).join('\n\n')
    const body = directText || extractChatMessagesSummary(rec)
    if (!body) continue

    const title = (
      (typeof rec.title === 'string' && rec.title.trim())
      || (typeof rec.name === 'string' && rec.name.trim())
      || `${format === 'claude' ? 'Claude' : 'ChatGPT'} Entry ${i + 1}`
    )
    const explicitId = (typeof rec.uuid === 'string' && rec.uuid.trim())
      || (typeof rec.id === 'string' && rec.id.trim())
      || `${title}:${canonicalHash(body).slice(0, 12)}`
    const baseSlug = buildCollisionFreeSlug(`imports/${format}`, title, explicitId, usedSlugs, i)
    const requiresPrivateL4 = classifyFullNoteL4OrSecret(title, body, rec.sensitivity)
    const claims: Array<{ subjectId: string; predicate: string; value: string }> = []
    if (directText && directText.length <= 400) {
      claims.push({ subjectId: 'owner', predicate: 'preference', value: directText })
    }
    notes.push(...splitLongNoteParts({ title, baseSlug, body, requiresPrivateL4, usedSlugs, claims }))
  }
  return notes
}

export async function importExternalMemories(params: {
  store?: Store
  db: DatabaseSync
  claims: ClaimsStore
  dualBrain: DualBrainKB
  onGraphDirty: (brain?: BrainKind) => void
  input: ExternalMemoryImportInput
}): Promise<ExternalMemoryImportResult> {
  const { db, claims, dualBrain, input } = params
  if (params.store?.knowledgeJournal.isMemoryPaused(input.owner).paused) {
    throw new Error('Memory is paused by owner')
  }
  ensureBrainMemoryControlsSchema(db)
  const now = input.nowMs ?? Date.now()
  const nowIso = new Date(now).toISOString()
  const targetMode = input.targetBrain ?? 'auto'
  const notes = parseExternalMemoryPayload(input.format, input.payload)

  let importedPages = 0
  let importedClaims = 0
  let skippedDuplicates = 0
  let quarantinedL4 = 0
  const slugs: string[] = []

  for (const note of notes) {
    const hasSecretOrL4 = note.requiresPrivateL4 || containsSecret(note.body) || detectL4OrSecretLeak(note.body).leaked
    let brain: BrainKind = targetMode === 'private' ? 'private' : 'work'
    if (hasSecretOrL4) {
      if (targetMode === 'work' || input.allowPrivate === false) {
        quarantinedL4 += 1
        continue
      }
      brain = 'private'
      quarantinedL4 += 1
    }

    if (isContentOrSlugTombstoned(db, input.owner, brain, { slug: note.slug, text: `${note.title}\n${note.body}`, nowIso })) {
      skippedDuplicates += 1
      continue
    }

    let finalSlug = note.slug
    let existing = dualBrain.readPage(brain, finalSlug, 'owner')
    if (
      existing && (
        existing.frontmatter.import_sha256 === note.contentSha256
        || canonicalHash(existing.compiledTruth) === note.contentSha256
      )
    ) {
      skippedDuplicates += 1
      continue
    }
    let collisionIdx = 1
    while (existing) {
      const suffix = collisionIdx === 1 ? note.contentSha256.slice(0, 8) : `${note.contentSha256.slice(0, 8)}-${collisionIdx}`
      finalSlug = normalizePageSlug(`${note.slug}-${suffix}`)
      existing = dualBrain.readPage(brain, finalSlug, 'owner')
      if (
        existing && (
          existing.frontmatter.import_sha256 === note.contentSha256
          || canonicalHash(existing.compiledTruth) === note.contentSha256
        )
      ) {
        break
      }
      collisionIdx += 1
    }
    if (
      existing && (
        existing.frontmatter.import_sha256 === note.contentSha256
        || canonicalHash(existing.compiledTruth) === note.contentSha256
      )
    ) {
      skippedDuplicates += 1
      continue
    }

    await dualBrain.writePage({
      brain,
      slug: finalSlug,
      title: note.title,
      compiledTruth: note.body,
      trustTag: 'owner_verified',
      sensitivity: brain === 'private' ? 'l4' : 'normal',
      sourceRef: `import:${input.format}:${finalSlug}`,
      caller: 'owner',
      extraFrontmatter: { import_sha256: note.contentSha256 },
      commitMessage: `kb(${brain}): import ${input.format} memory ${finalSlug}`,
      nowMs: now,
    })
    importedPages += 1
    slugs.push(`${brain}:${finalSlug}`)

    for (const cl of note.claims) {
      if (brain === 'work' && (containsSecret(cl.value) || detectL4OrSecretLeak(cl.value).leaked)) continue
      if (isContentOrSlugTombstoned(db, input.owner, brain, { slug: finalSlug, text: cl.value, nowIso })) continue
      const rec = claims.reconcileClaim({
        owner: input.owner,
        brain,
        subjectId: cl.subjectId,
        predicate: cl.predicate,
        value: cl.value,
        trustTag: 'owner_verified',
        sensitivity: brain === 'private' ? 'l4' : 'normal',
        occurredAt: nowIso,
        recordedAt: nowIso,
        sourceRef: `import:${input.format}:${finalSlug}`,
      })
      if (rec.claim && rec.action !== 'NOOP') importedClaims += 1
    }
  }
  await dualBrain.flushBrainWrites()

  const importId = `imp_${randomUUID().replace(/-/g, '').slice(0, 16)}`
  db.prepare(`
    INSERT INTO memory_import_jobs(
      import_id, owner, source_format, target_brain,
      imported_pages, imported_claims, skipped_duplicates, quarantined_l4,
      summary_json, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    importId,
    input.owner,
    input.format,
    targetMode,
    importedPages,
    importedClaims,
    skippedDuplicates,
    quarantinedL4,
    JSON.stringify({ slugs }),
    now,
  )

  params.onGraphDirty()
  return {
    importId,
    format: input.format,
    importedPages,
    importedClaims,
    skippedDuplicates,
    quarantinedL4,
    slugs,
  }
}
