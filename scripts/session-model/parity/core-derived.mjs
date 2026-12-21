// What Core derives on its own for every session, filled in where the recorded answers predate it. Uses Core's
// function (core/sessions/avatar.ts), so a session the prototype gives no content for shows exactly Core's value.
import { sessionAvatar } from '../../../core/sessions/avatar.ts'

// Core keys a person by the account-qualified participant and a group by the conversation (core/sessions/streams.ts).
const identity = s => s.kind === 'person' ? s.authors?.[0] : s.kind === 'group' ? s.streams?.[0] : undefined

export function coreDerived(r) {
  const specs = new Map(r['/api/harness/specs'].specs.map(spec => [spec.specId, spec]))
  const fill = s => {
    if (s.avatar) return
    const ref = identity(s)
    s.avatar = sessionAvatar({ id: s.id, kind: s.kind, title: s.title, key: ref ? [ref] : [], avatar: specs.get(s.specId)?.avatar })
  }
  for (const s of r['/api/sessions'].sessions) fill(s)
  for (const [key, value] of Object.entries(r)) if (key.startsWith('/api/sessions/') && value?.session) fill(value.session)
}
