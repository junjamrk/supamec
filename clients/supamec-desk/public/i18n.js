/* SupaMec Shared i18n Engine (Natural Idiomatic zh-CN + Crisp English en)
 * - Syncs across Desktop (/), Mobile (/mobile), and Settings -> Appearance
 * - Zero page reload reactive switching (zh | en | system)
 * - Includes t(key, vars) for UI chrome + tx(str) for dynamic server/Core payloads
 */

const LOCALE_KEY = 'supamec.workbench.locale.v1'
const PREFS_KEY = 'supamec.desk.prefs.v1'

const DICT = {
  zh: {
    app_title_desk: 'SupaMec · Mec 个人 AI 助手与待办工作台',
    app_title_mobile: 'SupaMec Mobile · 你的随身 Mec',
    boot_greeting: '你好 — 正在连接本地服务、记忆偏好与运行环境…',
    frozen_banner: '已暂停全部对外发送，队列已清空，当前仅支持查看、本地运行与修改草稿。',
    resume_send: '恢复发送',
    core_error: '无法连接本地服务：{msg}',

    // Rail & Brand
    rail_aria: '运行环境与个人空间',
    rail_expand: '展开左侧运行环境栏 (⌘⇧B)',
    rail_theme_tip: '切换颜色主题 (⌘K ⌘T)',
    rail_lang_tip: '切换界面语言 (中文 / English)',
    rail_settings_tip: '设置与密钥保管箱 (⌘,)',
    rail_me_tip: '{name} · 个人空间 (⌘0 · 右键换头像)',
    me_short: '我',
    host_local: '本机',
    status_offline: '离线',
    status_online: '在线',
    status_pending_run: '{run} 运行 · {blk} 待确认',
    status_pending_only: '{blk} 待确认',
    status_running_only: '{run} 运行中',

    // Sidebar (#1 Mec + #2 Tasks + Sessions + Feishu)
    live_new_report: '● 新简报',
    live_badge: '在线',
    mec_default_role: '你的 Mec',
    mec_sub_ready: '{tab}已更新 · 重点汇总与随时对话',
    mec_sub_default: '你的 Mec · 重点汇总与随时对话',
    mec_chip_memory: '记忆',
    mec_chip_skills: '技能',
    mec_chip_digest: '简报',
    rename_tip: '双击或点 ✎ 修改助手名字',
    avatar_tip: '点击更换头像与形象',
    role_pill: '个人 AI 助手',
    role_pill_tip: '点击自定义 {name} 的形象与角色定位',

    tasks_title: '待办',
    tasks_all_clear: '已清空',
    tasks_sub_blocked: '{n} 项待确认 · 全部待办与关联看板',
    tasks_sub_running: '{n} 项处理中 · 全部待办与关联看板',
    tasks_sub_default: '全部待办清单与关联看板',

    active_sessions: '运行中会话',
    agent_library: '助手模板 ({n})',
    feishu_chats: '飞书消息（只读同步）',
    draft_tag: '[草稿]',
    feishu_group_ro: '飞书群聊 · 只读同步',
    feishu_dm_ro: '飞书单聊 · 只读同步',
    has_pending_dot: '有关联待处理事项',

    // Pulse & HUD
    pulse_filter: '智能过滤：已折叠 {n} 条低优消息',
    pulse_subagent: '后台任务：{title}',
    pulse_sandbox_ready: '本地与远端运行环境均已就绪',
    pulse_memory: '偏好记忆：已记住 {n} 条 · 隐私保护中',

    hud_filter: '智能过滤：已折叠 <strong>{n}</strong> 条低优消息',
    hud_sandbox: '后台任务：<strong>{n}</strong> 个隔离环境运行中',
    hud_memory: '偏好记忆：<strong>{n}</strong> 条生效中 · 隐私保护',
    hud_go_tasks: '查看全部待办 ({n}) →',

    // Header Actions
    btn_mobile_ui: '手机版',
    btn_mobile_tip: '打开风格一致的手机端随身界面',
    btn_mem_skills: '记忆与技能',
    btn_open_digest: '查看今日简报',
    btn_stop: '暂停发送',
    btn_stopped: '已暂停',
    btn_stop_tip: '紧急暂停全部对外发送消息',
    btn_privacy_tip: '开启屏幕隐私遮罩',
    privacy_title: '屏幕隐私保护已开启',
    privacy_desc: '当前会话与待办内容已隐藏，点击下方按钮恢复显示。',
    privacy_resume: '恢复显示',

    // Mec Stage Stream & Cards
    briefing_title: '{name} · 今日重点汇总',
    read_full_digest: '查看完整简报 →',
    briefing_lead_has_top: '{headline}我已自动帮你折叠并归并了 <strong>{saved} 条</strong>重复催促；目前最需要处理的是下方的 <strong>{top}</strong>，可以直接在这里交给助手处理或确认回复：',
    briefing_lead_clear: '{headline}我已自动帮你折叠了 <strong>{saved} 条</strong>低优打扰，目前所有重要事项均已处理完毕。',

    prio_01: '优先处理 #01',
    prio_02: '下一项 #02',
    synced_from: '已同步 · {sor}',
    card_default_desc: '已同步最新原始消息与代码状态，可先交给助手检查或直接确认发送回复。',
    send_to_prefix: '发送至 · {target}',
    edit_by_voice_hint: '可在下方输入框直接说明修改意见',
    btn_ask_codex: '让 Codex 先看',
    btn_softer_tone: '语气更委婉',
    btn_view_context: '查看原文与上下文',
    btn_confirm_send: '确认发送 ⌘↵',
    btn_confirm_send_short: '确认发送',
    btn_expand_inline: '展开处理 ▾',
    rest_items_note: '另有 {n} 项常规待办已归入列表，不在此刷屏打扰',
    rest_items_cta: '去待办列表批量处理或打开关联看板 →',

    core_reminder: '提醒 #{id}',
    ref_label: '参考规则：{refs}',
    ref_short: '参考：{ref}',
    none: '无',
    btn_view_item: '查看事项详情 →',
    btn_view_reason: '查看提醒原因',

    // Omnibar
    qpa_codex_top: '@Codex 先看重点待办',
    qpa_change_sla: '把消息提醒间隔改为 {h}h',
    qpa_remember: '/记住 添加个人偏好',
    qpa_why_apr: '为什么提醒 APR_801？',
    qpa_cmd_codex: '让 Codex 先检查 {title}',
    qpa_cmd_sla: '把聊天提醒时限改为 {h} 小时',
    qpa_cmd_remember: '记住 每周五下午 14:00 后不安排发版评审',
    qpa_cmd_apr: '上次为什么提醒 APR_801？',
    omnibar_placeholder: '跟 {name} 说：直接提问、@Codex 安排任务、修改草稿，或输入「记住…」保存偏好…',
    omnibar_placeholder_mobile: '跟 {name} 说：提问、@Codex 或「记住…」',

    // Brain Drawer
    brain_drawer_title: '{name} · 记忆与技能',
    brain_drawer_sub: '个人偏好记忆、常用技能与外部应用连接',
    btn_collapse: '收起',
    btn_close_esc: '关闭 Esc',
    btn_close: '关闭',
    btn_done: '完成',
    btn_cancel: '取消',
    tab_memory_cnt: '偏好记忆 ({n})',
    tab_skills_cnt: '技能 ({n})',
    tab_conns_cnt: '应用连接 ({n})',
    btn_open_full_md: '打开完整偏好文档 (Memory.md) →',
    btn_open_full_skills: '管理全部技能与助手模板 →',
    btn_open_full_conns: '管理外部应用连接权限 →',

    // Desk / Tasks Stage
    tasks_synced_ok: '状态已同步',
    tasks_sync_partial: '部分同步中',
    tasks_header_sub: '共 {raw} 条待处理{merged} · 每日简报可在左侧 {name} 中查看',
    tasks_merged_part: ' · 已自动归并重复消息省去 {n} 条',
    sub_list: '列表',
    sub_board: '关联看板',
    btn_sim_incoming: '模拟收到新消息',
    btn_sim_incoming_tip: '模拟收到对方新消息，自动暂停旧草稿避免误发',

    sort_leverage: '重要优先',
    sort_quick: '快速清理',
    sort_deadline: '按等待时长',

    drawer_context_title: '原文与上下文',
    drawer_context_sub: '来自本地实时同步记录',

    // Newspaper / Daily Digest
    digest_eyebrow: 'SupaMec · 每日简报',
    digest_title: '每日简报',
    digest_lead_tag: '本期重点',
    digest_changes_tag: '本时段状态更新',
    digest_todo_tag: '当前优先处理',
    digest_quiet_tag: '已自动跟进与过滤',
    digest_open_in_tasks: '在待办中打开',
    digest_locate_board: '在看板中定位',
    digest_empty_todo: '当前没有待处理事项',

    // Undo & Modals
    undo_sending_to: '即将发送给 {target}',
    btn_undo: '撤回',
    toast_undone: '已撤回发送',
    toast_sent_recorded: '已记录发送（演示模式未真实发往飞书）',
    merge_modal_title: '合并为同一事项？',
    merge_confirm_btn: '确认合并',

    // Command Palette & Theme Quick Pick
    palette_placeholder: '输入指令或直接向 {name} 提问（回车发送）…',
    cmd_theme: '外观：切换颜色主题（当前：{name}）',
    cmd_theme_json: '外观：导入 VS Code 主题 JSON / 自定义配色',
    cmd_lang_toggle: '语言：切换为 English (Switch Language)',
    cmd_mobile: '打开 SupaMec 手机版界面 (/mobile)',
    cmd_me_space: '打开 / 退出「我」个人空间 (⌘0)',
    cmd_pages: '我 · 常用看板与文档',
    cmd_routines: '我 · 自动任务',
    cmd_skills: '我 · 技能与助手模板',
    cmd_conns: '我 · 外部应用连接',
    cmd_memory: '我 · 偏好与记忆文档',
    cmd_tasks_list: '切到待办 · 列表视图 (⌘1)',
    cmd_tasks_board: '切到待办 · 关联看板 (⌘2)',
    cmd_mec_home: '回到 {name} 主对话页 (⌘3)',
    cmd_profile: '更换头像、昵称与助手形象',
    cmd_vault: '打开密钥保管箱 (Vault)',
    cmd_settings: '打开软件设置 (⌘,)',
    cmd_toggle_rail: '折叠 / 展开左侧运行环境栏 (⌘⇧B)',

    qp_search_ph: '搜索颜色主题（↑↓ 或悬停实时预览，Enter 确认，Esc 还原）',
    qp_hint_left: 'VS Code 主题实时预览 · 无需刷新',
    qp_hint_right: '↑↓ 预览 · ↵ 应用',
    qp_group_light: '浅色主题 · Light',
    qp_group_dark: '深色主题 · Dark',
    qp_group_hc: '高对比度 · High Contrast',
    qp_active_badge: '当前使用',
    qp_auto_os: '跟随系统浅色 / 深色自动切换',
    qp_import_link: '导入 VS Code JSON / 自定义颜色 →',
    toast_theme_changed: '已切换主题：{name}',

    // Mobile Specific
    m_back_desk: '桌面端',
    m_studio_title: 'SupaMec 手机版',
    m_studio_badge: '实时同步',
    m_fullscreen_view: '纯全屏视口',
    m_iphone_frame: 'iPhone 样机',
    m_di_reconnecting: '正在重连…',
    m_di_pending: '{n} 项操作待确认',
    m_di_running: '{n} 个任务运行中',
    m_di_online: '助手在线',
    m_hud_pending: '待确认：{title}…',
    m_hud_memory: '记忆 ({n})',
    m_divider_today: '今日汇总 · 已自动折叠 {n} 条低优消息',
    m_brief_skills: '· 已启用 {n} 项技能',
    m_context_edit: '原文与改稿 ›',
    m_btn_codex_short: '交给 Codex',
    m_btn_softer_short: '更委婉',
    m_btn_send_short: '确认发送',
    m_expand_short: '展开 ▾',
    m_rest_note: '其余 {n} 项常规待办未刷屏打扰',
    m_go_tasks: '去待办列表 ({n}) →',
    m_tab_tasks: '待办',
    m_tab_runtime: '运行环境',
    m_tab_me: '我',
    m_desk_seg_todo: '待处理 ({n})',
    m_desk_seg_graph: '依赖关系',
    m_desk_seg_feishu: '飞书消息 ({n})',
    m_graph_title: '跨事项依赖关系',
    m_graph_nodes: '{n} 项',
    m_graph_desc: '识别前置依赖事项，一键设置「完成后提醒」，避免在条件未就绪时被反复催促。',
    m_graph_prereq: '前置事项',
    m_graph_unlock: '╰── 完成后解锁下游审批 ──▶',
    m_graph_watched: '已设提醒',
    m_graph_add_watch: '完成后提醒我',
    m_graph_blocked: '等待前置',
    m_feishu_note: '飞书消息只读同步（不会在未经确认时自动发消息）',
    m_has_todo: '有关联待办',
    m_ro_sync: '只读同步',
    m_rt_lead_title: '运行环境与终端确认',
    m_rt_hosts_online: '{n} 台设备在线',
    m_rt_lead_desc: '不在电脑前也能确认测试命令、查看代码改动 Diff 或输入终端验证码。',
    m_perm_Needs_confirm: '待确认',
    m_perm_needs_otp: '需验证码',
    m_perm_running: '运行中',
    m_perm_done: '已完成',
    m_perm_cmd_warn: '请求执行本地隔离命令（联网：{net}）',
    m_perm_allow_once: '仅本次允许',
    m_perm_session: '本会话免问',
    m_perm_reject: '拒绝',
    m_diff_hide: '收起代码改动 ▴',
    m_diff_show: '查看代码改动 (+14 -2) ▾',
    m_pty_btn: '打开终端 >_',
    m_me_sub_themes: '颜色主题',
    m_me_sub_memory: '偏好记忆',
    m_me_sub_conns: '应用连接',
    m_me_sub_pages: '常用看板',
    m_me_sync_sub: '当前助手：{name} · 桌面与手机实时同步',
    m_me_avatar_btn: '形象',
    m_mem_quick_title: '添加一条个人偏好或习惯',
    m_mem_quick_ph: '例如：每周三上午专注写代码，不安排会议…',
    m_conn_off: '关闭',
    m_conn_read: '仅读取',
    m_conn_interact: '允许起草与操作',
    m_dir_back_daily: '返回日常',
  },

  en: {
    app_title_desk: 'SupaMec · Personal AI Assistant & Tasks',
    app_title_mobile: 'SupaMec Mobile · Pocket AI Assistant',
    boot_greeting: 'Hello — connecting local services, memory preferences, and runtimes…',
    frozen_banner: 'All outbound messages are paused. Queue cleared — read-only checks and draft edits remain available.',
    resume_send: 'Resume Sending',
    core_error: 'Cannot connect to local service: {msg}',

    // Rail & Brand
    rail_aria: 'Runtimes and Personal Space',
    rail_expand: 'Expand Left Runtime Rail (⌘⇧B)',
    rail_theme_tip: 'Preferences: Color Theme (⌘K ⌘T)',
    rail_lang_tip: 'Switch Language (中文 / English)',
    rail_settings_tip: 'Settings & Secret Vault (⌘,)',
    rail_me_tip: '{name} · Personal Space (⌘0 · Right-click for avatar)',
    me_short: 'Me',
    host_local: 'Local',
    status_offline: 'Offline',
    status_online: 'Online',
    status_pending_run: '{run} Running · {blk} Action',
    status_pending_only: '{blk} Action',
    status_running_only: '{run} Running',

    // Sidebar
    live_new_report: '● Digest',
    live_badge: 'ONLINE',
    mec_default_role: 'Your Mec',
    mec_sub_ready: '{tab} ready · Priorities & direct chat',
    mec_sub_default: 'Your Mec · Priorities & direct chat',
    mec_chip_memory: 'Memory',
    mec_chip_skills: 'Skills',
    mec_chip_digest: 'Digest',
    rename_tip: 'Double-click or click ✎ to rename your assistant',
    avatar_tip: 'Click to customize avatar & persona',
    role_pill: 'Personal AI',
    role_pill_tip: 'Customize {name} avatar and role',

    tasks_title: 'Tasks',
    tasks_all_clear: 'All Clear',
    tasks_sub_blocked: '{n} awaiting confirm · All tasks & board',
    tasks_sub_running: '{n} in progress · All tasks & board',
    tasks_sub_default: 'All tasks & dependency board',

    active_sessions: 'Active Sessions',
    agent_library: 'Templates ({n})',
    feishu_chats: 'Lark / Feishu Chats (Read-only)',
    draft_tag: '[Draft]',
    feishu_group_ro: 'Group chat · Read-only sync',
    feishu_dm_ro: 'Direct message · Read-only sync',
    has_pending_dot: 'Has linked open task',

    // Pulse & HUD
    pulse_filter: 'Smart Filter: {n} low-priority pings muted',
    pulse_subagent: 'Background task: {title}',
    pulse_sandbox_ready: 'All local & remote runtimes ready',
    pulse_memory: 'Memory: {n} preferences active · Private',

    hud_filter: 'Smart Filter: <strong>{n}</strong> low-priority pings muted',
    hud_sandbox: 'Background: <strong>{n}</strong> sandbox session active',
    hud_memory: 'Memory: <strong>{n}</strong> preferences · Private',
    hud_go_tasks: 'View all tasks ({n}) →',

    // Header Actions
    btn_mobile_ui: 'Mobile UI',
    btn_mobile_tip: 'Open style-matched Mobile Companion preview',
    btn_mem_skills: 'Memory & Skills',
    btn_open_digest: 'Daily Digest',
    btn_stop: 'Pause Send',
    btn_stopped: 'Paused',
    btn_stop_tip: 'Pause all outbound messages immediately',
    btn_privacy_tip: 'Toggle screen privacy veil',
    privacy_title: 'Screen Privacy Enabled',
    privacy_desc: 'Active conversations and tasks are blurred. Click below to reveal.',
    privacy_resume: 'Reveal Screen',

    // Mec Stage Stream & Cards
    briefing_title: '{name} · Priority Summary',
    read_full_digest: 'Read full digest →',
    briefing_lead_has_top: '{headline} I muted and grouped <strong>{saved}</strong> repetitive follow-ups for you. Most urgent right now is <strong>{top}</strong> below — delegate a quick check or confirm the reply right here:',
    briefing_lead_clear: '{headline} I muted <strong>{saved}</strong> low-priority pings. All priority items are currently clear.',

    prio_01: 'Priority #01',
    prio_02: 'Up Next #02',
    synced_from: 'Synced · {sor}',
    card_default_desc: 'Synced with latest source messages and repo status. Ask an agent to review or confirm & send reply.',
    send_to_prefix: 'Send to · {target}',
    edit_by_voice_hint: 'Ask below to tweak wording or tone',
    btn_ask_codex: 'Ask Codex to Review',
    btn_softer_tone: 'Softer Tone',
    btn_view_context: 'View Context',
    btn_confirm_send: 'Confirm & Send ⌘↵',
    btn_confirm_send_short: 'Confirm & Send',
    btn_expand_inline: 'Expand inline ▾',
    rest_items_note: '{n} more routine tasks tucked in your list to avoid noise',
    rest_items_cta: 'Open Tasks list or Board view →',

    core_reminder: 'Reminder #{id}',
    ref_label: 'Policy ref: {refs}',
    ref_short: 'Source: {ref}',
    none: 'None',
    btn_view_item: 'View task details →',
    btn_view_reason: 'Why this reminder?',

    // Omnibar
    qpa_codex_top: '@Codex review top priority',
    qpa_change_sla: 'Set chat reminder to {h}h',
    qpa_remember: '/remember Save preference',
    qpa_why_apr: 'Why remind APR_801?',
    qpa_cmd_codex: '让 Codex 先检查 {title}',
    qpa_cmd_sla: '把聊天提醒时限改为 {h} 小时',
    qpa_cmd_remember: '记住 No release reviews after Friday 14:00',
    qpa_cmd_apr: '上次为什么提醒 APR_801？',
    omnibar_placeholder: 'Talk to {name}: ask anything, @Codex to delegate, tweak draft, or say "remember…"',
    omnibar_placeholder_mobile: 'Ask {name}, @Codex, or "remember…"',

    // Brain Drawer
    brain_drawer_title: '{name} · Memory & Skills',
    brain_drawer_sub: 'Saved preferences, active skills, and connected apps',
    btn_collapse: 'Close',
    btn_close_esc: 'Close Esc',
    btn_close: 'Close',
    btn_done: 'Done',
    btn_cancel: 'Cancel',
    tab_memory_cnt: 'Memory ({n})',
    tab_skills_cnt: 'Skills ({n})',
    tab_conns_cnt: 'Apps ({n})',
    btn_open_full_md: 'Open full Memory.md editor →',
    btn_open_full_skills: 'Manage all skills & templates →',
    btn_open_full_conns: 'Manage app permissions →',

    // Desk / Tasks Stage
    tasks_synced_ok: 'Live Synced',
    tasks_sync_partial: 'Partial Sync',
    tasks_header_sub: '{raw} open items{merged} · Daily Digest available in {name}',
    tasks_merged_part: ' · {n} duplicate pings grouped',
    sub_list: 'List',
    sub_board: 'Board',
    btn_sim_incoming: 'Simulate New Reply',
    btn_sim_incoming_tip: 'Simulate a new incoming message that pauses stale drafts',

    sort_leverage: 'High Impact',
    sort_quick: 'Quick Wins',
    sort_deadline: 'Longest Waiting',

    drawer_context_title: 'Original Context & Sources',
    drawer_context_sub: 'Synced from local service',

    // Daily Digest
    digest_eyebrow: 'SupaMec · Daily Digest',
    digest_title: 'Daily Digest',
    digest_lead_tag: 'Highlights',
    digest_changes_tag: 'Recent Updates',
    digest_todo_tag: 'Top Priorities',
    digest_quiet_tag: 'Handled Quietly',
    digest_open_in_tasks: 'Open in Tasks',
    digest_locate_board: 'Locate on Board',
    digest_empty_todo: 'No open priorities right now',

    // Undo & Modals
    undo_sending_to: 'Sending to {target}',
    btn_undo: 'Undo',
    toast_undone: 'Send canceled',
    toast_sent_recorded: 'Reply logged (demo mode — not sent externally)',
    merge_modal_title: 'Merge into a single task?',
    merge_confirm_btn: 'Merge Tasks',

    // Command Palette & Theme Quick Pick
    palette_placeholder: 'Type a command or ask {name} directly (Enter to send)…',
    cmd_theme: 'Preferences: Color Theme (Current: {name})',
    cmd_theme_json: 'Preferences: Import VS Code Theme JSON / Customize Colors',
    cmd_lang_toggle: 'Language: 切换为简体中文 (Switch to Chinese)',
    cmd_mobile: 'Open SupaMec Mobile Companion UI (/mobile)',
    cmd_me_space: 'Toggle "Me" Personal Space (⌘0)',
    cmd_pages: 'Me · Boards & Docs',
    cmd_routines: 'Me · Automations',
    cmd_skills: 'Me · Skills & Agent Templates',
    cmd_conns: 'Me · Connected Apps',
    cmd_memory: 'Me · Preferences & Memory.md',
    cmd_tasks_list: 'Go to Tasks · List View (⌘1)',
    cmd_tasks_board: 'Go to Tasks · Dependency Board (⌘2)',
    cmd_mec_home: 'Go to {name} Home Stage (⌘3)',
    cmd_profile: 'Customize Avatar, Name & Assistant Persona',
    cmd_vault: 'Open Secret Vault',
    cmd_settings: 'Open Settings (⌘,)',
    cmd_toggle_rail: 'Toggle Left Runtime Rail (⌘⇧B)',

    qp_search_ph: 'Select Color Theme (↑↓ or hover for live preview, Enter to confirm, Esc to revert)',
    qp_hint_left: 'VS Code Color Theme Quick Pick · Zero-reload preview',
    qp_hint_right: '↑↓ Preview · ↵ Apply',
    qp_group_light: 'Light Themes',
    qp_group_dark: 'Dark Themes',
    qp_group_hc: 'High Contrast',
    qp_active_badge: 'Active',
    qp_auto_os: 'Auto-switch with system light/dark mode',
    qp_import_link: 'Import VS Code JSON / Custom tokens →',
    toast_theme_changed: 'Color theme set to {name}',

    // Mobile Specific
    m_back_desk: 'Desktop',
    m_studio_title: 'SupaMec Mobile',
    m_studio_badge: 'Live Synced',
    m_fullscreen_view: 'Full Viewport',
    m_iphone_frame: 'iPhone Frame',
    m_di_reconnecting: 'Reconnecting…',
    m_di_pending: '{n} Action Needed',
    m_di_running: '{n} Running',
    m_di_online: 'Assistant Online',
    m_hud_pending: 'Confirm: {title}…',
    m_hud_memory: 'Memory ({n})',
    m_divider_today: 'Today · {n} low-priority pings muted automatically',
    m_brief_skills: '· {n} skills active',
    m_context_edit: 'Context & Edit ›',
    m_btn_codex_short: 'Ask Codex',
    m_btn_softer_short: 'Softer',
    m_btn_send_short: 'Send',
    m_expand_short: 'Expand ▾',
    m_rest_note: '{n} routine items tucked in Tasks',
    m_go_tasks: 'Open Tasks ({n}) →',
    m_tab_tasks: 'Tasks',
    m_tab_runtime: 'Runtimes',
    m_tab_me: 'Me',
    m_desk_seg_todo: 'To Do ({n})',
    m_desk_seg_graph: 'Dependencies',
    m_desk_seg_feishu: 'Chats ({n})',
    m_graph_title: 'Cross-Task Dependencies',
    m_graph_nodes: '{n} items',
    m_graph_desc: 'Spot blocking prerequisites and set a 1-tap reminder so you only get pinged once upstream finishes.',
    m_graph_prereq: 'Blocker',
    m_graph_unlock: '╰── Unlocks downstream approval ──▶',
    m_graph_watched: 'Reminder Set',
    m_graph_add_watch: 'Remind When Done',
    m_graph_blocked: 'Waiting',
    m_feishu_note: 'Read-only synced chats (never sends messages without your confirmation)',
    m_has_todo: 'Linked Task',
    m_ro_sync: 'Read-only',
    m_rt_lead_title: 'Runtimes & Terminal Approvals',
    m_rt_hosts_online: '{n} hosts online',
    m_rt_lead_desc: 'Approve sandboxed test runs, inspect code diffs, or enter OTP codes away from your desk.',
    m_perm_Needs_confirm: 'Confirm',
    m_perm_needs_otp: 'Needs OTP',
    m_perm_running: 'Running',
    m_perm_done: 'Completed',
    m_perm_cmd_warn: 'Sandbox command approval (network: {net})',
    m_perm_allow_once: 'Allow Once',
    m_perm_session: 'Allow for Session',
    m_perm_reject: 'Deny',
    m_diff_hide: 'Hide Code Diff ▴',
    m_diff_show: 'View Code Diff (+14 -2) ▾',
    m_pty_btn: 'Terminal >_',
    m_me_sub_themes: 'Themes',
    m_me_sub_memory: 'Memory',
    m_me_sub_conns: 'Apps',
    m_me_sub_pages: 'Boards',
    m_me_sync_sub: 'Assistant: {name} · Synced across Desktop & Mobile',
    m_me_avatar_btn: 'Persona',
    m_mem_quick_title: 'Save a quick preference',
    m_mem_quick_ph: 'e.g. Keep Wednesday mornings meeting-free for architecture…',
    m_conn_off: 'Off',
    m_conn_read: 'Read-only',
    m_conn_interact: 'Draft & Act',
    m_dir_back_daily: 'Back',
  },
}

