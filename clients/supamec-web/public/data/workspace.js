import { homeReadingMode } from '../reading-session.js'
import { t, isEn } from '../i18n.js'
import { levels, scopeName } from '../session-view.js'
import { settingsData } from '../settings-ui.js'
import { sessionFor, sessionRows } from './session-model.js'

// An ACP agent is named by its program when Core has one for it (`acp:opencode` → OpenCode).
function programLabel(runtimeId, programs) {
  const acp = /^acp:(.+)$/.exec(runtimeId ?? '')
  return acp ? programs.find(p => p.id === acp[1])?.label ?? acp[1] : null
}

function programName(runtimeId, programs, providers) {
  if (runtimeId?.startsWith('provider:')) return providers?.find(item => item.id === runtimeId.slice(9))?.name || t('settings_provider')
  if (runtimeId === 'internal') return t('setup_program_internal')
  const label = programLabel(runtimeId, programs)
  return label ? t('setup_program_acp', { name: label }) : runtimeId
}

// The spec's model is one the owner bound; without one the program decides, and the built-in loop uses the main model.
function modelName(spec) {
  if (spec.model) return t('setup_model_bound', { model: spec.model })
  return t(spec.runtimeId === 'internal' ? 'setup_main_model' : 'setup_default_model')
}

// The skills a spec may use, counted by where they live (07 §16.3). Without the catalog, their names.
function skillSummary(names = [], catalog) {
  if (!catalog) return names.join(' · ') || t('setup_empty')
  const enabled = catalog.filter(skill => names.includes(skill.name))
  if (enabled.length && enabled.length === catalog.length) return t('setup_skills_all', { n: catalog.length })
  const count = (...sources) => enabled.filter(skill => sources.includes(skill.source)).length
  const shared = count('shared', 'learned', 'builtin'), own = count('cli'), packs = count('pack')
  return [
    shared && t('setup_skills_shared', { n: shared }), own && t('setup_skills_own', { n: own }),
    count('workspace') && t('setup_skills_repo'), packs && t('setup_skills_pack', { n: packs }),
  ].filter(Boolean).join(' · ') || t('setup_empty')
}

function setup(spec, programs, catalog, providers) {
  const index = levels.indexOf(spec.autonomy)
  return {
    id: spec.specId, name: spec.name, program: programName(spec.runtimeId, programs, providers), model: modelName(spec),
    brief: spec.systemPrompt, description: spec.description ?? '',
    workspacePermission: spec.workspacePermission ?? 'read_only',
    budget: spec.budget ?? { maxTurns: 12, maxTokens: 160000, timeoutMs: 120000 },
    skills: skillSummary(spec.skills, catalog), scope: spec.memoryScope ?? 'work',
    level: index < 0 ? null : index, spec,
  }
}

const DAY_MS = 86_400_000
const HOME = /^\/(?:Users|home)\/[^/]+(?=\/)/u

/** Where a skill was found and who reads it: a skill folder sits two levels under the root that was scanned. */
function skillRow(skill, assistants, sessions, programOf) {
  const root = skill.path.split('/').slice(0, -2).join('/')
  const repo = root.split('/').slice(-3)
  const pack = sessions.find(s => s.kind === 'app' && s.packId === skill.sourceId)?.name || skill.sourceId
  const granted = assistants.filter(a => skill.enabledFor.includes(a.specId))
  const who = skill.source === 'workspace' ? t('brain_who_code', { repo: repo[0] })
    : skill.source === 'pack' ? t('brain_who_session', { name: pack })
    : granted.length && granted.length === assistants.length ? t('brain_everyone')
      : granted.map(a => programOf(a.specId) ? t('brain_who_program', { name: a.name, program: programOf(a.specId) }) : a.name).join(' · ')
  const where = skill.source === 'workspace' ? repo.join('/')
    : skill.source === 'pack' ? t('brain_pack_where', { name: pack })
    : skill.source === 'builtin' ? t('skill_builtin') : root.replace(HOME, '~')
  return {
    ...skill, src: ({ workspace: 'repo', builtin: 'shared' })[skill.source] ?? skill.source,
    desc: skill.description, where, who,
  }
}

function brainView(memory, setups, pages, people, known, learning, preferences, sessions, chiefSpecId) {
  const timeline = learning.items ?? []
  const day = at => new Date(at).toLocaleDateString(isEn() ? 'en-US' : 'zh-CN')
  const contacts = [
    ...people.map(row => ({
      sessionId: row.sessionId, title: row.title, scope: row.source, desc: t('person_activity', row), meta: day(row.lastAt),
    })),
    ...known.map(row => ({ slug: row.slug, title: row.title, desc: row.facts, meta: day(row.updatedAt) })),
  ]
  const brainId = sessions.find(row => row.kind === 'brain')?.id
  const repos = new Set(sessions.filter(row => row.kind === 'worktree').map(row => row.id))
  const documents = pages.map(({ sessionId, sessionTitle, page }) => sessionId === brainId
    ? { pageId: page.id, sessionId: null, title: page.title, scope: t('brain_all_sessions'), meta: t('brain_indexed', { n: page.parts }) }
    : {
      pageId: page.id, sessionId, title: page.title, scope: repos.has(sessionId) ? t('brain_codebase') : sessionTitle,
      desc: page.path, meta: t('brain_indexed', { n: page.parts }),
    })
  const identity = memory.find(x => x.record.section === 'user' && x.record.key === 'identity')
  const preferenceRows = (preferences.preferences ?? []).filter(p => !p.retractedAt).map(pref => ({
    preferenceId: pref.preferenceId, title: pref.statement, kind: t('pref_kind_' + pref.kind),
    meta: t('pref_origin_' + pref.kind, { n: pref.evidence.length }),
  }))
  const asCard = x => ({
    id: x.id, title: x.text, kind: t('memory_section_' + x.record.section),
    meta: x.source?.startsWith('private:system/') ? t('memory_private') : x.source,
  })
  return {
    summary: {
      tidied: timeline.filter(r => r.kind === 'dream' && r.state === 'applied' && Date.now() - r.at < DAY_MS)
        .reduce((n, r) => n + (r.pagesUpdated ?? 0), 0),
      about: memory.length + preferenceRows.length, pages: documents.length + contacts.length,
      candidates: timeline.filter(r => r.state === 'candidate' && r.kind === 'skill').length },
    readers: Object.entries(setups).sort(([a], [b]) => (b === chiefSpecId) - (a === chiefSpecId)).map(([id, s]) => ({ id, scope: scopeName(s.scope) })),
    you: {
      identity: identity?.text ?? '', identityId: identity?.id,
      learned: [...preferenceRows, ...memory.filter(x => x.record.section === 'soul').map(asCard)],
      told: memory.filter(x => x !== identity && x.record.section !== 'soul').map(asCard),
    },
    knowledge: {
      people: contacts, projects: documents.filter(row => row.sessionId),
      materials: documents.filter(row => !row.sessionId),
    },
    learning: { items: timeline, cursor: learning.nextCursor },
  }
}

