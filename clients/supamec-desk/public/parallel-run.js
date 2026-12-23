const ICONS = {
  search: '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/></svg>',
  doc: '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8Z"/><path d="M14 2v6h6"/><path d="M8 13h8"/><path d="M8 17h5"/></svg>',
  list: '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M8 6h13"/><path d="M8 12h13"/><path d="M8 18h13"/><circle cx="3.5" cy="6" r="1"/><circle cx="3.5" cy="12" r="1"/><circle cx="3.5" cy="18" r="1"/></svg>',
  retry: '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5"/></svg>',
  tag: '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M12 2H2v10l9.29 9.29c.94.94 2.48.94 3.42 0l6.58-6.58c.94-.94.94-2.48 0-3.42L12 2Z"/><circle cx="7" cy="7" r="1"/></svg>',
  checkSvg: '<svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>',
  stopSvg: '<svg width="9" height="9" viewBox="0 0 24 24" fill="currentColor"><rect x="5" y="5" width="14" height="14" rx="2"/></svg>',
  chevron: '<svg class="chevron" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><polyline points="9 18 15 12 9 6"/></svg>'
}

const SCENARIOS = {
  ebike: {
    en: {
      title: 'Research run',
      subtitle: '3 agents in parallel',
      prompt: 'Which e-bike under $2,000 suits a 15 km hilly commute?',
      split: 'Split into 3 parallel tasks',
      writing: 'Writing answer',
      answerTitle: 'Answer',
      answerLead: 'The Vela Trail fits best:',
      points: [
        'Its 85 Nm mid-drive handles the climbs',
        'The battery covers the 30 km round trip with charge to spare',
        'It costs $1,849 with a 2-year warranty',
      ],
      tasks: [
        {
          title: 'Compare motor torque on climbs',
          durationMs: 4700,
          startAt: 900,
          sources: 5,
          tokens: 5800,
          takeaway: '3 bikes over 80 Nm',
          steps: [
            { at: 250, icon: 'search', text: 'Searching mid-drive torque tests' },
            { at: 1700, icon: 'doc', text: 'Reading 6 reviews' },
            { at: 3200, icon: 'list', text: 'Extracting torque figures' },
          ],
        },
        {
          title: 'Check real-world battery range',
          durationMs: 6000,
          startAt: 1150,
          sources: 6,
          tokens: 7100,
          takeaway: 'All 3 cover 30 km on one charge',
          steps: [
            { at: 250, icon: 'search', text: 'Searching owner range reports' },
            { at: 1650, icon: 'retry', text: 'Retried after rate limit', retry: true },
            { at: 3100, icon: 'doc', text: 'Reading 4 long-term tests' },
            { at: 4550, icon: 'list', text: 'Estimating range for 30 km a day' },
          ],
        },
        {
          title: 'Find prices and warranty terms',
          durationMs: 4300,
          startAt: 1400,
          sources: 4,
          tokens: 4700,
          takeaway: 'Best price $1,849',
          steps: [
            { at: 250, icon: 'search', text: 'Searching 5 retailers' },
            { at: 1600, icon: 'tag', text: 'Comparing prices' },
            { at: 2950, icon: 'doc', text: 'Reading warranty terms' },
          ],
        },
      ],
    },
    zh: {
      title: '并行研究任务',
      subtitle: '3 个助手并行执行',
      prompt: '2,000 美元以内，哪款电助力车最适合单程 15 公里坡路通勤？',
      split: '拆分为 3 个并行子任务',
      writing: '正在汇总结论',
      answerTitle: '最终建议',
      answerLead: '最推荐 Vela Trail：',
      points: [
        '85 Nm 中置电机可轻松应对连续爬坡',
        '单次充电可覆盖每日 30 公里往返并留有余量',
        '当前售价 $1,849，附带 2 年整车质保',
      ],
      tasks: [
        {
          title: '对比爬坡电机扭矩表现',
          durationMs: 4700,
          startAt: 900,
          sources: 5,
          tokens: 5800,
          takeaway: '共 3 款车型超过 80 Nm',
          steps: [
            { at: 250, icon: 'search', text: '检索中置电机实测扭矩数据' },
            { at: 1700, icon: 'doc', text: '阅读 6 篇深度评测报告' },
            { at: 3200, icon: 'list', text: '提取峰值扭矩与爬坡表现' },
          ],
        },
        {
          title: '核实真实续航里程数据',
          durationMs: 6000,
          startAt: 1150,
          sources: 6,
          tokens: 7100,
          takeaway: '3 款均可在单次充电下跑完 30 km',
          steps: [
            { at: 250, icon: 'search', text: '检索车主实际续航反馈' },
            { at: 1650, icon: 'retry', text: '触发限流，已自动退避重试', retry: true },
            { at: 3100, icon: 'doc', text: '阅读 4 份长测续航记录' },
            { at: 4550, icon: 'list', text: '测算每日 30 km 往返余量' },
          ],
        },
        {
          title: '比对零售报价与质保条款',
          durationMs: 4300,
          startAt: 1400,
          sources: 4,
          tokens: 4700,
          takeaway: '最低到手价 $1,849',
          steps: [
            { at: 250, icon: 'search', text: '检索 5 家授权渠道报价' },
            { at: 1600, icon: 'tag', text: '核对促销与运费明细' },
            { at: 2950, icon: 'doc', text: '核查电池与电机质保年限' },
          ],
        },
      ],
    },
  },
  supamec: {
    en: {
      title: 'Pre-release check',
      subtitle: '3 agents in parallel',
      prompt: 'Is Release A safe to roll out to canary today given MR!17 and APR_801?',
      split: 'Split into 3 parallel tasks',
      writing: 'Writing answer',
      answerTitle: 'Answer',
      answerLead: 'Hold canary until MR!17 race test passes:',
      points: [
        'Codex added a 3-retry cap in pkg/retry and passed 14 -race tests',
        'APR_801 still requires your manual approval in Lark after MR!17 merges',
        'Lin confirmed v2 metrics sheet matches Release A canary baseline',
      ],
      tasks: [
        {
          title: 'Codex · Audit MR!17 retry limits',
          durationMs: 4600,
          startAt: 900,
          sources: 4,
          tokens: 6100,
          takeaway: '14/14 -race tests green (+14 -2)',
          steps: [
            { at: 250, icon: 'search', text: 'Inspecting pkg/retry/client.go diff' },
            { at: 1650, icon: 'doc', text: 'Checking MaxRetries == 0 fallback' },
            { at: 3100, icon: 'list', text: 'Verifying go test -race assertions' },
          ],
        },
        {
          title: 'Manus · Check APR_801 & dependencies',
          durationMs: 5800,
          startAt: 1150,
          sources: 5,
          tokens: 5200,
          takeaway: 'Blocked only on MR!17 merge',
          steps: [
            { at: 250, icon: 'search', text: 'Querying Lark Approval APR_801' },
            { at: 1650, icon: 'retry', text: 'Retried after Lark rate limit', retry: true },
            { at: 3100, icon: 'doc', text: 'Checking Release A gate rules' },
            { at: 4450, icon: 'list', text: 'Confirming manual sign-off required' },
          ],
        },
        {
          title: 'Claude · Verify Lin’s v2 metrics thread',
          durationMs: 4200,
          startAt: 1400,
          sources: 3,
          tokens: 4100,
          takeaway: '2 messages grouped · v2 sheet aligned',
          steps: [
            { at: 250, icon: 'search', text: 'Reading Release A chat history' },
            { at: 1600, icon: 'doc', text: 'Comparing v1 vs v2 spreadsheet link' },
            { at: 2900, icon: 'tag', text: 'Prepared single combined reply draft' },
          ],
        },
      ],
    },
    zh: {
      title: '发布前并行核查',
      subtitle: '3 个助手并行执行',
      prompt: '结合 MR!17 和审批单 APR_801，今天是否可以推进「发布 A」灰度？',
      split: '拆分为 3 个并行子任务',
      writing: '正在汇总结论',
      answerTitle: '核查结论',
      answerLead: '建议先合入 MR!17，随后立即放行灰度：',
      points: [
        'Codex 已为 pkg/retry 补齐 3 次上限兜底，14 项竞态单测全绿',
        'APR_801 仅依赖 MR!17 合入，合入后需你在飞书亲自确认',
        '已核对小林最新 v2 数据表口径，并合并起草了一条回复',
      ],
      tasks: [
        {
          title: 'Codex · 预审 MR!17 超时重试改动',
          durationMs: 4600,
          startAt: 900,
          sources: 4,
          tokens: 6100,
          takeaway: '14/14 竞态单测全绿 (+14 -2)',
          steps: [
            { at: 250, icon: 'search', text: '检查 pkg/retry/client.go 改动' },
            { at: 1650, icon: 'doc', text: '核对 MaxRetries == 0 兜底逻辑' },
            { at: 3100, icon: 'list', text: '运行 go test -race 验证并发安全' },
          ],
        },
        {
          title: 'Manus · 检查审批单 APR_801 依赖',
          durationMs: 5800,
          startAt: 1150,
          sources: 5,
          tokens: 5200,
          takeaway: '仅等待 MR!17 合入即可推进',
          steps: [
            { at: 250, icon: 'search', text: '读取飞书审批单 APR_801 状态' },
            { at: 1650, icon: 'retry', text: '接口限流，已自动退避重试', retry: true },
            { at: 3100, icon: 'doc', text: '核对发布 A 灰度准入条件' },
            { at: 4450, icon: 'list', text: '确认需本人亲手点选同意' },
          ],
        },
        {
          title: 'Claude · 核对小林 v2 数据表口径',
          durationMs: 4200,
          startAt: 1400,
          sources: 3,
          tokens: 4100,
          takeaway: '已合并 2 条消息 · v2 口径一致',
          steps: [
            { at: 250, icon: 'search', text: '读取发布 A 群聊上下文' },
            { at: 1600, icon: 'doc', text: '比对 v1 与 v2 数据表链接差异' },
            { at: 2900, icon: 'tag', text: '已生成带来源引用的合并草稿' },
          ],
        },
      ],
    },
  },
}