// Natural Chinese cleanup replacements for any dynamic server/Core strings
const ZH_NATURAL_REPLACEMENTS = [
  ['你的超级老兄 · 幕僚长与任务路由器', '你的 Mec'],
  ['幕僚长与任务路由器', '个人 AI 助手'],
  ['你的随身超级老兄', '你的随身 Mec'],
  ['你的超级老兄', '你的 Mec'],
  ['超级老兄', 'Mec'],
  ['老兄', 'Mec'],
  ['主动汇报、重点拍板与全局对话统管', '今日重点汇总、待办处理与随时对话'],
  ['主动汇报与全局统管', '重点汇总与随时对话'],
  ['幕僚台', '待办'],
  ['幕僚编排', '处理建议'],
  ['幕僚长', 'Mec'],
  ['幕僚', 'Mec'],
  ['待我拍板', '待处理'],
  ['待拍板', '待处理'],
  ['拍板', '确认'],
  ['证据详情', '原文与上下文'],
  ['完整证据', '原文与上下文'],
  ['证据时间线', '消息与状态记录'],
  ['证据', '来源'],
  ['同一事态', '同一事项'],
  ['完整事态', '事项详情'],
  ['事态', '事项'],
  ['批准外发', '确认发送'],
  ['直接签发', '确认发送'],
  ['签发', '发送'],
  ['外发门禁', '自动发送'],
  ['感知漏斗', '智能过滤'],
  ['双脑记忆', '偏好记忆'],
  ['双脑', '偏好记忆'],
  ['仅演示 WAL，不真发', '演示环境不实际发送'],
  ['本窗口', '本时段'],
  ['自动完结', '自动完成'],
]

