import { createHash } from 'node:crypto'
import { analyzeDraftEditDiff } from '../curator/style-learner.ts'

/**
 * Preference derivation over behaviour signals (evidence tier "behavior"). Pure and deterministic, so
 * the view can be rebuilt from the signal log at any time and two rebuilds over the same log agree.
 *
 * - style      from drafts the owner edited before sending (CIPHER: learn preferences from edit diffs)
 * - drafting   from what happened to drafts per contact: sent as-is, edited, rejected, or ignored
 * - attention  from promote / dismiss / mute on triage candidates, per sender and per conversation
 *
 * A draft that expired unanswered only counts as ignored if the owner was at the Mac while it was
 * pending (Gmail Priority Inbox). Preferences only rank and shape drafts; they never become rules.
 */
export const PREFERENCE_DERIVATION = 'pref-v1'

export type PreferenceKind = 'style' | 'drafting' | 'attention'
export type PreferenceSubjectKind = 'global' | 'contact' | 'sender' | 'stream'

export interface BehaviourSignal {
  signalId: string
  kind: string
  scopeKey: string | null
  brain: 'private' | 'work'
  payload: Readonly<Record<string, unknown>>
  createdAtMs: number
}

export interface DerivedPreference {
  preferenceId: string
  kind: PreferenceKind
  subjectKind: PreferenceSubjectKind
  subjectRef: string
  /** Stable key within the subject, e.g. the canonical style rule. Used to match retractions. */
  key: string
  statement: string
  /** −1 … 1: positive means prefer, negative means avoid. */
  weight: number
  support: number
  against: number
  brain: 'private' | 'work'
  evidence: readonly string[]
  firstSeenAt: number
  lastSeenAt: number
}

export type ActiveDuring = (fromMs: number, toMs: number) => boolean

const MAX_EVIDENCE = 20
const DEFAULT_PENDING_WINDOW_MS = 24 * 3_600_000

interface Tally {
  support: number
  against: number
  signals: Array<{ id: string, at: number, brain: 'private' | 'work' }>
}

function tally(map: Map<string, Tally>, key: string): Tally {
  let entry = map.get(key)
  if (!entry) {
    entry = { support: 0, against: 0, signals: [] }
    map.set(key, entry)
  }
  return entry
}

function str(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null
}

export function preferenceId(kind: PreferenceKind, subjectKind: PreferenceSubjectKind, subjectRef: string, key: string): string {
  return 'pref_' + createHash('sha256').update(`${kind}\0${subjectKind}\0${subjectRef}\0${key}`).digest('hex').slice(0, 20)
}

function finish(
  kind: PreferenceKind, subjectKind: PreferenceSubjectKind, subjectRef: string, key: string,
  statement: string, weight: number, t: Tally,
): DerivedPreference {
  const ordered = [...t.signals].sort((a, b) => a.at - b.at)
  return {
    preferenceId: preferenceId(kind, subjectKind, subjectRef, key),
    kind, subjectKind, subjectRef, key, statement,
    weight: Math.max(-1, Math.min(1, Math.round(weight * 1000) / 1000)),
    support: t.support, against: t.against,
    brain: ordered.some(s => s.brain === 'private') ? 'private' : 'work',
    evidence: ordered.slice(-MAX_EVIDENCE).map(s => s.id),
    firstSeenAt: ordered[0]?.at ?? 0,
    lastSeenAt: ordered.at(-1)?.at ?? 0,
  }
}

// ---- style ----

const STYLE_CANON: ReadonlyArray<readonly [RegExp, string, string]> = [
  [/^Condensed draft by/u, 'concise', 'Prefer concise, direct phrasing'],
  [/^Trimmed filler\/hedging phrases/u, 'no_hedging', 'Drop filler and hedging phrases'],
]

