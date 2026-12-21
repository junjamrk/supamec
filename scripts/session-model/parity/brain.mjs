// Brain pages: /api/brain/pages, /api/memory, /api/memory/status, /api/preferences, /api/learning/feed, /api/skills.
// Content is prototype/sessions.js brainYou, brainKnowledge, brainSkills and brainLearning, carried in the fields Core has.
import { createHash } from 'node:crypto'
import { ID, NOW, OWNER } from './ids.mjs'

const MINUTE = 60_000
const DAY = 24 * 60 * MINUTE
/** The nightly brain upkeep ran at 03:10 Asia/Shanghai the night before the frozen instant (07 §16.5: nightly after 03:00). */
const UPKEEP = Date.UTC(2026, 11, 15, 19, 10)
const hex = (text, size = 32) => createHash('sha256').update(text).digest('hex').slice(0, size)
const signals = (name, n) => Array.from({ length: n }, (_, i) => `sig_${name}_${i + 1}`)
const HOME = '/Users/demo'

function memory(r) {
  const record = (key, section, value, sourceRef, age) => ({
    id: 'mem_' + key, owner: OWNER, section, project: '', key, value, revision: 1, status: 'active',
    sourceRef, updatedAt: NOW - age, brain: 'work',
  })
  r['/api/memory'] = {
    items: [
      record('identity', 'user', '发布 A 的研发负责人。工作日 10:00–19:00 在线；内部用中文，对外邮件用英文。', 'owner', 30 * DAY),
      record('load-test-window', 'fact', '压测环境周四 20:00 之后才可用', '来自「发布 A 工作群」 · 有效到 12-25', 2 * DAY),
    ],
  }
}

function preferences(r) {
  const preference = (kind, subjectKind, subjectRef, statement, evidence, weight) => ({
    preferenceId: 'pref_' + hex(kind + subjectRef + statement, 20), kind, subjectKind, subjectRef, statement, weight,
    support: evidence.length, against: 0, brain: 'work', evidence,
    firstSeenAt: NOW - 40 * DAY, lastSeenAt: NOW - DAY, retractedAt: null,
  })
  r['/api/preferences'] = {
    preferences: [
      preference('style', 'global', '*', '回复先给结论，再给依据；不用感叹号', signals('edit', 14), 0.875),
      preference('drafting', 'contact', 'ref:slack/demo/participant/chen', '周报口径类的问题可以直接回', signals('weekly', 6), 0.75),
      preference('attention', 'sender', 'ref:feishu/demo/participant/zhou', '小周的消息通常当天回', signals('zhou', 5), 0.43),
    ],
    rebuild: { ...r['/api/preferences'].rebuild, signalsSeen: 25 },
  }
}

function pages(r) {
  const sessions = r['/api/sessions'].sessions
  const brain = sessions.find(s => s.kind === 'brain')
  const tree = sessions.find(s => s.kind === 'worktree')
  const page = (session, title, path, parts, age) => ({
    sessionId: session.id, sessionTitle: session.title,
    page: { id: hex(path), revision: hex('r1' + path), path, title, parts, updatedAt: NOW - age },
  })
  r['/api/brain/pages'] = {
    people: [
      { sessionId: ID.lin, title: '小林', source: '飞书', received: 3, sent: 0, lastAt: NOW - 14 * MINUTE },
      { sessionId: ID.chen, title: '陈默', source: 'Slack', received: 2, sent: 1, lastAt: NOW - 3 * 60 * MINUTE },
    ],
    items: [
      // The prototype's codebase knowledge spans the supamec worktrees; Core attaches a page to one session.
      ...tree ? [page(tree, 'supamec', 'supamec/conventions.md', 12, DAY)] : [],
      page(sessions.find(s => s.id === ID.group), '发布 A', '发布 A/rollout.md', 5, 2 * DAY),
      page(brain, '发布手册.pdf', '发布手册.pdf', 34, 6 * DAY),
      page(brain, 'notes-site 仓库', 'notes-site', 212, 9 * DAY),
    ],
  }
}

// Skill revisions are content digests; the learned skill's revision is the generation the learning feed published.
const LEARNED = hex('weekly-report-reply@3', 64)