// Exact & pattern English translations for dynamic server/Core seed strings
const EN_EXACT = new Map([
  ['我', 'Me'],
  ['我的 Super Agent', 'My Personal Workspace'],
  ['技术负责人 · 研发平台', 'Tech Lead · Platform Engineering'],
  ['你的 Mec', 'Your Mec'],
  ['你的随身 Mec', 'Your Pocket Mec'],
  ['你的 Mec · 个人 AI 助手', 'Your Mec · Personal AI Assistant'],
  ['个人 AI 助手', 'Personal AI Assistant'],
  ['你的超级老兄 · 幕僚长与任务路由器', 'Your Mec'],
  ['幕僚长与任务路由器', 'Personal AI Assistant'],
  ['小林', 'Lin'],
  ['小周', 'Zhou'],
  ['发布 A 工作群', 'Release A Team'],
  ['发布 A', 'Release A'],
  ['研发项目', 'Core Repo'],
  ['当前快照', 'Live Snapshot'],
  ['SupaMec 清线暖彩（默认）', 'SupaMec Ligne Claire (Default)'],
  ['巴黎 × 达喀尔 Ligne Claire 多色粉彩渐变', 'Paris × Dakar Ligne Claire multi-hue pastel'],
  ['极简冷白工程工作台 · Primer 蓝与清爽灰阶', 'Crisp white engineering workspace · Primer Blue'],
  ['经典护眼羊皮纸阅读配色 · 低蓝光长时专注', 'Warm parchment palette for long reading sessions'],
  ['晨曦松林玫瑰粉雾 · 温柔低反差美学', 'Soft morning rose mist · gentle low-contrast tones'],
  ['SupaMec 达喀尔夜航（默认深色）', 'SupaMec Dakar Night (Default Dark)'],
  ['夜航驾驶舱微光渐变 · 朱砂余烬与雷达薄荷', 'Nocturnal cockpit glow · Vermilion & Radar Mint'],
  ['VS Code 官方默认现代深色 · #1F1F1F 与 #0078D4', 'Official VS Code default dark · #1F1F1F & #0078D4'],
  ['社区高人气摩卡粉彩夜色 · Peach × Mauve × Teal', 'Beloved pastel dark palette · Peach × Mauve × Teal'],
  ['东京午夜深蓝霓虹 · 清透蓝青对比', 'Midnight indigo with crisp neon blue & teal'],
  ['VS Code 无障碍纯黑高对比度 · 锐利青橙边界', 'Accessible pure-black high contrast with cyan/amber borders'],
  ['MR!17 超时重试预审与单测', 'MR!17 retry limit review & race test'],
  ['小林合并请求预核与起草', 'Verify & draft combined reply for Lin'],
  ['排查 SwiftUI Canvas 缩放抖动', 'Debug SwiftUI Canvas zoom jitter'],
  ['发布 A 实时追踪页', 'Release A Live Tracker'],
  ['每日早晚报 · 活刊', 'Daily Digest Archive'],
  ['每日简报 · 归档', 'Daily Digest Archive'],
  ['MR!17 边界与重试复核页', 'MR!17 Retry & Boundary Review'],
  ['初始设定', 'Initial preference'],
  ['对话指令', 'Saved from chat'],
  ['自动观察 · 飞书会话', 'Observed from Lark chats'],
  ['昨晚自动整理 · 待办', 'Auto-distilled · Tasks'],
  ['昨晚自动整理 · 幕僚台', 'Auto-distilled · Tasks'],
  ['昨晚自动整理 · 对话沉淀', 'Auto-distilled · Chat'],
  ['飞书消息与群聊', 'Lark / Feishu Chats'],
  ['飞书 Lark', 'Lark / Feishu'],
  ['飞书审批中心', 'Lark Approvals'],
  ['飞书审批', 'Lark Approvals'],
  ['Codebase 代码与 MR', 'Codebase Git & MRs'],
  ['Codebase & Git', 'Codebase & Git'],
  ['开发机 SSH 隧道 (bj02)', 'Remote Devbox SSH (bj02)'],
  ['devbox-bj-02 节点', 'devbox-bj-02 Node'],
  ['企业日历与日程', 'Work Calendar'],
  ['Mac 日历与本地文件', 'Mac Calendar & Local Files'],
  ['邮件摘要网关', 'Email Digest'],
  ['MCP 工具扩展', 'MCP Extensions'],
  ['待处理', 'To Do'],
  ['已完成', 'Completed'],
  ['已自动完结', 'Completed'],
  ['等待对方', 'Waiting'],
  ['已推迟', 'Snoozed'],
  ['待前置完成', 'Blocked'],
  ['产出待审', 'Ready to Review'],
  ['上下文变更', 'Context Updated'],
  ['当前状态：已完成', 'Status: Completed'],
  ['当前状态：等待前置事项完成', 'Status: Waiting on prerequisite'],
  ['当前状态：本人已推迟', 'Status: Snoozed'],
  ['当前责任人：我', 'Assignee: You'],
  ['当前责任人：我（需亲办审批）', 'Assignee: You (manual approval)'],
  ['等待本人有效审批结论', 'Awaiting your review'],
  ['去飞书审批中心处理', 'Open in Lark Approvals'],
  ['打开 Codebase MR', 'Open Codebase MR'],
])