/** Canonical key and wording of a style rule, or null for rules that quote the draft's own text. */
export function canonicalStyleRule(rule: string): { key: string, statement: string } | null {
  const canon = STYLE_CANON.find(([re]) => re.test(rule))
  if (canon) return { key: canon[1], statement: canon[2] }
  if (/["“”(]/u.test(rule)) return null
  const key = rule.toLowerCase().replace(/[^a-z0-9]+/gu, '_').replace(/^_|_$/gu, '')
  return key ? { key, statement: rule } : null
}

/** Canonical, content-free style rules from one edit. */
export function canonicalStyleRules(originalText: string, editedText: string): Array<{ key: string, statement: string }> {
  const diff = analyzeDraftEditDiff(originalText, editedText)
  if (diff.isInstanceSpecificOnly) return []
  const out = new Map<string, string>()
  for (const rule of [...diff.toneTrims, ...diff.formattingShifts, ...diff.structuralPrinciples]) {
    const canon = canonicalStyleRule(rule)
    if (canon) out.set(canon.key, canon.statement)
  }
  return [...out].map(([key, statement]) => ({ key, statement }))
}

function deriveStyle(signals: readonly BehaviourSignal[]): DerivedPreference[] {
  const byRule = new Map<string, { statement: string, all: Tally, perContact: Map<string, Tally> }>()
  for (const s of signals) {
    if (s.kind !== 'draft_edited') continue
    const before = str(s.payload.originalText) ?? str(s.payload.originalBody)
    const after = str(s.payload.editedText) ?? str(s.payload.editedBody)
    if (!before || !after || before === after) continue
    const contact = str(s.payload.contactRef) ?? '_'
    for (const rule of canonicalStyleRules(before, after)) {
      let entry = byRule.get(rule.key)
      if (!entry) {
        entry = { statement: rule.statement, all: { support: 0, against: 0, signals: [] }, perContact: new Map() }
        byRule.set(rule.key, entry)
      }
      const ref = { id: s.signalId, at: s.createdAtMs, brain: s.brain }
      entry.all.support++
      entry.all.signals.push(ref)
      const c = tally(entry.perContact, contact)
      c.support++
      c.signals.push(ref)
    }
  }
  const out: DerivedPreference[] = []
  for (const [key, entry] of byRule) {
    const contacts = [...entry.perContact.keys()].filter(c => c !== '_')
    if (contacts.length >= 2 || entry.all.support >= 3) {
      out.push(finish('style', 'global', '*', key, entry.statement, entry.all.support / (entry.all.support + 2), entry.all))
      continue
    }
    for (const [contact, t] of entry.perContact) {
      if (contact === '_' || t.support < 2) continue
      out.push(finish('style', 'contact', contact, key, entry.statement, t.support / (t.support + 2), t))
    }
  }
  return out
}

// ---- drafting ----

function deriveDrafting(signals: readonly BehaviourSignal[], activeDuring: ActiveDuring): DerivedPreference[] {
  const byCell = new Map<string, Tally>()
  for (const s of signals) {
    const contact = str(s.payload.contactRef)
    if (!contact) continue
    const category = str(s.payload.category) ?? 'reply'
    const ref = { id: s.signalId, at: s.createdAtMs, brain: s.brain }
    const cell = () => tally(byCell, `${contact}\0${category}`)
    if (s.kind === 'draft_approved_unmodified') {
      const t = cell(); t.support += 1; t.signals.push(ref)
    } else if (s.kind === 'draft_edited') {
      const t = cell(); t.support += 0.5; t.signals.push(ref)
    } else if (s.kind === 'draft_rejected_explicit') {
      const t = cell(); t.against += 1; t.signals.push(ref)
    } else if (s.kind === 'draft_expired_unattended') {
      const age = typeof s.payload.ageMs === 'number' && s.payload.ageMs > 0 ? s.payload.ageMs : DEFAULT_PENDING_WINDOW_MS
      if (!activeDuring(s.createdAtMs - age, s.createdAtMs)) continue
      const t = cell(); t.against += 0.5; t.signals.push(ref)
    }
  }
  const out: DerivedPreference[] = []
  for (const [cellKey, t] of byCell) {
    if (t.signals.length < 3) continue
    const [contact, category] = cellKey.split('\0') as [string, string]
    const mean = (1 + t.support) / (2 + t.support + t.against)
    const confidence = t.signals.length / (t.signals.length + 2)
    if (mean >= 0.7) {
      out.push(finish('drafting', 'contact', contact, category, `Drafts for this contact (${category}) are usually sent`, (mean - 0.5) * 2 * confidence, t))
    } else if (mean <= 0.3) {
      out.push(finish('drafting', 'contact', contact, category, `Drafts for this contact (${category}) are usually declined or ignored`, (mean - 0.5) * 2 * confidence, t))
    }
  }
  return out
}

// ---- attention ----

const FEEDBACK_SCORE: Readonly<Record<string, number>> = { promote: 1, dismiss: -1, mute_sender: -2, mute_stream: -2, mute_template: -1 }

function deriveAttention(signals: readonly BehaviourSignal[]): DerivedPreference[] {
  const bySubject = new Map<string, Tally & { score: number }>()
  const bump = (subject: 'sender' | 'stream', ref: string, delta: number, s: BehaviourSignal) => {
    const key = `${subject}\0${ref}`
    let t = bySubject.get(key)
    if (!t) { t = { support: 0, against: 0, signals: [], score: 0 }; bySubject.set(key, t) }
    t.score += delta
    if (delta > 0) t.support++
    else t.against++
    t.signals.push({ id: s.signalId, at: s.createdAtMs, brain: s.brain })
  }
  for (const s of signals) {
    if (s.kind !== 'funnel_feedback') continue
    const action = str(s.payload.action)
    const delta = action ? FEEDBACK_SCORE[action] : undefined
    if (delta === undefined) continue
    const sender = str(s.payload.sender)
    const stream = str(s.payload.stream) ?? s.scopeKey
    if (sender && action !== 'mute_stream') bump('sender', sender, delta, s)
    if (stream && action !== 'mute_sender') bump('stream', stream, action === 'mute_stream' ? delta : delta / 2, s)
  }
  const out: DerivedPreference[] = []
  for (const [key, t] of bySubject) {
    const [subject, ref] = key.split('\0') as ['sender' | 'stream', string]
    const n = t.signals.length
    const weight = t.score / (n + 2)
    if (n < 2 || Math.abs(weight) < 0.25) continue
    const who = subject === 'sender' ? 'this sender' : 'this conversation'
    const statement = weight > 0 ? `Surface items from ${who} sooner` : `Rank items from ${who} lower`
    out.push(finish('attention', subject, ref, 'rank', statement, weight, t))
  }
  return out
}

export function derivePreferences(signals: readonly BehaviourSignal[], activeDuring: ActiveDuring): DerivedPreference[] {
  return [...deriveStyle(signals), ...deriveDrafting(signals, activeDuring), ...deriveAttention(signals)]
}
