import type { DualBrainKB } from './dual-brain.ts'
import { parseDualZonePage } from './dual-brain.ts'
import { listSpeakingStyles } from './memory-controls.ts'
import { sanitizeStylePlaybookContent } from './memory/signals.ts'
import type { Store } from '../storage/store.ts'

export interface StyleConversation {
  /** Everything a correction in this conversation may have been filed under: its session, stream and contact. */
  scopes: readonly string[]
  /** The platform or connector the conversation runs on. */
  channels: readonly string[]
}

const MAX_CHARS = 1_500
const TAG = /^\s*(?:-\s+)?(?:\(\d{4}-\d{2}-\d{2}\)\s*)?((?:\[[^\]]+\]\s*)+)/u

/** The conversation a playbook line was learned in, when it names one. */
function lineScope(line: string): string | undefined {
  const scope = /\[draft_edited:([^\]]+)\]/u.exec(line)?.[1]?.replace(/:semantic$/u, '')
    ?? /^\s*-\s+(?:\(\d{4}-\d{2}-\d{2}\)\s*)?\[([^\]|]+)\]\s+\[verbal_correction\]/u.exec(line)?.[1]
  return scope === 'global' || scope === 'owner' ? undefined : scope
}

/**
 * How the owner writes in one conversation: what they corrected there first, then the channel, then their
 * general rules. Rules learned in another conversation are left out. Whole lines only, so no rule is cut in half.
 */
export function conversationStyle(store: Store, dualBrain: DualBrainKB, owner: string, conversation: StyleConversation): string {
  const styles = listSpeakingStyles(store.rawDb, owner)
  const pick = (kind: 'session' | 'channel' | 'global', ids?: readonly string[]) =>
    styles.filter(style => style.scopeKind === kind && (!ids || ids.includes(style.scopeId))).flatMap(style => style.styleText.split('\n'))
  const raw = dualBrain.memfs.readFile('work', 'system/style-playbook.md')
  const playbook = raw ? parseDualZonePage(raw, { slug: 'system/style-playbook', brain: 'work' }).compiledTruth : ''
  const own = (line: string) => { const scope = lineScope(line); return scope !== undefined && conversation.scopes.includes(scope) }
  const playbookLines = playbook.split('\n').filter(line => line.trim() && !line.startsWith('#'))
  const edits = store.rawDb.prepare(`SELECT payload_json FROM learning_signals
    WHERE owner = ? AND kind = 'draft_edited' AND scope_key IN (SELECT value FROM json_each(?))
    ORDER BY created_at DESC, rowid DESC LIMIT 3`).all(owner, JSON.stringify(conversation.scopes))
  const observations = edits.flatMap(row => {
    const { originalLength, editedLength, originalLines, editedLines } = JSON.parse(String(row.payload_json))
    if (![originalLength, editedLength, originalLines, editedLines].every(n => Number.isSafeInteger(n) && n > 0)) return []
    if (originalLength === editedLength && originalLines === editedLines) return []
    return [`Previous owner edit here: ${originalLength} to ${editedLength} characters, ${originalLines} to ${editedLines} lines.`]
  })
  const lines = [
    ...pick('session', conversation.scopes), ...playbookLines.filter(own), ...observations,
    ...pick('channel', conversation.channels), ...pick('global'),
    ...playbookLines.filter(line => lineScope(line) === undefined),
  ]
  const seen = new Set<string>()
  let used = 0
  for (const line of sanitizeStylePlaybookContent(lines.join('\n')).split('\n')) {
    const text = line.replace(TAG, '').replace(/^\s*-\s+/u, '').trim()
    if (!text || seen.has(text) || used + text.length > MAX_CHARS) continue
    seen.add(text)
    used += text.length
  }
  return [...seen].map(text => `- ${text}`).join('\n')
}
