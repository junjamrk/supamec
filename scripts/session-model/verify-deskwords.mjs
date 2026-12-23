import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { runInNewContext } from 'node:vm'
import { withDemo } from './demo-driver.mjs'
import { buildDeskSnapshot, rankPending } from '../../clients/supamec-web/public/data/desk-model.js'
import { indexSessions } from '../../clients/supamec-web/public/data/session-model.js'
import { getLang, isEn, messagesFor, setLanguageMode, t } from '../../clients/supamec-web/public/i18n.js'

const dir = join(import.meta.dirname, '../../clients/supamec-web/public')
for (const file of ['app.js', 'i18n.js']) execFileSync(process.execPath, ['--check', join(dir, file)])
const app = readFileSync(join(dir, 'app.js'), 'utf8')
const index = readFileSync(join(dir, 'index.html'), 'utf8')
const DICT = messagesFor('')
const keys = Object.keys(DICT.zh).filter(key => key.startsWith('desk_detail_'))
assert(keys.length > 0)
for (const key of keys) {
  const zh = DICT.zh[key]
  const en = DICT.en[key]
  assert.match(key, /^desk_detail_[a-z_]+$/)
  assert(en && zh, key)
  assert.deepEqual(zh.match(/\{\w+\}/g)?.sort(), en.match(/\{\w+\}/g)?.sort(), key)
  assert.doesNotMatch(en, /\p{Script=Han}/u)
}

const functions = ['esc', 'fmtTime', 'applyStaticLocaleDom', 'computeCanvasLayout', 'renderDeskCanvas',
  'describeIntel', 'agentSuggestion', 'buildStrategy', 'renderDeskQueue', 'renderEpisodeDetail',
  'sendingEnabled', 'approvalControl', 'cancelChangedApproval', 'getDraftPlainText', 'openObservationDrawer', 'openMessageDrawer',
  'openDecisionDrawer', 'openRuleModal', 'runRuleDryRun', 'renderRuleModal', 'openRulesManager']