const EN_PATTERNS = [
  [/^本期简报\s*\((.+)\)$/, 'Digest ($1)'],
  [/^本(?:窗口|时段)\s*(\d+)\s*项自动完(?:结|成)，当前\s*(\d+)\s*项待(?:我拍板|处理)。?$/, '$1 completed automatically · $2 items need your review'],
  [/^本(?:窗口|时段)记录\s*(\d+)\s*项(?:变化|更新)，当前\s*(\d+)\s*项待(?:我拍板|处理)。?$/, '$1 updates in this window · $2 items need your review'],
  [/^当前\s*(\d+)\s*项待(?:我拍板|处理)。?$/, '$1 items awaiting your review'],
  [/^研发项目\s*·\s*(.+)$/, 'Core Repo · $1'],
  [/^发布 A\s*·\s*小林（(\d+)\s*项合并）$/, 'Release A · Lin ($1 grouped)'],
  [/^发布 A\s*·\s*小周$/, 'Release A · Zhou'],
  [/^发布 A\s*·\s*(.+)$/, 'Release A · $1'],
  [/^(?:拟发往|发送至)\s*·\s*(.+?)(?:（.*）)?$/, 'To · $1'],
  [/^当前责任人：(.+)$/, 'Assignee: $1'],
  [/^已归并\s*(\d+)\s*条请求$/, '$1 requests grouped'],
  [/^等待超过\s*(\d+)h$/, 'Waiting > $1h'],
  [/^已逾\s*(\d+)h$/, 'Waiting $1h'],
  [/^已合并\s*(\d+)\s*→\s*1\s*条$/, 'Grouped $1 → 1'],
  [/^收到，(.+?) 我先安排 Codex 只读预审 diff 与边界用例，稍后同步评审结论。$/, 'Got it — I asked Codex to review $1 diff and edge-case tests first, and will share the summary shortly.'],
  [/^好的，(.+?) 我已核对完毕，按约定推进。$/, 'Looks good — I have reviewed $1, proceeding as agreed.'],
  [/^单据\s*(.+?)\s*我已收到，按咱们\s*(\d+)\s*小时审批约定\s*确认前置变更后我去飞书审批里处理。$/, 'Received $1 — per our $2h turnaround target, I will complete it in Lark Approvals right after the prerequisite MR lands.'],
  [/^小林，(.+?) 我合并一起看。方便的话把最新材料链接发我一下，按咱们 (\d+) 小时约定 今天下班前给你明确结论。$/, 'Hi Lin — reviewing your items together. Feel free to drop the latest sheet link, and per our $2h window I will get back to you before EOD.'],
  [/^担任研发平台技术负责人，每天 09:30 至 12:00 为深度工作时段.*$/, 'Platform Tech Lead; 09:30–12:00 is deep-work focus time — batch non-urgent pings into afternoon digests.'],
  [/^后端核心仓 backend-core 托管在远程开发机 devbox-bj-02.*$/, 'Core repo backend-core runs on devbox-bj-02; always run go test -race on retry/concurrency changes.'],
  [/^本周最高优先级是推进发布 A 灰度与 MR!17 安全合入.*$/, 'Top goal this week: ship Release A canary and land MR!17 safely before approving APR_801.'],
  [/^正在推进 SupaMec 纯 SwiftUI 桌面端与 ACP 协议接入.*$/, 'Building native SwiftUI SupaMec macOS app with ACP runtime protocol alongside Web interactive desk.'],
  [/^对外回复与周报习惯先给 1 句明确结论.*$/, 'Keep replies concise: lead with a 1-line clear conclusion, followed by key risks and timeline.'],
  [/^小林发送周报核对后常在 10 分钟内补发 v2 数据表链接.*$/, 'Lin often follows up with a v2 spreadsheet link within 10 mins — verify latest link before sending reply.'],
]

