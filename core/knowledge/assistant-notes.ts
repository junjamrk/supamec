import { noteDocument } from './document-source.ts'
import { detectL4OrSecretLeak } from './memfs-guards.ts'
import { scopeKey } from './scope.ts'
import type { IndexedFile } from './scoped-documents.ts'
import type { SensitivityLevel } from './trust.ts'

/** A memory write that did not come from the owner. It becomes the writing assistant's own note. */
export interface AssistantNoteInput {
  owner: string
  /** The spec of the verified session that wrote it, never a model argument. */
  specId: string
  /** The most sensitive material the writing session may read. */
  writerClearance: SensitivityLevel
  section: 'memory' | 'fact'
  project?: string
  key: string
  value: string
  at: number
}

export type NoteRefusal = 'writer_clearance' | 'sensitive_content'

export class NoteRefusedError extends Error {
  readonly reason: NoteRefusal
  constructor(reason: NoteRefusal) {
    super('Note refused: ' + reason)
    this.reason = reason
  }
}

/**
 * One note per section, project and key, so writing the same key again replaces the note.
 * Every later run of the assistant reads its notes at normal sensitivity, including runs on a
 * third-party model, so only a session that reads nothing more sensitive may write one, and a secret is refused by its shape.
 */
export function assistantNoteDocument(input: AssistantNoteInput): IndexedFile {
  const { writerClearance, section, project, key, value } = input
  if (writerClearance !== 'normal') throw new NoteRefusedError('writer_clearance')
  if (detectL4OrSecretLeak([project, key, value].join('\0')).leaked) throw new NoteRefusedError('sensitive_content')
  const subject = project?.trim() || 'global'
  const path = 'notes/' + scopeKey(JSON.stringify([section, subject, key])) + '.md'
  const lines = [key, '', value]
  if (subject !== 'global') lines.push('', 'Project: ' + subject)
  return noteDocument(lines.join('\n'), path)
}