export async function buildWorkspace({ core, connection, runtime, me, desk, specs, raw }) {
  const failed = {}
  if (raw.memoryAvailable === false) failed.memory = true
  if (raw.pagesAvailable === false) failed.knowledge = true
  const read = (resource, section) => {
    if (connection.mode !== 'local') return {}
    return core.get('/api/' + resource).catch(() => {
      if (section) failed[section] = true
      return {}
    })
  }
  const [packs, providers, policy, mcp, skillCatalog, learning, preferences, setupState, limits] = await Promise.all([
    read('packs'), read('models/providers'), read('policy/autonomy'), read('mcp/servers'),
    read('skills', 'skills'), read('learning/feed', 'learning'), read('preferences', 'preferences'),
    read('setup'), read('models/reading/limits'),
  ])
  const chief = raw.sessions.records.find(row => row.kind === 'superagent')
  const assistantIds = new Set(raw.sessions.records.filter(row => row.kind === 'assistant').map(row => row.specId))
  const assistantSpecs = specs.filter(s => s.specId === chief?.specId || (s.enabled && assistantIds.has(s.specId)))
  const setups = Object.fromEntries(assistantSpecs.map(s => [s.specId, setup(s, runtime.discovered ?? [], skillCatalog.items, providers.providers)]))
  const sessions = sessionRows(raw.sessions, desk, runtime)
  const results = raw.results ?? []
  const briefings = results.filter(r => r.kind === 'briefing' && (r.session || r.briefing))
  const latest = briefings[0]
  const pending = (latest ? results.slice(0, results.indexOf(latest)) : results)
    .filter(r => r.briefing && r.kind !== 'briefing')
  const ledgerWindows = raw.briefings.map(window => ({
    slot: window.slot, since: window.since, cut: window.cut,
    entries: window.items.map(({ item }) => {
      const episode = desk.episodes.find(ep => ep.memberIds.includes(item.id))
      return {
        title: item.conclusion, project: item.project, episodeId: episode?.id,
        sessionId: sessionFor(item, raw.sessions)?.id ?? episode?.roomId,
      }
    }),
    watches: window.watches.map(watch => ({
      title: watch.reason, project: watch.project,
      sessionId: sessionFor({ streams: watch.messageAnchors?.map(a => a.stream) }, raw.sessions)?.id,
    })),
  }))
  const briefingAt = latest?.at ?? ledgerWindows[0]?.slot
  const settings = settingsData({
    packs, providers: chief ? { providers: providers.providers } : providers,
    policy, mcp, specs: { specs: assistantSpecs }, chiefId: chief?.specId,
  })
  const inherited = policy.sessionDefaults ?? {}
  settings.settings.defaultLevel = levels.indexOf(inherited.level ?? 'ask')
  settings.settings.inherited = { person: levels.indexOf(inherited.person ?? 'ask'), group: levels.indexOf(inherited.group ?? 'ask') }
  const brain = brainView(me.memorySentences, setups, raw.pages, raw.people ?? [], raw.known ?? [], learning, preferences, sessions, chief?.specId)
  if (Object.keys(failed).length) brain.failed = failed
  return {
    ...settings, sessions, setups,
    automations: raw.routines,
    automationResults: raw.results,
    brain,
    skills: (skillCatalog.items ?? []).map(skill => skillRow(skill, skillCatalog.assistants, sessions,
      specId => programLabel(specs.find(s => s.specId === specId)?.runtimeId, runtime.discovered ?? [])))
      .concat((skillCatalog.inherited ?? []).map(skill => ({
        name: skill.name, path: skill.path, src: 'cli', desc: skill.description, inherited: true,
        where: [skill.program, skill.plugin].filter(Boolean).join(' · '),
      }))),
    chief: {
      sessionId: chief?.id, specId: chief?.specId, title: chief?.title,
      ready: setupState.models?.ready, activeProvider: setupState.models?.activeProvider, readingMode: homeReadingMode(limits),
      needs: chief ? (chief.attention === 'needs' ? chief.attentionCount : 0) : desk.episodes.filter(e => e.status === 'pending').length,
      suggested: chief?.attention === 'suggest' ? chief.attentionCount :
        sessions.reduce((n, s) => n + (!s.muted && s.attention === 'suggest' ? s.count : 0), 0),
      briefings, pending, ledgerWindows,
      briefingTime: briefingAt ? new Date(briefingAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }) : '',
      nextBriefingAt: raw.nextBriefingAt,
    },
  }
}