function readStoredMode() {
  try {
    const direct = localStorage.getItem(LOCALE_KEY)
    if (direct === 'zh' || direct === 'en' || direct === 'system') return direct
    const prefs = JSON.parse(localStorage.getItem(PREFS_KEY) || '{}')
    if (prefs.language === 'zh' || prefs.language === 'en' || prefs.language === 'system') return prefs.language
  } catch {}
  return 'zh'
}

function writeStoredMode(mode) {
  try {
    localStorage.setItem(LOCALE_KEY, mode)
    const prefs = JSON.parse(localStorage.getItem(PREFS_KEY) || '{}')
    prefs.language = mode
    localStorage.setItem(PREFS_KEY, JSON.stringify(prefs))
  } catch {}
}

let currentMode = readStoredMode()
const subs = new Set()

export function getLanguageMode() {
  return currentMode
}

export function getLang() {
  if (currentMode === 'en') return 'en'
  if (currentMode === 'zh') return 'zh'
  const nav = (typeof navigator !== 'undefined' ? navigator.language : 'zh-CN') || 'zh-CN'
  return nav.toLowerCase().startsWith('en') ? 'en' : 'zh'
}

export function isEn() {
  return getLang() === 'en'
}

export function syncHtmlLang() {
  if (typeof document === 'undefined') return
  const en = isEn()
  document.documentElement.lang = en ? 'en' : 'zh-CN'
  document.documentElement.dataset.lang = en ? 'en' : 'zh'
}

