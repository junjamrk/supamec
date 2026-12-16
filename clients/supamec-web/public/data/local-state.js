/**
 * State that belongs to this browser, not to Core: unsent draft edits, which briefings were read,
 * the Chief conversation shown on this device, display profile and dock layout. Everything the
 * agent knows or does lives in Core; nothing here is sent anywhere except as an explicit action.
 */

const KEY = 'supamec.web.local.v1'
const MAX_CHIEF_MESSAGES = 60

const DEFAULT_PROFILE = Object.freeze({
  name: '我', title: '', role: '', rhythm: '', timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
  avatarKind: 'mono', avatarText: '我', avatarColor: '#e04f33', assistantName: 'Mec', assistantRole: '',
  assistantAvatarKind: 'asset', assistantAvatarAsset: 'supamec', pauseMemory: false, lastOrganizedAt: 0,
})

function empty() {
  return { drafts: {}, readIssues: {}, chiefReplies: [], chiefSessionId: null, profile: { ...DEFAULT_PROFILE }, dock: { order: {}, hidden: [] } }
}

function read() {
  try {
    const parsed = JSON.parse(localStorage.getItem(KEY) ?? 'null')
    if (parsed && typeof parsed === 'object') {
      const base = empty()
      return { ...base, ...parsed, profile: { ...base.profile, ...parsed.profile }, dock: { ...base.dock, ...parsed.dock } }
    }
  } catch {}
  return empty()
}

function update(change) {
  const next = change(read())
  try { localStorage.setItem(KEY, JSON.stringify(next)) } catch {}
  return next
}

export const localState = {
  read,
  setDraft: (episodeId, text) => update(s => {
    const drafts = { ...s.drafts }
    if (text == null) delete drafts[episodeId]
    else drafts[episodeId] = String(text)
    return { ...s, drafts }
  }),
  setRead: (editionId, isRead) => update(s => ({ ...s, readIssues: { ...s.readIssues, [editionId]: Boolean(isRead) } })),
  pushChief: (...messages) => update(s => ({ ...s, chiefReplies: [...s.chiefReplies, ...messages].slice(-MAX_CHIEF_MESSAGES) })),
  chiefSession: () => {
    const current = read().chiefSessionId
    if (current) return current
    const id = `web-${crypto.randomUUID()}`
    update(s => ({ ...s, chiefSessionId: id }))
    return id
  },
  setProfile: patch => update(s => ({ ...s, profile: patch === null ? { ...DEFAULT_PROFILE } : { ...s.profile, ...patch } })),
  setDockOrder: (hostId, ids) => update(s => ({ ...s, dock: { ...s.dock, order: { ...s.dock.order, [hostId]: ids } } })),
  setHidden: (runtimeId, hidden) => update(s => ({
    ...s,
    dock: { ...s.dock, hidden: hidden ? [...new Set([...s.dock.hidden, runtimeId])] : s.dock.hidden.filter(id => id !== runtimeId) },
  })),
}