const SCRAMBLE_CHARS = 'abcdefghijklmnopqrstuvwxyz0123456789'

const state = {
  scenario: 'ebike',
  lang: 'en',
  speed: 1,
  phase: 'planning', // planning | working | writing | done | stopped
  rafId: null,
  startPerf: 0,
  elapsedMs: 0,
  tasks: [],
  splitShown: false,
  answerShown: false,
  answerDone: false,
  leadShown: false,
  pointsShown: [false, false, false],
}

const $ = (id) => document.getElementById(id)

function currentSpec() {
  return SCENARIOS[state.scenario][state.lang]
}

function scrambleText(target, progress) {
  if (progress >= 1) return target
  const revealCount = Math.floor(progress * target.length)
  let out = ''
  for (let i = 0; i < target.length; i++) {
    const ch = target[i]
    if (i < revealCount || ch === ' ') {
      out += ch
    } else {
      out += SCRAMBLE_CHARS[Math.floor(Math.random() * SCRAMBLE_CHARS.length)]
    }
  }
  return out
}

function formatTokens(n) {
  if (n < 1000) return String(Math.round(n))
  return (n / 1000).toFixed(1) + 'k'
}

function setLabels() {
  const spec = currentSpec()
  const zh = state.lang === 'zh'
  $('hdr-title').textContent = spec.title
  $('hdr-sub').textContent = spec.subtitle
  $('root-prompt').textContent = spec.prompt
  $('lbl-time').textContent = zh ? '耗时' : 'Time'
  $('lbl-sources').textContent = zh ? '来源' : 'Sources'
  $('lbl-tokens').textContent = zh ? 'Tokens' : 'Tokens'
  $('hint-caption').textContent = zh
    ? '点击任意子任务行可展开或收起执行过程，右上角可切换场景、倍速与中英文。'
    : 'Click any task row to expand or collapse its live trace steps. Switch scenario, speed, or language above.'
}

