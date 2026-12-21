import { t } from '../i18n.js'

const paired = new Map()

const DEFAULT_PROFILE = Object.freeze({
  name: '', title: '', role: '', rhythm: '', timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
  avatarKind: 'mono', avatarText: '', avatarColor: '#e04f33', assistantName: 'Mec', assistantRole: '',
  assistantAvatarKind: 'asset', assistantAvatarAsset: 'supamec', pauseMemory: false, lastOrganizedAt: 0,
})

function empty() {
  return { drafts: {}, readIssues: {}, profile: { ...DEFAULT_PROFILE }, dock: { order: {}, hidden: [] } }
}

export function localState(owner, mode) {
  const key = owner && mode === 'local' ? 'supamec.web.local.v2.' + encodeURIComponent(owner) : null

  function read() {
    if (!owner) return empty()
    if (!key) return paired.get(owner) ?? empty()
    try {
      const parsed = JSON.parse(localStorage.getItem(key))
      if (parsed) {
        const base = empty()
        return {
          drafts: parsed.drafts ?? {}, readIssues: parsed.readIssues ?? {},
          profile: { ...base.profile, ...parsed.profile }, dock: { ...base.dock, ...parsed.dock },
        }
      }
    } catch {}
    return empty()
  }

  function update(change) {
    if (!owner) throw Error(t('session_locked'))
    const next = change(read())
    if (!key) return paired.set(owner, next)
    try { localStorage.setItem(key, JSON.stringify(next)) }
    catch { throw Error(t('profile_storage_error')) }
  }

  return {
    read,
    setDraft: (episodeId, version, text) => update(s => {
      const drafts = { ...s.drafts }
      if (text == null) delete drafts[episodeId]
      else drafts[episodeId] = { version, text: String(text) }
      return { ...s, drafts }
    }),
    setRead: (editionId, isRead) => update(s => ({ ...s, readIssues: { ...s.readIssues, [editionId]: Boolean(isRead) } })),
    setProfile: patch => update(s => ({ ...s, profile: patch === null ? { ...DEFAULT_PROFILE } : { ...s.profile, ...patch } })),
    setDockCollapsed: collapsed => update(s => ({ ...s, dock: { ...s.dock, collapsed } })),
    setDockOrder: (hostId, ids) => update(s => ({ ...s, dock: { ...s.dock, order: { ...s.dock.order, [hostId]: ids } } })),
    setHidden: (runtimeId, hidden) => update(s => ({
      ...s,
      dock: { ...s.dock, hidden: hidden ? [...new Set([...s.dock.hidden, runtimeId])] : s.dock.hidden.filter(id => id !== runtimeId) },
    })),
  }
}