function skills(r) {
  // As core/api/routes/skills.ts does: a skill is enabled for every spec that lists it (assistants.mjs sets the specs).
  const specs = r['/api/harness/specs'].specs
  const skill = (name, description, source, root, sourceId) => ({
    name, description, path: `${root}/${name}/SKILL.md`, revision: name === 'weekly-report-reply' ? LEARNED : hex(name, 64),
    source, ...sourceId ? { sourceId } : {}, enabledFor: specs.filter(s => s.skills?.includes(name)).map(s => s.specId),
  })
  r['/api/skills'] = {
    ...r['/api/skills'],
    items: [
      skill('weekly-report-reply', '周报口径类问题怎么回', 'learned', HOME + '/.agents/skills'),
      skill('release-checklist', '发版前逐项检查并给出结论', 'workspace', HOME + '/code/supamec/.agents/skills'),
      skill('computer-use', '操作没有接口的桌面应用', 'shared', HOME + '/.agents/skills'),
      skill('code-review', '按仓库规范审阅改动', 'cli', HOME + '/.claude/skills', 'claude'),
      skill('skill-creator', '把一段做法写成技能', 'cli', HOME + '/.codex/skills', 'codex'),
      skill('paper-order-rules', '下模拟单前的风控检查', 'pack', HOME + '/.mec/packs/paper/skills', 'paper'),
    ],
  }
}

function learning(r) {
  const entry = (source, sourceId, at, fields) => ({ source, sourceId, at, id: `${source}.${sourceId}.v1`, brain: 'work', ...fields })
  const items = [
    entry('dream', 'dream_nightly_1216', UPKEEP, {
      kind: 'dream', title: 'nightly', summary: '合并 2 条重复的事实，归档 1 页过期内容。', state: 'applied', status: 'committed',
      canUndo: true, undo: 'revert', pagesUpdated: 3,
      filesChanged: ['people/xiao-lin.md', 'pages/release-a.md', 'ARCHIVE.md'],
      diff: '--- a/people/xiao-lin.md\n+++ b/people/xiao-lin.md\n@@\n-发布负责人\n-负责发布 A 的上线\n+发布负责人，常找你要上线决定。\n',
    }),
    entry('generation', 'gen_weekly_report_reply_3', NOW - 2 * DAY, {
      kind: 'skill', title: 'weekly-report-reply', summary: '6 次相同处理 → 回放 12 个旧案例全部通过 → 已启用。',
      state: 'applied', status: 'published', canUndo: true, undo: 'rollback',
      skillSlug: 'weekly-report-reply', generationId: LEARNED, replay: { episodesChecked: 12, sprt: { wins: 12, losses: 0 } },
    }),
    entry('preference', r['/api/preferences'].preferences[2].preferenceId, NOW - 3 * DAY, {
      kind: 'preference', title: '小周的消息通常当天回', summary: 'ref:feishu/demo/participant/zhou',
      state: 'applied', status: 'active', canUndo: true, undo: 'retract',
    }),
    entry('artifact', 'art_rollout_ratio_advice', NOW - 5 * 60 * MINUTE, {
      kind: 'skill', title: 'rollout-ratio-advice', summary: '灰度比例建议', state: 'candidate', status: 'candidate',
      canUndo: false, undo: null, skillSlug: 'rollout-ratio-advice', replay: { episodesChecked: 7, sprt: { wins: 7, losses: 0 } },
    }),
    entry('proposal', 'prop_session_order', NOW - 6 * 60 * MINUTE, {
      kind: 'proposal', title: '会话列表排序的修正', summary: '对自身代码的修改只以提议的形式交给你合并。',
      state: 'proposed', status: 'open', canUndo: false, undo: null,
      diff: '--- a/clients/supamec-web/public/session-view.js\n+++ b/clients/supamec-web/public/session-view.js\n@@\n-  .sort(byTitle)\n+  .sort(byAttentionThenTime)\n',
    }),
  ]
  r['/api/learning/feed'] = { items, nextCursor: null }
}

export function brain(r) {
  memory(r)
  preferences(r)
  pages(r)
  skills(r)
  learning(r)
}
