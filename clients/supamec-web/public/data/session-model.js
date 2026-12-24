import { catalogCopy, isEn, t } from '../i18n.js'
import { levels } from '../session-view.js'
import { PICTURES } from './pictures.js'

// Core labels a source with its account's display name, or else the platform's English name (core/sessions/streams.ts).
// The platform name is shown in the viewer's language; a display name is shown as given.
function sourceLabel(source) {
  const key = 'source_platform_' + source.id
  return source.label.toLowerCase() === source.id && t(key) !== key ? t(key) : source.label
}

/**
 * Core's derived avatar for a person or group session (sessions[].avatar), as the options avatarHtml draws:
 * { kind: 'monogram', text, color } or { kind: 'image', asset } with asset a picture name. Null when Core sent none.
 */
export function sessionAvatar(record) {
  const avatar = record?.avatar
  if (avatar?.kind === 'monogram' && typeof avatar.text === 'string' && avatar.text && /^#[0-9a-f]{6}$/i.test(avatar.color)) {
    return { monogram: avatar.text, label: record.title, color: avatar.color }
  }
  // A picture the clients do not ship is drawn as that program's CLI mark (the dock's own icon), never requested.
  if (avatar?.kind === 'image' && /^[a-z0-9-]+$/.test(avatar.asset ?? '')) {
    return PICTURES.has(avatar.asset) ? { img: avatar.asset, label: record.title } : { cli: avatar.asset, label: record.title }
  }
  return null
}

export function indexSessions(records) {
  const streams = new Map()
  const people = new Map()
  const episodes = new Map()
  for (const record of records) {
    if (record.kind === 'person') {
      for (const author of record.authors ?? []) people.set(author, record)
    }
    if (!['person', 'group', 'connection'].includes(record.kind)) continue
    for (const stream of record.streams ?? []) streams.set(stream, record)
    for (const id of record.episodeIds ?? []) episodes.set(id, record)
  }
  return { records, streams, people, episodes }
}

export function sessionFor(item, index) {
  const refs = Object.keys(item.sourceNames ?? {})
  const channels = [...(item.streams ?? []), ...[item.entityKey, ...refs].filter(ref => ref?.includes('/conversation/'))]
  for (const ref of channels) {
    const record = index.streams.get(ref)
    if (record) return record
  }
  const linked = index.episodes.get(item.id)
  if (linked || channels.length) return linked
  const people = new Set(refs.filter(ref => ref !== item.owner).map(ref => index.people.get(ref)).filter(Boolean))
  if (people.size === 1) return people.values().next().value
}

export function sessionRows(index, desk, runtime) {
  const byRoom = Map.groupBy(desk.episodes.filter(e => e.status === 'pending'), e => e.roomId)
  const byRun = Map.groupBy(runtime.sessions, s => s.runId)
  const byId = new Map(desk.episodes.flatMap(e => [e.id, ...e.memberIds].map(id => [id, e])))
  return index.records.map(record => {
    const row = {
      ...record, name: record.title, sub: record.subtitle, count: record.attentionCount,
      sourceId: record.source?.id,
      source: [record.source ? sourceLabel(record.source) : record.packId ?? '', record.kind === 'group' && Number.isInteger(record.memberCount)
        ? t(record.memberCount === 1 ? 'session_member_one' : 'session_members', { n: record.memberCount }) : ''].filter(Boolean).join(' · '),
      avatar: sessionAvatar(record),
      sessionLevel: record.level == null ? null : levels.indexOf(record.level),
    }
    if (record.kind === 'worktree') {
      row.repository = record.parent
      row.glyph = 'code'
      row.executions = (record.runIds ?? []).flatMap(id => byRun.get(id) ?? [])
      return row
    }
    if (record.kind === 'connection') row.glyph = 'git'
    if (record.kind === 'app') {
      row.glyph = 'chart'
      row.name = catalogCopy(record.title)
      row.sub = record.stopped ? t('app_stopped_' + record.stopped) : catalogCopy(record.subtitle)
    }
    if (record.kind === 'group') {
      const people = new Set(record.authors?.map(ref => index.people.get(ref)).filter(Boolean))
      row.people = [...people].map(person => ({ id: person.id, title: person.title }))
    }
    if (record.kind === 'person' || record.kind === 'group' || record.kind === 'connection') {
      const task = byRoom.get(record.id)?.[0] ?? record.episodeIds?.map(id => byId.get(id))
        .find(ep => ep?.status === 'pending' && !ep.roomId)
      if (task) {
        row.episodeId = task.id
        row.draftVersion = task.draftVersion
        row.sub ||= task.title
        if (task.replyStatusKey) row.replyStatusKey = task.replyStatusKey
        else if (record.kind !== 'connection' && record.streams?.includes(task.originStream)) {
          row.draft = {
            title: task.title, text: task.customDraft ?? task.draftParts?.map(x => x.text).join(''),
            sources: new Set(task.members.flatMap(m => m.evidence.filter(e => e.kind === 'event').map(e => e.ref))).size,
          }
        }
      }
    }
    return row
  })
}

export function detailView({ session, messages, related, cwd, delivery, person, replyRevision, reading }) {
  const locale = isEn() ? 'en-US' : 'zh-CN'
  const clock = new Intl.DateTimeFormat(locale, { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false })
  const today = new Intl.DateTimeFormat(locale, { hour: '2-digit', minute: '2-digit', hour12: false })
  const sameDay = at => new Date(at).toDateString() === new Date().toDateString()
  return {
    ...(person && { card: {
      ...person,
      relationship: t('person_activity', person),
      evidence: person.evidence.map(row => ({ ...row, time: clock.format(row.at) })),
    } }),
    ...(delivery && {
      delivery, episodeId: undefined,
      undo: delivery.undo && { ...delivery.undo, text: delivery.text },
      draft: delivery.undo || delivery.channel === 'suggest' ? undefined : { text: delivery.text, title: t('conv_draft') },
      suggestion: delivery.channel === 'suggest' ? { title: t('conv_draft'), desc: delivery.text } : undefined,
    }),
    // Core's own sentence names the message; the other reasons are worded here.
    readingNotices: (reading ?? []).map(({ code, count, until, text }) => text
      ?? t('conv_reading_' + code, { n: count, time: until ? (sameDay(until) ? today : clock).format(until) : '' })),
    askReasons: delivery?.reasons ?? [],
    cwd, replyRevision, canDeliver: session?.canDeliver === true, related: related.map(id => ({ id })),
    messages: messages.map(m => ({
      ...m, mine: m.isSelf, sender: m.isSelf ? t('conv_you') : m.name || m.author, time: (sameDay(m.at) ? today : clock).format(m.at),
    })),
  }
}