const code = functions.map(name => app.match(new RegExp('^(?:async )?function ' + name + '\\([\\s\\S]*?^}', 'm'))[0]).join('\n')
await withDemo([], async ({ api }) => {
  const nodes = new Map()
  function $(id) {
    if (!nodes.has(id)) nodes.set(id, { setAttribute() {}, classList: { remove() {} }, querySelectorAll: () => [] })
    return nodes.get(id)
  }
  const ledger = await api('ledger')
  const raw = { ledger, sessions: indexSessions([]), harness: { runs: [] }, knowledge: {}, fetchedAt: Date.now(),
    notifications: [], rules: [], clues: [], briefings: [] }
  for (const lang of ['en', 'zh']) {
    setLanguageMode(lang)
    nodes.clear()
    const data = buildDeskSnapshot(raw, { drafts: {}, dock: {} })
    const ep = data.episodes.find(e => e.status === 'pending' && e.timeline.some(row => row.obsId))
    assert(ep)
    const ui = { data, pins: { [ep.id]: { x: 4, y: 5 } }, zoom: 1, axis: 'stage', selectedId: ep.id, shieldOpen: false }
    const scope = {
      ui, $, DICT, rankPending, getLang, isEn, pauseChanging: false, window: { innerWidth: 1280 }, document: { querySelectorAll: () => [] },
      AGENTS: { demo: { id: 'demo', name: '$& <Ops>' } }, avatarHtml: () => '', agentAvatar: () => '', assistantAv: () => '',
      rtCtrl: { bindQueueDragEvents() {}, bindEpisodeSessionsEvents() {}, renderEpisodeSessionsHtml: () => '' },
      apiGet: path => api(path.slice('/core/'.length)),
      apiPost: (path, body) => { assert.equal(path, '/core/rules/dry-run'); return api('rules/dry-run', 'POST', body) },
    }
    runInNewContext(t.toString() + '\n' + code, scope)
    const pick = (zh, en) => isEn() ? en : zh
    const check = (id, phrase) => assert($(id).innerHTML.includes(phrase), id + ' missing ' + phrase)
    scope.renderDeskCanvas()
    check('stage-body', 'data-dock="demo"')
    check('stage-body', pick('派给', 'Send to') + ' $&amp; &lt;Ops&gt;')
    assert.equal($('canvas-nodes').innerHTML.match(/data-open-ep="[^"]+"[^>]*>([^<]+)/)[1], pick('展开处理', 'Open task'))
    check('canvas-nodes', 'title="' + pick('取消钉住', 'Unpin') + '">' + pick('已钉', 'Pinned'))
    scope.applyStaticLocaleDom()
    for (const id of ['drawer-title', 'rule-title', 'rules-list-title']) {
      assert(index.includes('aria-labelledby="' + id + '"'))
      const fallback = index.match(new RegExp('id="' + id + '"[^>]*>([^<]+)'))[1]
      if (isEn()) assert.doesNotMatch($(id).textContent, /desk_detail_|\p{Script=Han}/u)
      else assert.equal($(id).textContent, fallback)
    }
    for (const id of ['rule-close', 'rules-list-close']) assert.equal($(id).textContent, pick('关闭', 'Close'))
    scope.renderDeskQueue()
    check('detail-inner', pick('查看业务查证', 'View verification'))
    check('stage-body', pick('查看 ▸', 'View ▸'))
    check('stage-body', 'aria-expanded="false"')
    ui.shieldOpen = true
    scope.renderDeskQueue()
    check('stage-body', pick('收起 ▾', 'Collapse ▾'))
    check('stage-body', 'aria-expanded="true"')
    const { obligationId, obsId } = ep.timeline.find(row => row.obsId)
    await scope.openObservationDrawer(obligationId, obsId)
    check('drawer-body', '>' + pick('原文', 'Message') + '<')
    await scope.openRuleModal(ep.primaryId)
    assert(ui.ruleState?.dryRun, $('rule-modal-body').innerHTML)
    check('rule-modal-body', pick('启用规则（写入 Core）', 'Enable rule (save to Core)'))
    check('rule-modal-body', ui.ruleState.dryRun.proof.slice(0, 10))
    assert.equal((await api('rules')).items.length, 0)
    ui.ruleState.selected.clear()
    await scope.runRuleDryRun()
    check('rule-modal-body', pick('至少保留 1 条条件。', 'Select at least one condition.'))
    check('rule-modal-body', 'id="r-activate" disabled')
    scope.openRulesManager()
    check('rules-list-body', pick('暂无已启用过滤规则', 'No active mute rules'))
    data.rules = [{ id: 'a', status: 'active', description: 'A < B', effects: 2, version: 4 }]
    scope.openRulesManager()
    check('rules-list-body', 'A &lt; B')
    check('rules-list-body', 'data-rdis="a" data-rver="4"')
    check('rules-list-body', '>' + pick('删除', 'Delete') + '<')
    data.rules[0].status = 'disabled'
    scope.openRulesManager()
    check('rules-list-body', pick('已停用', 'Disabled'))
    assert(!$('rules-list-body').innerHTML.includes('data-rdis'))
    scope.apiGet = async () => ({ title: 'A < B', focus: 'a', items: [{ id: 'a', text: '<raw>' }] })
    await scope.openMessageDrawer('x', 'a')
    check('drawer-body', '&lt;raw&gt;')
    check('drawer-body', pick('当前引用锚点', 'Cited message'))
    await scope.openDecisionDrawer(1)
    check('drawer-body', pick('原文与来源引用', 'Original Sources'))
    scope.apiGet = async () => { throw Error('<offline>') }
    await scope.openDecisionDrawer(1)
    check('drawer-body', pick('读取失败：', 'Could not load: ') + '&lt;offline&gt;')
    await scope.openRuleModal(ep.primaryId)
    check('rule-modal-body', pick('无法获取规则提案：', 'Could not get a rule suggestion: ') + '&lt;offline&gt;')
    console.log(lang + ' OK: canvas, queue, detail, sources, rule dry run and manager')
  }
})
for (const key of keys) assert(app.includes("'" + key + "'"), key)