export function setLanguageMode(mode) {
  const next = mode === 'en' || mode === 'zh' || mode === 'system' ? mode : 'zh'
  currentMode = next
  writeStoredMode(next)
  syncHtmlLang()
  subs.forEach((fn) => {
    try { fn(getLang(), currentMode) } catch {}
  })
}

export function toggleLanguage() {
  const next = isEn() ? 'zh' : 'en'
  setLanguageMode(next)
  return next
}

export function onLanguageChange(fn) {
  subs.add(fn)
  return () => subs.delete(fn)
}

export function t(key, vars = {}) {
  const lang = getLang()
  let tpl = DICT[lang]?.[key] ?? DICT.zh[key] ?? key
  for (const [k, v] of Object.entries(vars)) {
    tpl = tpl.replaceAll(`{${k}}`, String(v ?? ''))
  }
  return tpl
}

export function tx(raw) {
  if (raw == null || raw === '') return ''
  let s = String(raw)
  if (!isEn()) {
    for (const [bad, good] of ZH_NATURAL_REPLACEMENTS) {
      if (s.includes(bad)) s = s.replaceAll(bad, good)
    }
    return s
  }
  const trimmed = s.trim()
  if (EN_EXACT.has(trimmed)) return EN_EXACT.get(trimmed)
  // First normalize stiff zh terms so regex patterns match both old and new strings
  let norm = trimmed
  for (const [bad, good] of ZH_NATURAL_REPLACEMENTS) {
    if (norm.includes(bad)) norm = norm.replaceAll(bad, good)
  }
  if (EN_EXACT.has(norm)) return EN_EXACT.get(norm)
  for (const [re, rep] of EN_PATTERNS) {
    if (re.test(norm)) return norm.replace(re, rep)
  }
  // Substring phrase polish for mixed sentences in English mode
  return norm
    .replaceAll('发布 A 工作群', 'Release A Team')
    .replaceAll('发布 A', 'Release A')
    .replaceAll('研发项目', 'Core Repo')
    .replaceAll('小林', 'Lin')
    .replaceAll('小周', 'Zhou')
    .replaceAll('已启用', 'Enabled')
    .replaceAll('已挂载', 'Active')
    .replaceAll('只读感知', 'Read-only')
    .replaceAll('可交互', 'Interactive')
    .replaceAll('已关闭', 'Disabled')
    .replaceAll('昨晚自动整理', 'Auto-distilled')
}

syncHtmlLang()