function buildBranchesDom() {
  const spec = currentSpec()
  const container = $('branches')
  container.classList.remove('all-done')
  container.innerHTML = spec.tasks.map((t, idx) => `
    <div class="branch" id="branch-${idx}" data-idx="${idx}">
      <span class="branch-elbow" aria-hidden="true"></span>
      <div class="branch-head" role="button" tabindex="0" aria-expanded="false">
        <div class="branch-left">
          <span class="node-glyph" id="b-glyph-${idx}"><span class="spinner"></span></span>
          <span class="branch-title" id="b-title-${idx}"></span>
        </div>
        <div class="branch-right">
          <span id="b-time-${idx}">0.0s</span>
          ${ICONS.chevron}
        </div>
      </div>
      <div class="accordion">
        <div class="accordion-inner">
          <div class="substeps" id="b-steps-${idx}">
            ${t.steps.map((s, sIdx) => `
              <div class="substep ${s.retry ? 'retry' : ''}" id="b-step-${idx}-${sIdx}">
                <span class="substep-ico">${ICONS[s.icon] || ICONS.doc}</span>
                <span>${s.text}</span>
              </div>
            `).join('')}
          </div>
        </div>
      </div>
      <div class="takeaway-wrap">
        <div class="takeaway-inner">
          <div class="takeaway">
            <span class="check-circle">${ICONS.checkSvg}</span>
            <span>${t.takeaway}</span>
          </div>
        </div>
      </div>
    </div>
  `).join('')

  container.querySelectorAll('.branch-head').forEach((head) => {
    const toggle = () => {
      const branch = head.closest('.branch')
      const idx = Number(branch.dataset.idx)
      const tState = state.tasks[idx]
      if (!tState || !tState.visible) return
      tState.manualExpanded = !branch.classList.contains('expanded')
      branch.classList.toggle('expanded', tState.manualExpanded)
      head.setAttribute('aria-expanded', String(tState.manualExpanded))
    }
    head.onclick = toggle
    head.onkeydown = (e) => {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggle() }
    }
  })
}

