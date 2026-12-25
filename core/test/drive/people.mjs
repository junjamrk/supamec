// Synthetic excerpts from the approved Web prototype (fixture.json and sessions.js).
// Keep only message content and relative times, independent of the prototype's lifetime.
export const people = { me: '我', lin: '小林', zhou: '小周', chen: '陈默', zhao: '赵宁' }

export const rooms = [
  {
    platform: 'feishu', kind: 'dm', id: 'oc_demo_lin', title: people.lin, members: ['lin'], project: '发布 A',
    messages: [
      { id: 'load-report', from: 'lin', minutesAgo: 4320, text: '三天后给你压测报告。', waiting: '等待小林提供压测报告' },
      { id: '500000', from: 'lin', minutesAgo: 2940, text: '请帮我核对周报里的发布指标', task: '核对周报里的发布指标' },
      { id: '500002', from: 'lin', minutesAgo: 300, text: '请帮我核对下周迭代排期', task: '核对下周迭代排期' },
    ],
  },
  {
    platform: 'feishu', kind: 'dm', id: 'oc_demo_zhou', title: people.zhou, members: ['zhou'], project: '发布 A',
    messages: [
      { id: '500003', from: 'zhou', minutesAgo: 2935, text: '请帮我看下灰度发布单', task: '看下灰度发布单' },
    ],
  },
  {
    platform: 'feishu', kind: 'group', id: 'oc_demo_group', title: '发布 A 工作群', members: ['lin', 'zhou'], project: '发布 A',
    messages: [
      { id: '500004', from: 'zhou', minutesAgo: 180, text: '压测环境周四 20:00 之后才可用。' },
      { id: '500005', from: 'me', minutesAgo: 160, text: '我周四给灰度结论。' },
      { id: '500006', from: 'lin', minutesAgo: 58, text: '@你 今晚 8 点切 v2 灰度，首轮比例需要你拍板。', task: '确定 v2 灰度首轮比例' },
    ],
  },
  {
    platform: 'slack', kind: 'dm', id: 'sl_chen', title: people.chen, members: ['chen'], project: '周报',
    messages: [
      { id: 'weekly-question', from: 'chen', minutesAgo: 15, text: '周报模板还是上周那个吗？' },
      { id: 'weekly-reply', from: 'me', minutesAgo: 14, text: '是的，还是上周那个，链接在频道置顶里。' },
    ],
  },
  {
    platform: 'telegram', kind: 'dm', id: 'tg_zhao', title: people.zhao, members: ['zhao'], project: '研发项目',
    messages: [{ id: 'notes', from: 'zhao', minutesAgo: 1440, text: '部署说明已经更新。' }],
  },
  {
    platform: 'github', kind: 'group', tenant: 'github.com', id: 'demo/supamec#214', title: 'demo/supamec#214 修复会话列表排序',
    members: ['lin'], project: '研发项目',
    messages: [
      { id: 'demo/supamec#214/open', from: 'lin', minutesAgo: 2880, text: 'PR #214 修复会话列表排序 · CI 通过', task: '评审 PR #214 修复会话列表排序' },
    ],
  },
]

export const assistants = [
  { role: 'engineer', name: '工程师', avatar: 'codex', description: '代码评审', systemPrompt: '检查改动边界，列出需要验证的用例。' },
  { role: 'analyst', name: '分析师', avatar: 'claude', description: '发布指标分析', systemPrompt: '核对周报指标与灰度比例，列出数据来源。' },
  { role: 'researcher', name: '研究员', avatar: 'opencode', description: '资料研究', systemPrompt: '按时间整理原始材料，区分事实与待核实的判断。' },
]
