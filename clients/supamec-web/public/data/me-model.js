/**
 * "Me" space view model: Core routines, memory (sections user / soul / memory / fact), memory pause
 * state and connectors; the display profile is local to this browser. Pages, files, skills and the
 * vault have no Core API and are not shown.
 */
import { isEn } from '../i18n.js'

const L = (zh, en) => (isEn() ? en : zh)

/** Core memory sections → the three groups of the memory pane. */
const SECTION_GROUP = { user: 'rhythm', soul: 'style', memory: 'focus', fact: 'focus' }
const SECTION_FILE = { user: 'Identity.md', soul: 'Soul.md', memory: 'Memory.md', fact: 'Memory.md' }

function routineView(r) {
  return {
    id: r.routineId,
    name: r.title,
    triggerKind: r.kind === 'cron' || r.kind === 'daily_checkin' ? 'schedule' : 'event',
    triggerLabel: r.scheduleExpr || r.kind,
    runtimeId: r.agentSpecId ?? 'core',
    enabled: r.state === 'active',
    description: r.kind,
    instruction: '',
    dryRunSample: { scanned: r.calibrationTotal, matched: r.calibrationPositive, examples: [] },
    runs: r.lastRunAt ? [{ id: `${r.routineId}:${r.lastRunAt}`, at: r.lastRunAt, durationMs: 0, status: r.lastFailureAt && r.lastFailureAt >= r.lastRunAt ? 'skipped' : 'ok', summary: '' }] : [],
    state: r.state,
  }
}

function connectorView(c) {
  const m = c.manifest
  const writes = (m.access?.writes ?? []).length > 0
  const level = !c.enabled ? 'off' : writes ? 'interact' : 'read'
  return {
    id: m.id, name: m.name, category: m.platform, desc: m.summary, level, maxLevel: writes ? 'interact' : 'read',
    lockReason: L('连接与授权在 Mac 应用的设置中完成', 'Connect and authorize in the Mac app settings'),
    statusText: !c.enabled ? L('未连接', 'Not connected') : c.account ? L(`已连接 · ${c.account.label}`, `Connected · ${c.account.label}`) : L('已启用', 'Enabled'),
    accountHint: c.account?.label ?? '', glyph: (m.name ?? '?').slice(0, 1).toUpperCase(), tint: '#3b5f8a',
    readOnly: true,
  }
}

function markdownOf(records, file) {
  const lines = records.filter(r => SECTION_FILE[r.section] === file).map(r => `- **${r.key}**: ${r.value}`)
  return `# ${file.replace('.md', '')}\n\n${lines.join('\n') || L('_（暂无）_', '_(empty)_')}\n`
}

export function buildMeView({ routines, memory, memoryStatus, connectors, profile }) {
  const active = memory.filter(r => r.status === 'active')
  const filesMd = Object.fromEntries(['Identity.md', 'Soul.md', 'Memory.md'].map(f => [f, markdownOf(active, f)]))
  return {
    profile: { ...profile, pauseMemory: Boolean(memoryStatus?.paused) },
    pages: [],
    files: [],
    routines: routines.map(routineView),
    skills: [],
    connectors: connectors.map(connectorView),
    memorySentences: active.map(r => ({
      id: r.id, section: SECTION_GROUP[r.section] ?? 'focus', text: r.value, source: r.sourceRef || r.section, updatedAt: r.updatedAt,
      record: { section: r.section, key: r.key, project: r.project, value: r.value },
    })),
    filesMd,
    vault: [],
    lineCount: Object.values(filesMd).reduce((n, md) => n + md.trimEnd().split('\n').length, 0),
  }
}