function updateStatusPill() {
  const pill = $('status-pill')
  const dot = $('status-dot')
  const txt = $('status-text')
  const zh = state.lang === 'zh'
  pill.classList.remove('working', 'done', 'stopped')

  if (state.phase === 'done') {
    pill.classList.add('done')
    dot.style.display = 'none'
    txt.innerHTML = `<span style="display:inline-flex;align-items:center;gap:5px">${ICONS.checkSvg} ${zh ? '已完成' : 'Done'}</span>`
  } else if (state.phase === 'stopped') {
    pill.classList.add('stopped')
    dot.style.display = 'none'
    txt.textContent = zh ? '已停止' : 'Stopped'
  } else if (state.phase === 'planning') {
    pill.classList.add('working')
    dot.style.display = ''
    txt.textContent = zh ? '规划中' : 'Planning'
  } else if (state.phase === 'writing') {
    pill.classList.add('working')
    dot.style.display = ''
    txt.textContent = zh ? '汇总中' : 'Writing'
  } else {
    pill.classList.add('working')
    dot.style.display = ''
    const workingCount = state.tasks.filter((t) => t.visible && !t.done).length
    txt.textContent = zh ? `${workingCount} 个运行中` : `${workingCount} working`
  }

  const btn = $('action-btn')
  btn.textContent = (state.phase === 'done' || state.phase === 'stopped')
    ? (zh ? '重置' : 'Reset')
    : (zh ? '停止' : 'Stop')
}

function resetAndStart() {
  if (state.rafId) cancelAnimationFrame(state.rafId)
  const spec = currentSpec()
  setLabels()
  buildBranchesDom()

  state.phase = 'planning'
  state.elapsedMs = 0
  state.splitShown = false
  state.answerShown = false
  state.answerDone = false
  state.leadShown = false
  state.pointsShown = [false, false, false]
  state.tasks = spec.tasks.map((t) => ({
    visible: false,
    done: false,
    manualExpanded: null,
    scrambleStart: t.startAt,
    stepsShown: t.steps.map(() => false),
  }))

  $('split-row').classList.remove('visible')
  $('split-text').textContent = ''
  $('answer-section').classList.remove('visible')
  $('answer-lead').classList.remove('visible')
  $('answer-points').innerHTML = spec.points.map((p, i) => `
    <div class="answer-point" id="ans-pt-${i}">
      <span class="num-badge">${i + 1}</span>
      <span>${p}</span>
    </div>
  `).join('')
  $('answer-lead').textContent = spec.answerLead
  $('val-time').textContent = '0.0s'
  $('val-sources').textContent = '0'
  $('val-tokens').textContent = '0'

  updateStatusPill()
  state.startPerf = performance.now()
  state.rafId = requestAnimationFrame(tick)
}

function tick(now) {
  if (state.phase === 'stopped' || state.phase === 'done') return
  const spec = currentSpec()
  const elapsed = (now - state.startPerf) * state.speed
  state.elapsedMs = elapsed

  // 1. Split node at 500ms
  if (elapsed >= 500 && !state.splitShown) {
    state.splitShown = true
    $('split-row').classList.add('visible')
  }
  if (state.splitShown) {
    const spProg = Math.min(1, (elapsed - 500) / 480)
    $('split-text').textContent = scrambleText(spec.split, spProg)
  }

  // 2. Parallel tasks
  let activeSources = 0
  let activeTokens = 0
  let allTasksDone = true

  spec.tasks.forEach((cfg, idx) => {
    const tState = state.tasks[idx]
    const branchEl = $(`branch-${idx}`)
    const titleEl = $(`b-title-${idx}`)
    const timeEl = $(`b-time-${idx}`)
    const glyphEl = $(`b-glyph-${idx}`)

    if (elapsed >= cfg.startAt) {
      if (!tState.visible) {
        tState.visible = true
        branchEl.classList.add('visible')
        if (tState.manualExpanded === null) {
          branchEl.classList.add('expanded')
          branchEl.querySelector('.branch-head')?.setAttribute('aria-expanded', 'true')
        }
      }

      const taskElapsed = Math.min(cfg.durationMs, elapsed - cfg.startAt)
      const taskProgress = taskElapsed / cfg.durationMs

      // Scramble reveal for task title over first 520ms
      const titleProg = Math.min(1, taskElapsed / 520)
      titleEl.textContent = scrambleText(cfg.title, titleProg)
      timeEl.textContent = (taskElapsed / 1000).toFixed(1) + 's'

      activeSources += cfg.sources * Math.min(1, taskProgress * 1.1)
      activeTokens += cfg.tokens * taskProgress

      // Sub-steps reveal
      cfg.steps.forEach((st, sIdx) => {
        if (taskElapsed >= st.at && !tState.stepsShown[sIdx]) {
          tState.stepsShown[sIdx] = true
          $(`b-step-${idx}-${sIdx}`)?.classList.add('visible')
        }
      })

      if (taskElapsed >= cfg.durationMs && !tState.done) {
        tState.done = true
        branchEl.classList.add('done')
        glyphEl.innerHTML = `<span class="check-circle">${ICONS.checkSvg}</span>`
        if (tState.manualExpanded === null) {
          branchEl.classList.remove('expanded')
          branchEl.querySelector('.branch-head')?.setAttribute('aria-expanded', 'false')
        }
      }
    }

    if (!tState.done) allTasksDone = false
  })

  if (allTasksDone) {
    $('branches').classList.add('all-done')
  }

  // 3. Synthesis / Answer phase
  const maxEnd = Math.max(...spec.tasks.map((t) => t.startAt + t.durationMs))
  const answerStart = maxEnd + 200

  if (!allTasksDone) {
    state.phase = state.tasks.some((t) => t.visible) ? 'working' : 'planning'
  } else if (elapsed < answerStart + 2600) {
    state.phase = 'writing'
    if (!state.answerShown) {
      state.answerShown = true
      $('answer-section').classList.add('visible')
      $('answer-glyph').innerHTML = '<span class="spinner"></span>'
      $('answer-heading').textContent = spec.writing
    }
    const aElapsed = elapsed - answerStart
    if (aElapsed > 450 && !state.leadShown) {
      state.leadShown = true
      $('answer-lead').classList.add('visible')
    }
    [950, 1450, 1950].forEach((ptAt, pIdx) => {
      if (aElapsed > ptAt && !state.pointsShown[pIdx]) {
        state.pointsShown[pIdx] = true
        $(`ans-pt-${pIdx}`)?.classList.add('visible')
      }
    })
    activeTokens += Math.min(1800, Math.max(0, (aElapsed / 2400) * 1800))
  } else {
    state.phase = 'done'
    if (!state.answerDone) {
      state.answerDone = true
      $('answer-glyph').innerHTML = `<span class="check-circle">${ICONS.checkSvg}</span>`
      $('answer-heading').textContent = spec.answerTitle
    }
    activeTokens += 1800
  }

  // Update footer counters
  const totalDuration = answerStart + 2600
  const shownSec = Math.min(totalDuration, elapsed) / 1000
  $('val-time').textContent = shownSec.toFixed(1) + 's'
  $('val-sources').textContent = String(Math.round(activeSources))
  $('val-tokens').textContent = formatTokens(activeTokens)

  updateStatusPill()

  if (state.phase !== 'done') {
    state.rafId = requestAnimationFrame(tick)
  }
}

function stopRun() {
  if (state.rafId) cancelAnimationFrame(state.rafId)
  state.phase = 'stopped'
  state.tasks.forEach((t, idx) => {
    if (t.visible && !t.done) {
      $(`b-glyph-${idx}`).innerHTML = `<span class="stop-circle">${ICONS.stopSvg}</span>`
    }
  })
  updateStatusPill()
}

$('action-btn').onclick = () => {
  if (state.phase === 'done' || state.phase === 'stopped') {
    resetAndStart()
  } else {
    stopRun()
  }
}

document.querySelectorAll('#scenario-pills .pill-btn').forEach((btn) => {
  btn.onclick = () => {
    document.querySelectorAll('#scenario-pills .pill-btn').forEach((b) => b.classList.remove('active'))
    btn.classList.add('active')
    state.scenario = btn.dataset.scenario
    resetAndStart()
  }
})

document.querySelectorAll('#speed-pills .pill-btn').forEach((btn) => {
  btn.onclick = () => {
    document.querySelectorAll('#speed-pills .pill-btn').forEach((b) => b.classList.remove('active'))
    btn.classList.add('active')
    state.speed = Number(btn.dataset.speed) || 1
    resetAndStart()
  }
})

document.querySelectorAll('#lang-pills .pill-btn').forEach((btn) => {
  btn.onclick = () => {
    document.querySelectorAll('#lang-pills .pill-btn').forEach((b) => b.classList.remove('active'))
    btn.classList.add('active')
    state.lang = btn.dataset.lang
    document.documentElement.lang = state.lang === 'zh' ? 'zh-CN' : 'en'
    resetAndStart()
  }
})

resetAndStart()
