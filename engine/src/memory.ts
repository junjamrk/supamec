import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import type {
  CommandRunner,
  ReadCapabilityProbe,
  ReposConfig,
  ServiceConfig,
  TriggersConfig,
  UserProfileTrait,
} from './types.js';

export const MEMORY_FILE_NAMES = [
  'SOUL.md',
  'CODING_SOUL.md',
  'USER.md',
  'CONTACTS.md',
  'REPOS.md',
  'ROUTINES.md',
  'MEMORY.md',
  'AUTONOMY.md',
  'WATCHERS.md',
  'KNOWLEDGE_INDEX.md',
] as const;

export type MemoryFileName = (typeof MEMORY_FILE_NAMES)[number];

export interface MemoryFileSnapshot {
  name: MemoryFileName;
  path: string;
  content: string;
  updated_at: number;
}

export interface DiscoveredIdentity {
  userName?: string;
  openId?: string;
  avatarUrl?: string;
  appId?: string;
  activeProfile: string;
  userReady: boolean;
  botReady: boolean;
  bytedUsername?: string;
  email?: string;
  discoveredAt: number;
}

export interface RoutineSpec {
  id: string;
  title: string;
  schedule: string; // e.g. 'daily@09:30', 'weekday@18:00', 'fri@16:00'
  instruction: string;
  enabled: boolean;
  silentWhenEmpty: boolean;
}

export interface ContactTierState {
  pinnedChats: Array<{ chat_id: string; name?: string }>;
  vipIds: string[];
  watchedChats: string[];
  mutedChats: string[];
  alertChats: string[];
  chatNames?: Record<string, string>;
}

export interface BootstrapReport {
  bootstrapped: boolean;
  identity: DiscoveredIdentity;
  readCapabilities?: ReadCapabilityProbe;
  discoveredRepos: ServiceConfig[];
  contacts: ContactTierState;
  routines: RoutineSpec[];
  soulSeededFromHistory: boolean;
  updatedFiles: MemoryFileName[];
}

export interface MemorySearchHit {
  file: MemoryFileName;
  line: number;
  snippet: string;
  score: number;
}

const DEFAULT_TEMPLATES: Record<MemoryFileName, string> = {
  'SOUL.md': [
    '# SOUL — 本人数字分身语气与表达画像',
    '',
    '## 核心说话风格',
    '- 结论先行，直接给判断或下一步动作，不铺垫客套寒暄（不用“您好”“很高兴为您服务”等 AI 腔）。',
    '- 句式短促自然，技术名词（PR / MR / Oncall / Case / 单测 / 回滚）保持中英混排原貌。',
    '- 对齐问题时先摆事实与代码/日志证据，不确定处只追问最关键的 1 个变量。',
    '',
    '## 演化记录（来自真实回复与改稿 Diff）',
    '',
  ].join('\n'),
  'CODING_SOUL.md': [
    '# CODING_SOUL — 个人研发风格与工程惯例画像',
    '',
    '## 代码与架构偏好',
    '- 优先最小侵入、高内聚模块化改动，保持类型严格、错误路径显式可测。',
    '- 涉及外部写操作（发布/发消息/提 PR）坚持机械门禁与可回滚设计。',
    '',
    '## 测试与验证惯例',
    '- 改完必跑 typecheck 与聚焦单测，拒绝无验证交付。',
    '',
    '## 四源研发脉搏提炼（自动更新）',
    '',
  ].join('\n'),
  'USER.md': [
    '# USER — 本人身份与偏好',
    '',
    '## 自动识别身份',
    '- 状态：待首次自动探测（启动时通过 lark-cli / bytedcli 自动补齐，无需手填）',
    '',
    '## 协作与决策偏好',
    '- 读与调研完全自由；对外发消息、提 PR、改工单或线上变更一律走 ≤5 行卡片确认。',
    '',
  ].join('\n'),
  'CONTACTS.md': [
    '# CONTACTS — 关注圈分层与高频协作关系',
    '',
    '## Tier 1 主动感知会话（置顶 / VIP / 显式盯防）',
    '',
    '## 显式静音会话（0 Token 跳过）',
    '',
    '## 识别到的告警群',
    '',
  ].join('\n'),
  'REPOS.md': [
    '# REPOS — 本地代码仓自动索引与路由绑定',
    '',
    '## 已发现仓库',
    '',
    '## 会话与模块绑定',
    '',
  ].join('\n'),
  'ROUTINES.md': [
    '# ROUTINES — 日常主动巡检习惯（支持在对话中直接口头增删改）',
    '',
    '- [enabled] id=morning-focus | schedule=weekday@09:30 | silent_empty=true | 早间重点：检查今日会议冲突/缺口与未闭环拍板事项，无实质风险保持静默',
    '- [enabled] id=evening-closeout | schedule=weekday@18:00 | silent_empty=true | 下班前兜底：检查今日待回重要私聊/@我与承诺未闭环项，无漏项保持静默',
    '',
  ].join('\n'),
  'MEMORY.md': [
    '# MEMORY — 长期事实、业务上下文与对话共创记忆',
    '',
    '## 长期事实与约定',
    '',
  ].join('\n'),
  'AUTONOMY.md': [
    '# AUTONOMY — SuperAgent 自然自主行事准则（AB 融合白盒）',
    '',
    '## 全局状态',
    '- 自动代办：运行中（随时可通过顶栏 `⏸ 暂停自动代办` 一键收紧为全部先请示）',
    '',
    '## 开机默认自主准则',
    '- **直接替你办完并汇报**：事实确定性 >= 85%、有明确代码/文档/日历/历史依据、动作可逆、非老板/外部租户/百人大群、且未触碰 4 条硬红线 → 后台直接以本人无痕身份回复，并在 `🏠 主分身` 发绿色回执卡（可撤回、可一键点「下次这类先问我」）。',
    '- **主动发 1-Click 决策卡请示你**：涉及排期/DDL/人力承诺、审批/线上变更/事故定性、`@所有人`、跨私聊隐私信息，或拿不准/老板与外部对话 → 先给 1–3 个一键方案由你点选。',
    '',
    '## 你的个性化行事准则（自动同步）',
    '',
  ].join('\n'),
  'WATCHERS.md': [
    '# WATCHERS — 🔭 白盒动态盯盘雷达（与 SQLite live_watchers 实时双向同步）',
    '',
    '## 正在盯盘（Active）',
    '- （暂无活跃盯盘钩子；在对话中直接说「帮我盯着…」或在飞书发出期待跟进消息时会自动挂起）',
    '',
    '## 已暂停 / 近期触发',
    '',
  ].join('\n'),
  'KNOWLEDGE_INDEX.md': [
    '# KNOWLEDGE_INDEX — 🧠 PageIndex × LLM Wiki 长期记忆主目录',
    '',
    '> 推理检索协议：先读本主目录定位相关知识源 `source_id` 与 `[[wiki]]`，再读取 `index/<source_id>.tree.json` 的分层语义节点与精确 `file_path:start_line-end_line` 锚点，避免全量塞入上下文。',
    '',
    '## 已沉淀知识源',
    '- （暂无已沉淀记忆；直接向分身粘贴飞书文档/Codebase MR/本地代码路径或代码片段即可自动入库）',
    '',
  ].join('\n'),
};

function safeJsonParse(raw: string): Record<string, unknown> | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // ignore
  }
  return null;
}

function sanitizeSlug(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fa5_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40) || 'item';
}

export function inferRepoCommands(repoDir: string): {
  test_cmd: string;
  focused_test_cmd: string;
  lint_cmd?: string;
  keywords: string[];
} {
  const name = basename(repoDir);
  const keywords = new Set<string>([name]);
  const pkgPath = join(repoDir, 'package.json');
  if (existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as {
        name?: string;
        scripts?: Record<string, string>;
      };
      if (pkg.name) {
        keywords.add(pkg.name.replace(/^@[^/]+\//, ''));
      }
      const scripts = pkg.scripts ?? {};
      const testCmd = scripts.test ? 'npm test' : 'node --test';
      const lintCmd = scripts.lint
        ? 'npm run lint'
        : scripts.typecheck
          ? 'npm run typecheck'
          : undefined;
      return {
        test_cmd: testCmd,
        focused_test_cmd: testCmd,
        ...(lintCmd ? { lint_cmd: lintCmd } : {}),
        keywords: [...keywords],
      };
    } catch {
      // fall through
    }
  }

  if (existsSync(join(repoDir, 'pyproject.toml')) || existsSync(join(repoDir, 'pytest.ini'))) {
    return {
      test_cmd: 'python3 -m unittest',
      focused_test_cmd: 'python3 -m unittest {{test_file}}',
      keywords: [...keywords],
    };
  }

  if (existsSync(join(repoDir, 'go.mod'))) {
    return {
      test_cmd: 'go test ./...',
      focused_test_cmd: 'go test ./...',
      keywords: [...keywords],
    };
  }

  if (existsSync(join(repoDir, 'Cargo.toml'))) {
    return {
      test_cmd: 'cargo test',
      focused_test_cmd: 'cargo test',
      keywords: [...keywords],
    };
  }

  return {
    test_cmd: 'npm test',
    focused_test_cmd: 'npm test',
    keywords: [...keywords],
  };
}

export function discoverGitRepositories(scanRoots: string[], maxRepos = 120): ServiceConfig[] {
  const seenPaths = new Set<string>();
  const seenIds = new Set<string>();
  const discovered: ServiceConfig[] = [];
  const skipNames = new Set([
    'node_modules',
    '.git',
    'dist',
    'build',
    '.build',
    'Library',
    'Applications',
    'Pictures',
    'Movies',
    'Music',
    '.Trash',
    'worktrees',
  ]);

  const visit = (dir: string, depth: number): void => {
    if (discovered.length >= maxRepos || depth > 2) return;
    let resolvedDir: string;
    try {
      resolvedDir = resolve(dir);
      if (!existsSync(resolvedDir) || !statSync(resolvedDir).isDirectory()) return;
    } catch {
      return;
    }

    if (existsSync(join(resolvedDir, '.git'))) {
      if (!seenPaths.has(resolvedDir)) {
        seenPaths.add(resolvedDir);
        const inferred = inferRepoCommands(resolvedDir);
        let baseId = sanitizeSlug(basename(resolvedDir));
        if (seenIds.has(baseId)) {
          let suffix = 2;
          while (seenIds.has(`${baseId}-${suffix}`)) suffix++;
          baseId = `${baseId}-${suffix}`;
        }
        seenIds.add(baseId);
        discovered.push({
          id: baseId,
          repo: resolvedDir,
          match: {
            alert_services: [basename(resolvedDir)],
            keywords: inferred.keywords,
          },
          test_cmd: inferred.test_cmd,
          focused_test_cmd: inferred.focused_test_cmd,
          ...(inferred.lint_cmd ? { lint_cmd: inferred.lint_cmd } : {}),
        });
      }
      return;
    }

    if (depth === 2) return;
    let entries: string[] = [];
    try {
      entries = readdirSync(resolvedDir);
    } catch {
      return;
    }
    for (const entry of entries) {
      if (discovered.length >= maxRepos) break;
      if (entry.startsWith('.') || skipNames.has(entry)) continue;
      visit(join(resolvedDir, entry), depth + 1);
    }
  };

  for (const root of scanRoots) {
    if (discovered.length >= maxRepos) break;
    visit(root, 0);
  }
  return discovered;
}

export function extractStyleTraitsFromMessages(texts: string[]): string[] {
  const clean = texts
    .map((t) => t.replace(/\s+/g, ' ').trim())
    .filter((t) => t.length >= 2 && t.length <= 300 && !/^\[.+\]$/.test(t));
  if (clean.length < 3) return [];

  const avgLen = Math.round(clean.reduce((acc, s) => acc + s.length, 0) / clean.length);
  const endsWithPeriodCount = clean.filter((s) => /[。.!！]$/.test(s)).length;
  const usesBilingualTech = clean.filter((s) => /[A-Za-z]{2,}/.test(s) && /[\u4e00-\u9fa5]/.test(s)).length;
  const usesConciseAck = clean.filter((s) => /^(好|好的|收到|ok|OK|可以|行|没问题|我看看|稍等)/.test(s)).length;

  const traits: string[] = [];
  if (avgLen <= 22) {
    traits.push(`日常单条回复偏短促干练（历史均值约 ${avgLen} 字），直奔主题不写长篇客套。`);
  } else if (avgLen <= 55) {
    traits.push(`日常回复以 1–2 句结论+原因的紧凑表达为主（历史均值约 ${avgLen} 字）。`);
  } else {
    traits.push(`回复习惯结构化拆点说明背景与结论（历史均值约 ${avgLen} 字）。`);
  }

  if (endsWithPeriodCount / clean.length < 0.35) {
    traits.push('飞书即时消息末尾通常省略句号，语气自然口语化。');
  }
  if (usesBilingualTech / clean.length >= 0.3) {
    traits.push('习惯自然中英混排保留工程术语原词，不生硬翻译技术缩写。');
  }
  if (usesConciseAck >= 2) {
    traits.push('确认事项时偏好简洁直接的起手词（如“好 / 可以 / 我看下”），不绕弯子。');
  }
  return traits;
}

const PLEASANTRY_PATTERNS: Array<{ label: string; re: RegExp }> = [
  { label: '您好', re: /您好[，,！!：:\s]*/ },
  { label: '你好', re: /你好[，,！!：:\s]*/ },
  { label: '不好意思', re: /不好意思[，,！!：\s]*/ },
  { label: '麻烦您', re: /麻烦您/ },
  { label: '非常感谢', re: /非常感谢[，,！!。\s]*/ },
  { label: '很高兴', re: /很高兴为您[^\n，,。]*/ },
  { label: '辛苦了', re: /辛苦了?[，,！!。\s]*/ },
  { label: '感谢反馈', re: /感谢(?:您的?)?反馈/ },
  { label: '祝好', re: /祝好[！!。\s]*/ },
];

/**
 * P1-5: Distills 1-3 concrete, evidence-backed writing rules from ALL draft edit diffs
 * collected during the day (removed pleasantries, length compression/expansion, punctuation,
 * pronoun formality shifts).
 */
export function synthesizeStyleRulesFromDiffs(
  samples: Array<{ original: string; edited: string }>,
): string[] {
  const valid = samples.filter(
    (s) =>
      typeof s.original === 'string' &&
      typeof s.edited === 'string' &&
      s.original.trim().length > 0 &&
      s.edited.trim().length > 0 &&
      s.original !== s.edited,
  );
  if (valid.length === 0) return [];

  const rules: string[] = [];

  // 1. Removed pleasantries / formal filler phrases
  const removedPleasantries = new Map<string, number>();
  for (const s of valid) {
    for (const p of PLEASANTRY_PATTERNS) {
      if (p.re.test(s.original) && !p.re.test(s.edited)) {
        removedPleasantries.set(p.label, (removedPleasantries.get(p.label) ?? 0) + 1);
      }
    }
  }
  if (removedPleasantries.size > 0) {
    const topRemoved = [...removedPleasantries.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 3)
      .map(([lbl]) => `「${lbl}」`)
      .join('、');
    rules.push(`回复删去客套寒暄词（如${topRemoved}），开门见山直接给结论`);
  }

  // 2. Formal-to-casual pronoun shift ("您" -> "你")
  const softenedPronoun = valid.filter(
    (s) => s.original.includes('您') && !s.edited.includes('您') && s.edited.includes('你'),
  ).length;
  if (softenedPronoun > 0) {
    rules.push('称呼同事统一用「你」不用生疏的「您」');
  }

  // 3. Length change ratio across all edits
  const origTotal = valid.reduce((acc, s) => acc + s.original.trim().length, 0);
  const editTotal = valid.reduce((acc, s) => acc + s.edited.trim().length, 0);
  if (origTotal > 0) {
    const ratio = editTotal / origTotal;
    if (ratio <= 0.72) {
      const cutPct = Math.max(10, Math.round((1 - ratio) * 100));
      const avgEditLen = Math.round(editTotal / valid.length);
      rules.push(`回复显著更精简（今日 ${valid.length} 次改稿平均压缩 ${cutPct}%，终稿约 ${avgEditLen} 字）`);
    } else if (ratio >= 1.35) {
      const addPct = Math.round((ratio - 1) * 100);
      rules.push(`回复倾向补充更多背景或具体步骤（今日改稿平均扩充 ${addPct}%）`);
    }
  }

  // 4. Trailing period removal
  const droppedPeriod = valid.filter(
    (s) => /[。\.]$/.test(s.original.trim()) && !/[。\.]$/.test(s.edited.trim()),
  ).length;
  if (droppedPeriod >= Math.max(1, Math.ceil(valid.length * 0.5)) && rules.length < 3) {
    rules.push('飞书短消息末尾习惯省略句号，语气偏自然口语');
  }

  // Fallback when edits are stylistic rewrites not matched by heuristics above
  if (rules.length === 0) {
    const latest = valid[0]!;
    rules.push(
      `贴合改稿用词习惯（如把「${latest.original.trim().slice(0, 22)}」改为「${latest.edited.trim().slice(0, 26)}」）`,
    );
  }

  return rules.slice(0, 3);
}

export interface RepoMemoryBinding {
  service_id: string;
  alert_service?: string;
  soc_rule?: string;
  meego_module?: string;
  keyword?: string;
  chat_id?: string;
  chat_name?: string;
}

export function parseRepoBindingsMarkdown(markdown: string): RepoMemoryBinding[] {
  const bindings: RepoMemoryBinding[] = [];
  for (const rawLine of markdown.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith('-')) continue;
    const repoMatch = line.match(/\brepo=([^\s|]+)/);
    if (!repoMatch?.[1]) continue;
    const serviceId = repoMatch[1].trim();
    const readField = (key: string): string | undefined => {
      const m = line.match(new RegExp(`\\b${key}=([^|\\n]+)`));
      return m?.[1]?.trim() || undefined;
    };
    bindings.push({
      service_id: serviceId,
      alert_service: readField('alert_service'),
      soc_rule: readField('soc_rule'),
      meego_module: readField('meego_module'),
      keyword: readField('keyword'),
      chat_id: readField('chat_id'),
      chat_name: readField('chat_name'),
    });
  }
  return bindings;
}

export function parseRoutinesMarkdown(markdown: string): RoutineSpec[] {
  const routines: RoutineSpec[] = [];
  const lineRe =
    /^-\s*\[(enabled|disabled|x|\s)\]\s*id=([^\s|]+)\s*\|\s*schedule=([^\s|]+)(?:\s*\|\s*silent_empty=(true|false))?\s*\|\s*(.+)$/i;
  for (const rawLine of markdown.split(/\r?\n/)) {
    const line = rawLine.trim();
    const m = line.match(lineRe);
    if (!m) continue;
    const flag = (m[1] ?? '').toLowerCase();
    const enabled = flag === 'enabled' || flag === 'x';
    const id = (m[2] ?? '').trim();
    const schedule = (m[3] ?? '').trim();
    const silentWhenEmpty = (m[4] ?? 'true').toLowerCase() !== 'false';
    const rest = (m[5] ?? '').trim();
    const colonIdx = rest.search(/[:：]/);
    const title = colonIdx > 0 ? rest.slice(0, colonIdx).trim() : id;
    const instruction = colonIdx > 0 ? rest.slice(colonIdx + 1).trim() : rest;
    if (id && schedule && instruction) {
      routines.push({ id, title, schedule, instruction, enabled, silentWhenEmpty });
    }
  }
  return routines;
}

export function serializeRoutineLine(spec: RoutineSpec): string {
  const state = spec.enabled ? 'enabled' : 'disabled';
  const body = spec.title && spec.title !== spec.id ? `${spec.title}：${spec.instruction}` : spec.instruction;
  return `- [${state}] id=${spec.id} | schedule=${spec.schedule} | silent_empty=${spec.silentWhenEmpty ? 'true' : 'false'} | ${body}`;
}

export function parseNaturalSchedule(text: string): string | null {
  const hmMatch = text.match(/(?:(上午|早上|早间|下午|晚上|晚间)\s*)?(\d{1,2})\s*(?:[:：点时]\s*(\d{1,2})?\s*分?)?/);
  let hour = 9;
  let minute = 30;
  if (hmMatch && hmMatch[2]) {
    hour = Number(hmMatch[2]);
    minute = hmMatch[3] ? Number(hmMatch[3]) : 0;
    const period = hmMatch[1] ?? '';
    if ((period.includes('下午') || period.includes('晚')) && hour < 12) {
      hour += 12;
    }
  } else if (/早上|早间|晨会/.test(text)) {
    hour = 9;
    minute = 30;
  } else if (/下班|晚上|晚间/.test(text)) {
    hour = 18;
    minute = 0;
  } else {
    return null;
  }
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59) return null;
  const hh = String(hour).padStart(2, '0');
  const mm = String(minute).padStart(2, '0');

  const weekdayMap: Record<string, string> = {
    一: 'mon',
    二: 'tue',
    三: 'wed',
    四: 'thu',
    五: 'fri',
    六: 'sat',
    日: 'sun',
    天: 'sun',
  };
  const wkMatch = text.match(/(?:每周|周|星期)([一二三四五六日天])/);
  if (wkMatch?.[1] && weekdayMap[wkMatch[1]]) {
    return `${weekdayMap[wkMatch[1]]}@${hh}:${mm}`;
  }
  if (/每天|每日/.test(text)) {
    return `daily@${hh}:${mm}`;
  }
  if (/工作日/.test(text)) {
    return `weekday@${hh}:${mm}`;
  }
  return `weekday@${hh}:${mm}`;
}

export function isRoutineDueAt(schedule: string, nowMs: number): { due: boolean; slotKey: string } {
  const d = new Date(nowMs);
  const dayNames = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'] as const;
  const curDay = dayNames[d.getDay()] ?? 'mon';
  const isWeekday = d.getDay() >= 1 && d.getDay() <= 5;

  const m = schedule.trim().toLowerCase().match(/^(daily|weekday|workday|mon|tue|wed|thu|fri|sat|sun)@(\d{1,2}):(\d{2})$/);
  if (!m) return { due: false, slotKey: '' };
  const cadence = m[1]!;
  const targetMin = Number(m[2]) * 60 + Number(m[3]);
  const curMin = d.getHours() * 60 + d.getMinutes();

  const dayMatches =
    cadence === 'daily' ||
    ((cadence === 'weekday' || cadence === 'workday') && isWeekday) ||
    cadence === curDay;
  if (!dayMatches) return { due: false, slotKey: '' };

  // Within [targetMin, targetMin + 15min] window once per calendar day (fits 20s poll cadence without spilling into quiet windows)
  const due = curMin >= targetMin && curMin <= targetMin + 15;
  const y = d.getFullYear();
  const mo = String(d.getMonth() + 1).padStart(2, '0');
  const da = String(d.getDate()).padStart(2, '0');
  return {
    due,
    slotKey: `${y}-${mo}-${da}:${schedule}`,
  };
}

export function parseContactTiersMarkdown(markdown: string): ContactTierState {
  const pinnedChats: Array<{ chat_id: string; name?: string }> = [];
  const vipIds = new Set<string>();
  const watchedChats = new Set<string>();
  const mutedChats = new Set<string>();
  const alertChats = new Set<string>();
  const chatNames: Record<string, string> = {};

  for (const rawLine of markdown.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith('-')) continue;
    const chatMatch = line.match(/\b(oc_[A-Za-z0-9_-]+)\b/);
    const userMatch = line.match(/\b(ou_[A-Za-z0-9_-]+)\b/);
    const nameMatch = line.match(/name=([^|\n]+)/);
    const parsedName = nameMatch?.[1]?.trim();
    if (chatMatch?.[1] && parsedName) {
      chatNames[chatMatch[1]] = parsedName;
    } else if (userMatch?.[1] && parsedName) {
      chatNames[userMatch[1]] = parsedName;
    }
    if (/\[muted\]|静音|忽略/.test(line) && chatMatch?.[1]) {
      mutedChats.add(chatMatch[1]);
      continue;
    }
    if (/\[alert\]|告警/.test(line) && chatMatch?.[1]) {
      alertChats.add(chatMatch[1]);
      watchedChats.add(chatMatch[1]);
      continue;
    }
    if (/\[pinned\]|置顶/.test(line) && chatMatch?.[1]) {
      pinnedChats.push({
        chat_id: chatMatch[1],
        ...(parsedName ? { name: parsedName } : {}),
      });
      watchedChats.add(chatMatch[1]);
      continue;
    }
    if (/\[watched\]|盯防|关注/.test(line) && chatMatch?.[1]) {
      watchedChats.add(chatMatch[1]);
      continue;
    }
    if (/\[vip\]/i.test(line)) {
      if (chatMatch?.[1]) vipIds.add(chatMatch[1]);
      if (userMatch?.[1]) vipIds.add(userMatch[1]);
    }
  }

  return {
    pinnedChats,
    vipIds: [...vipIds],
    watchedChats: [...watchedChats],
    mutedChats: [...mutedChats],
    alertChats: [...alertChats],
    chatNames,
  };
}

export interface MemoryManagerOptions {
  stateDir: string;
  cmd?: CommandRunner;
  scanRoots?: string[];
  larkCliBin?: string;
  bytedCliBin?: string;
  now?: () => number;
}

export class MemoryManager {
  readonly stateDir: string;
  readonly memoryDir: string;
  readonly avatarCacheDir: string;
  private readonly cmd?: CommandRunner;
  private readonly scanRoots: string[];
  private readonly larkCliBin: string;
  private readonly bytedCliBin: string;
  private readonly now: () => number;
  private cachedIdentity: DiscoveredIdentity | null = null;
  private cachedReadCapabilities: ReadCapabilityProbe | null = null;
  private cachedDiscoveredRepos: ServiceConfig[] = [];
  private readonly labelCache = new Map<string, string>();
  private readonly peerAvatarCache = new Map<string, { url?: string; name?: string; expiresAt: number }>();

  constructor(opts: MemoryManagerOptions) {
    this.stateDir = opts.stateDir;
    this.memoryDir = join(opts.stateDir, 'memory');
    this.avatarCacheDir = join(opts.stateDir, 'cache', 'avatars');
    this.cmd = opts.cmd;
    this.scanRoots = opts.scanRoots ?? [join(homedir(), 'Documents')];
    this.larkCliBin = opts.larkCliBin ?? 'lark-cli';
    this.bytedCliBin = opts.bytedCliBin ?? 'bytedcli';
    this.now = opts.now ?? (() => Date.now());
    this.ensureSeedFiles();
    this.hydrateLabelsFromMemory();
  }

  ensureSeedFiles(): MemoryFileName[] {
    mkdirSync(this.memoryDir, { recursive: true });
    const created: MemoryFileName[] = [];
    for (const name of MEMORY_FILE_NAMES) {
      const filePath = this.resolvePath(name);
      if (!existsSync(filePath)) {
        writeFileSync(filePath, DEFAULT_TEMPLATES[name], 'utf8');
        created.push(name);
      }
    }
    return created;
  }

  resolvePath(name: MemoryFileName): string {
    if (!MEMORY_FILE_NAMES.includes(name)) {
      throw new Error(`Unsupported memory file: ${String(name)}`);
    }
    return join(this.memoryDir, name);
  }

  read(name: MemoryFileName): string {
    this.ensureSeedFiles();
    const p = this.resolvePath(name);
    try {
      return readFileSync(p, 'utf8');
    } catch {
      return DEFAULT_TEMPLATES[name];
    }
  }

  write(
    name: MemoryFileName,
    nextContent: string,
  ): { path: string; previousContent: string; nextContent: string } {
    this.ensureSeedFiles();
    const p = this.resolvePath(name);
    const previousContent = existsSync(p) ? readFileSync(p, 'utf8') : '';
    const normalized = nextContent.endsWith('\n') ? nextContent : `${nextContent}\n`;
    writeFileSync(p, normalized, 'utf8');
    if (name === 'CONTACTS.md') {
      this.hydrateLabelsFromMemory();
    }
    return { path: p, previousContent, nextContent: normalized };
  }

  appendBullet(
    name: MemoryFileName,
    bulletText: string,
    sectionHeading?: string,
  ): { path: string; previousContent: string; nextContent: string; addedLine: string } {
    const cleanBullet = bulletText.trim().replace(/^-\s*/, '');
    if (!cleanBullet) {
      throw new Error('Memory bullet cannot be empty');
    }
    const addedLine = `- ${cleanBullet}`;
    const current = this.read(name);
    if (current.split(/\r?\n/).some((l) => l.trim() === addedLine)) {
      return {
        path: this.resolvePath(name),
        previousContent: current,
        nextContent: current,
        addedLine,
      };
    }

    let nextContent: string;
    if (sectionHeading) {
      const lines = current.split(/\r?\n/);
      const headingIdx = lines.findIndex((l) => l.trim() === sectionHeading.trim());
      if (headingIdx >= 0) {
        let insertAt = headingIdx + 1;
        while (insertAt < lines.length && !lines[insertAt]!.startsWith('## ')) {
          insertAt++;
        }
        while (insertAt > headingIdx + 1 && lines[insertAt - 1]!.trim() === '') {
          insertAt--;
        }
        lines.splice(insertAt, 0, addedLine);
        nextContent = lines.join('\n');
      } else {
        const base = current.endsWith('\n') ? current : `${current}\n`;
        nextContent = `${base}\n${sectionHeading.trim()}\n${addedLine}\n`;
      }
    } else {
      const base = current.endsWith('\n') ? current : `${current}\n`;
      nextContent = `${base}${addedLine}\n`;
    }

    const res = this.write(name, nextContent);
    return { ...res, addedLine };
  }

  listFiles(): MemoryFileSnapshot[] {
    this.ensureSeedFiles();
    return MEMORY_FILE_NAMES.map((name) => {
      const p = this.resolvePath(name);
      let mtime = this.now();
      try {
        mtime = Math.round(statSync(p).mtimeMs);
      } catch {
        // ignore
      }
      return {
        name,
        path: p,
        content: this.read(name),
        updated_at: mtime,
      };
    });
  }

  getContactTiers(): ContactTierState {
    return parseContactTiersMarkdown(this.read('CONTACTS.md'));
  }

  getRoutines(): RoutineSpec[] {
    return parseRoutinesMarkdown(this.read('ROUTINES.md'));
  }

  getIdentity(): DiscoveredIdentity | null {
    return this.cachedIdentity;
  }

  getReadCapabilities(): ReadCapabilityProbe | null {
    return this.cachedReadCapabilities;
  }

  setReadCapabilities(probe: ReadCapabilityProbe): void {
    this.cachedReadCapabilities = probe;
  }

  registerLabel(id: string, name: string): void {
    const k = id.trim();
    const v = name.trim();
    if (k && v && v !== k) {
      this.labelCache.set(k, v);
    }
  }

  resolveLabel(id: string): string | null {
    const k = id.trim();
    if (!k) return null;
    const hit = this.labelCache.get(k);
    if (hit) return hit;
    this.hydrateLabelsFromMemory();
    return this.labelCache.get(k) ?? null;
  }

  getAllLabels(): Record<string, string> {
    this.hydrateLabelsFromMemory();
    return Object.fromEntries(this.labelCache.entries());
  }

  hydrateLabelsFromMemory(): void {
    try {
      const tiers = this.getContactTiers();
      for (const [id, name] of Object.entries(tiers.chatNames ?? {})) {
        if (id && name) this.labelCache.set(id, name);
      }
      for (const p of tiers.pinnedChats) {
        if (p.chat_id && p.name) this.labelCache.set(p.chat_id, p.name);
      }
    } catch {
      // ignore
    }
  }

  recordRepoBinding(opts: {
    serviceId: string;
    alertService?: string;
    socRule?: string;
    meegoModule?: string;
    keyword?: string;
    chatId?: string;
    chatName?: string;
  }): { path: string; previousContent: string; nextContent: string; summary: string } {
    const parts = [`repo=${opts.serviceId}`];
    if (opts.alertService) parts.push(`alert_service=${opts.alertService}`);
    if (opts.socRule) parts.push(`soc_rule=${opts.socRule}`);
    if (opts.meegoModule) parts.push(`meego_module=${opts.meegoModule}`);
    if (opts.keyword) parts.push(`keyword=${opts.keyword}`);
    if (opts.chatId) parts.push(`chat_id=${opts.chatId}`);
    if (opts.chatName) parts.push(`chat_name=${opts.chatName}`);
    if (opts.chatId && opts.chatName) {
      this.registerLabel(opts.chatId, opts.chatName);
    }
    const res = this.appendBullet('REPOS.md', parts.join(' | '), '## 会话与模块绑定');
    const targetDesc =
      opts.alertService ||
      opts.socRule ||
      opts.meegoModule ||
      opts.keyword ||
      opts.chatName ||
      opts.chatId ||
      '路由规则';
    return {
      path: res.path,
      previousContent: res.previousContent,
      nextContent: res.nextContent,
      summary: `已将「${targetDesc}」绑定到仓库 ${opts.serviceId}`,
    };
  }

  applyRepoBindingsFromMemory(repos: ReposConfig): boolean {
    const bindings = parseRepoBindingsMarkdown(this.read('REPOS.md'));
    let changed = false;
    for (const b of bindings) {
      const svc = repos.services.find(
        (s) => s.id === b.service_id || s.id.toLowerCase() === b.service_id.toLowerCase(),
      );
      if (!svc) continue;
      if (b.alert_service) {
        const list = svc.match.alert_services ?? [];
        if (!list.includes(b.alert_service)) {
          svc.match.alert_services = [...list, b.alert_service];
          changed = true;
        }
      }
      if (b.soc_rule) {
        const list = svc.match.soc_rules ?? [];
        if (!list.includes(b.soc_rule)) {
          svc.match.soc_rules = [...list, b.soc_rule];
          changed = true;
        }
      }
      if (b.meego_module) {
        const list = svc.match.meego_modules ?? [];
        if (!list.includes(b.meego_module)) {
          svc.match.meego_modules = [...list, b.meego_module];
          changed = true;
        }
      }
      if (b.keyword) {
        const list = svc.match.keywords ?? [];
        if (!list.includes(b.keyword)) {
          svc.match.keywords = [...list, b.keyword];
          changed = true;
        }
      }
      if (b.chat_id && b.chat_name) {
        this.registerLabel(b.chat_id, b.chat_name);
      }
    }
    return changed;
  }

  async probeReadCapabilities(identity?: DiscoveredIdentity | null): Promise<ReadCapabilityProbe> {
    const ts = this.now();
    const id = identity ?? this.cachedIdentity;
    if (!this.cmd) {
      const fallback: ReadCapabilityProbe = {
        feishu_read: { ok: false, detail: '未配置命令执行器', checked_at: ts },
        bytedcli_read: { ok: false, detail: '未配置命令执行器', checked_at: ts },
      };
      this.cachedReadCapabilities = fallback;
      return fallback;
    }

    let feishuCheck: ReadCapabilityProbe['feishu_read'];
    try {
      const args = ['im', '+chat-list', '--as', 'user', '--page-size', '1', '--json'];
      if (id?.activeProfile) {
        args.push('--profile', id.activeProfile);
      }
      const res = await this.cmd.run(this.larkCliBin, args, { timeoutMs: 8_000 });
      const parsed = safeJsonParse(res.stdout);
      const errObj = (parsed?.error as Record<string, unknown> | undefined) ?? undefined;
      if (res.code === 0 && parsed?.ok !== false && !errObj) {
        feishuCheck = {
          ok: true,
          detail: id?.userName ? `已连通（${id.userName}）` : '已连通（user 身份）',
          checked_at: ts,
        };
      } else {
        const reason =
          (typeof errObj?.message === 'string' && errObj.message) ||
          res.stderr.trim() ||
          res.stdout.trim() ||
          `exit ${res.code}`;
        feishuCheck = {
          ok: false,
          detail: `不可用：${reason.slice(0, 120)}`,
          checked_at: ts,
        };
      }
    } catch (err) {
      feishuCheck = {
        ok: false,
        detail: `探测失败：${err instanceof Error ? err.message : String(err)}`,
        checked_at: ts,
      };
    }

    let bytedCheck: ReadCapabilityProbe['bytedcli_read'];
    try {
      const res = await this.cmd.run(
        this.bytedCliBin,
        ['--no-auto-upgrade', '--json', 'auth', 'status'],
        { timeoutMs: 12_000 },
      );
      const parsed = safeJsonParse(res.stdout);
      const dataObj = (parsed?.data as Record<string, unknown> | undefined) ?? undefined;
      const okFlag =
        (res.code === 0 &&
          parsed?.ok !== false &&
          parsed?.status !== 'error' &&
          !parsed?.error) ||
        (parsed?.status === 'success' && dataObj?.authenticated === true);
      if (okFlag) {
        const bcId = (dataObj?.bytecloud_auth as Record<string, unknown> | undefined)?.identity as
          | Record<string, unknown>
          | undefined;
        const detectedUser =
          id?.bytedUsername ||
          (typeof bcId?.username === 'string' ? bcId.username.trim() : '');
        bytedCheck = {
          ok: true,
          detail: detectedUser ? `已连通（${detectedUser}）` : '已连通',
          checked_at: ts,
        };
      } else {
        const reason = res.stderr.trim() || res.stdout.trim() || `exit ${res.code}`;
        bytedCheck = {
          ok: false,
          detail: `不可用：${reason.slice(0, 120)}`,
          checked_at: ts,
        };
      }
    } catch (err) {
      bytedCheck = {
        ok: false,
        detail: `探测失败：${err instanceof Error ? err.message : String(err)}`,
        checked_at: ts,
      };
    }

    const probe: ReadCapabilityProbe = {
      feishu_read: feishuCheck,
      bytedcli_read: bytedCheck,
    };
    this.cachedReadCapabilities = probe;
    return probe;
  }

  getDiscoveredRepos(): ServiceConfig[] {
    return [...this.cachedDiscoveredRepos];
  }

  setChatTier(
    chatId: string,
    tier: 'watched' | 'muted' | 'alert',
    label?: string,
  ): { path: string; previousContent: string; nextContent: string; summary: string } {
    const cleanId = chatId.trim();
    if (!cleanId) throw new Error('chat_id is required');
    const current = this.read('CONTACTS.md');
    const filteredLines = current
      .split(/\r?\n/)
      .filter((line) => !line.includes(cleanId));
    const cleaned = filteredLines.join('\n');
    this.write('CONTACTS.md', cleaned);

    const tag = tier === 'muted' ? '[muted]' : tier === 'alert' ? '[alert]' : '[watched]';
    const section =
      tier === 'muted'
        ? '## 显式静音会话（0 Token 跳过）'
        : tier === 'alert'
          ? '## 识别到的告警群'
          : '## Tier 1 主动感知会话（置顶 / VIP / 显式盯防）';
    const note = label ? ` | name=${label}` : '';
    if (label) {
      this.registerLabel(cleanId, label);
    }
    const appended = this.appendBullet('CONTACTS.md', `${tag} ${cleanId}${note}`, section);
    return {
      path: appended.path,
      previousContent: current,
      nextContent: appended.nextContent,
      summary:
        tier === 'muted'
          ? `已将群 ${label || cleanId} 设为静默（0 Token 跳过）`
          : tier === 'alert'
            ? `已将群 ${label || cleanId} 标记为告警群`
            : `已将群 ${label || cleanId} 加入 Tier 1 主动盯防`,
    };
  }

  upsertRoutine(
    spec: RoutineSpec,
  ): { path: string; previousContent: string; nextContent: string; routine: RoutineSpec } {
    const current = this.read('ROUTINES.md');
    const lines = current.split(/\r?\n/);
    const serialized = serializeRoutineLine(spec);
    const idToken = `id=${spec.id}`;
    const existingIdx = lines.findIndex((l) => l.includes(idToken));
    if (existingIdx >= 0) {
      lines[existingIdx] = serialized;
    } else {
      lines.push(serialized);
    }
    const written = this.write('ROUTINES.md', lines.filter((l, i, arr) => !(l === '' && arr[i - 1] === '')).join('\n'));
    return { ...written, routine: spec };
  }

  removeRoutine(idOrKeyword: string): {
    removed: boolean;
    path: string;
    previousContent: string;
    nextContent: string;
  } {
    const needle = idOrKeyword.trim().toLowerCase();
    const current = this.read('ROUTINES.md');
    const lines = current.split(/\r?\n/);
    const kept = lines.filter((l) => {
      if (!l.trim().startsWith('- [')) return true;
      return !l.toLowerCase().includes(needle);
    });
    const removed = kept.length !== lines.length;
    const written = removed ? this.write('ROUTINES.md', kept.join('\n')) : {
      path: this.resolvePath('ROUTINES.md'),
      previousContent: current,
      nextContent: current,
    };
    return { removed, ...written };
  }

  search(query: string, limit = 8): MemorySearchHit[] {
    const tokens = query
      .toLowerCase()
      .split(/[\s,，。！？;；|/:：]+/)
      .map((t) => t.trim())
      .filter((t) => t.length >= 2);
    if (tokens.length === 0) return [];

    const hits: MemorySearchHit[] = [];
    for (const name of MEMORY_FILE_NAMES) {
      const lines = this.read(name).split(/\r?\n/);
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i]!.trim();
        if (!line || line.startsWith('#')) continue;
        const lower = line.toLowerCase();
        let score = 0;
        for (const tok of tokens) {
          if (lower.includes(tok)) score += tok.length >= 4 ? 2 : 1;
        }
        if (score > 0) {
          hits.push({
            file: name,
            line: i + 1,
            snippet: line.slice(0, 220),
            score,
          });
        }
      }
    }
    hits.sort((a, b) => b.score - a.score);
    return hits.slice(0, limit);
  }

  buildCompactContext(maxCharsPerFile = 1_200): string {
    const sections: string[] = [];
    for (const name of MEMORY_FILE_NAMES) {
      const raw = this.read(name).trim();
      if (!raw) continue;
      const clipped = raw.length <= maxCharsPerFile ? raw : `${raw.slice(0, maxCharsPerFile)}\n...(已截断)`;
      sections.push(`### ${name}\n${clipped}`);
    }
    return sections.join('\n\n');
  }

  /**
   * Zero-Config Day-0 Self-Discovery:
   * - Probes lark-cli & bytedcli identity automatically (switching to default '' profile when 'supamec' profile is absent).
   * - Discovers Tier 1 pinned chats & VIP groups.
   * - Extracts personal speaking style traits from recent sent replies into SOUL.md.
   * - Indexes local Git repos under scanRoots into REPOS.md and merges with ReposConfig.
   */
  async bootstrap(opts: {
    triggers: TriggersConfig;
    repos: ReposConfig;
    force?: boolean;
    discoverCli?: boolean;
  }): Promise<BootstrapReport> {
    const updatedFiles = new Set<MemoryFileName>();
    const ts = this.now();
    const runCli = opts.discoverCli !== false && Boolean(this.cmd);

    let identity: DiscoveredIdentity = {
      activeProfile: opts.triggers.feishu.app_profile ?? '',
      userReady: false,
      botReady: false,
      ...(opts.triggers.feishu.self_user_id ? { openId: opts.triggers.feishu.self_user_id } : {}),
      discoveredAt: ts,
    };

    if (runCli && this.cmd) {
      identity = await this.probeIdentities(opts.triggers.feishu.app_profile);
      if (
        identity.userReady ||
        identity.botReady ||
        identity.activeProfile !== opts.triggers.feishu.app_profile
      ) {
        opts.triggers.feishu.app_profile = identity.activeProfile;
      }
      if (identity.openId && !opts.triggers.feishu.self_user_id) {
        opts.triggers.feishu.self_user_id = identity.openId;
      }
      if (identity.userName) {
        const curNames = new Set(opts.triggers.meeting.my_names ?? ['我']);
        curNames.add(identity.userName);
        opts.triggers.meeting.my_names = [...curNames];
      }
      if (identity.email && !opts.triggers.meego.requester_email) {
        opts.triggers.meego.requester_email = identity.email;
      }

      const userMd = this.read('USER.md');
      if (opts.force || userMd.includes('待首次自动探测')) {
        const idLines = [
          '# USER — 本人身份与偏好',
          '',
          '## 自动识别身份',
          `- 姓名：${identity.userName ?? '未知'}`,
          `- 飞书 OpenID：${identity.openId ?? (opts.triggers.feishu.self_user_id || '未登录')}`,
          `- 飞书 AppID：${identity.appId ?? '默认'}（profile: ${identity.activeProfile || 'default'}）`,
          ...(identity.bytedUsername ? [`- 字节账号：${identity.bytedUsername}`] : []),
          ...(identity.email ? [`- 邮箱：${identity.email}`] : []),
          '',
          '## 协作与决策偏好',
          '- 读与调研完全自由；对外发消息、提 PR、改工单或线上变更一律走 ≤5 行卡片确认。',
          '',
        ].join('\n');
        this.write('USER.md', idLines);
        updatedFiles.add('USER.md');
      }
    }
    this.cachedIdentity = identity;

    // Local Git repository discovery (fast filesystem scan, zero tokens)
    const discoveredRepos = discoverGitRepositories(this.scanRoots);
    this.cachedDiscoveredRepos = discoveredRepos;
    if (discoveredRepos.length > 0) {
      const existingIds = new Set(opts.repos.services.map((s) => s.id));
      const existingPaths = new Set(opts.repos.services.map((s) => resolve(s.repo)));
      for (const repo of discoveredRepos) {
        if (!existingIds.has(repo.id) && !existingPaths.has(resolve(repo.repo))) {
          opts.repos.services.push(repo);
        }
      }
      const reposMd = this.read('REPOS.md');
      if (opts.force || !reposMd.includes('repo=')) {
        const existingBindingsIdx = reposMd.indexOf('## 会话与模块绑定');
        const preservedBindings =
          existingBindingsIdx >= 0
            ? reposMd.slice(existingBindingsIdx).trimEnd()
            : '## 会话与模块绑定\n';
        const lines = [
          '# REPOS — 本地代码仓自动索引与路由绑定',
          '',
          '## 已发现仓库',
          ...opts.repos.services.map(
            (s) =>
              `- id=${s.id} | repo=${s.repo} | test=${s.test_cmd} | keywords=${(s.match.keywords ?? []).join(',')}`,
          ),
          '',
          preservedBindings,
          '',
        ];
        this.write('REPOS.md', lines.join('\n'));
        updatedFiles.add('REPOS.md');
      }
    }
    this.applyRepoBindingsFromMemory(opts.repos);

    let readCapabilities: ReadCapabilityProbe | undefined;
    if (runCli && this.cmd) {
      readCapabilities = await this.probeReadCapabilities(identity);
    }

    let soulSeededFromHistory = false;
    if (runCli && this.cmd && identity.userReady && identity.openId) {
      const pinnedAdded = await this.discoverPinnedChats(identity.activeProfile);
      if (pinnedAdded) updatedFiles.add('CONTACTS.md');

      const soulMd = this.read('SOUL.md');
      if (opts.force || !soulMd.includes('样本提炼')) {
        soulSeededFromHistory = await this.seedSoulFromSentHistory(
          identity.openId,
          identity.activeProfile,
        );
        if (soulSeededFromHistory) updatedFiles.add('SOUL.md');
      }
    }

    this.hydrateLabelsFromMemory();
    const contacts = this.getContactTiers();
    for (const alertChat of contacts.alertChats) {
      if (!opts.triggers.soc.chats.includes(alertChat)) {
        opts.triggers.soc.chats.push(alertChat);
      }
    }

    return {
      bootstrapped: true,
      identity,
      ...(readCapabilities ? { readCapabilities } : {}),
      discoveredRepos,
      contacts,
      routines: this.getRoutines(),
      soulSeededFromHistory,
      updatedFiles: [...updatedFiles],
    };
  }

  private async probeIdentities(configuredProfile: string): Promise<DiscoveredIdentity> {
    const ts = this.now();
    if (!this.cmd) {
      return { activeProfile: configuredProfile, userReady: false, botReady: false, discoveredAt: ts };
    }

    const tryLarkAuth = async (profile: string): Promise<Record<string, unknown> | null> => {
      const args = ['auth', 'status'];
      if (profile) args.push('--profile', profile);
      const res = await this.cmd!.run(this.larkCliBin, args, { timeoutMs: 6_000 });
      if (res.code !== 0) return null;
      return safeJsonParse(res.stdout);
    };

    let activeProfile = configuredProfile;
    let larkAuth = configuredProfile ? await tryLarkAuth(configuredProfile) : null;
    if (!larkAuth) {
      const defaultAuth = await tryLarkAuth('');
      if (defaultAuth) {
        larkAuth = defaultAuth;
        activeProfile = '';
      }
    }

    const identities = (larkAuth?.identities as Record<string, unknown> | undefined) ?? {};
    const userObj = (identities.user as Record<string, unknown> | undefined) ?? {};
    const botObj = (identities.bot as Record<string, unknown> | undefined) ?? {};

    let userReady = Boolean(userObj.available || userObj.status === 'ready');
    const botReady = Boolean(botObj.available || botObj.status === 'ready');
    let openId = typeof userObj.openId === 'string' ? userObj.openId.trim() : undefined;
    let userName = typeof userObj.userName === 'string' ? userObj.userName.trim() : undefined;
    let avatarUrl =
      typeof userObj.avatarUrl === 'string'
        ? userObj.avatarUrl.trim()
        : typeof userObj.avatar_url === 'string'
          ? userObj.avatar_url.trim()
          : undefined;
    const appId = typeof larkAuth?.appId === 'string' ? larkAuth.appId.trim() : undefined;

    let bytedUsername: string | undefined;
    let email: string | undefined;

    // Probe real HD Feishu user avatar & profile via `lark-cli api GET /open-apis/authen/v1/user_info --as user`
    // with fallback to `lark-cli contact +get-user --as user`!
    if (!avatarUrl) {
      const extractAvatar = (obj: Record<string, unknown> | null): {
        avatar?: string;
        name?: string;
        openId?: string;
        email?: string;
      } => {
        if (!obj) return {};
        const data = (obj.data as Record<string, unknown> | undefined) ?? obj;
        const user = (data.user as Record<string, unknown> | undefined) ?? data;
        const avatarObj = (user.avatar as Record<string, unknown> | undefined) ?? {};
        const candAvatar =
          user.avatar_big ??
          user.avatar_middle ??
          user.avatar_url ??
          user.avatar_thumb ??
          avatarObj.avatar_640 ??
          avatarObj.avatar_240 ??
          avatarObj.avatar_origin ??
          avatarObj.avatar_72;
        const candName = user.name ?? user.en_name ?? user.user_name;
        const candOpenId = user.open_id ?? user.openId;
        const candEmail = user.enterprise_email ?? user.email;
        return {
          avatar: typeof candAvatar === 'string' && candAvatar.trim() ? candAvatar.trim() : undefined,
          name: typeof candName === 'string' && candName.trim() ? candName.trim() : undefined,
          openId: typeof candOpenId === 'string' && candOpenId.trim() ? candOpenId.trim() : undefined,
          email: typeof candEmail === 'string' && candEmail.trim() ? candEmail.trim() : undefined,
        };
      };

      try {
        const infoArgs = ['api', 'GET', '/open-apis/authen/v1/user_info', '--as', 'user'];
        if (activeProfile) infoArgs.push('--profile', activeProfile);
        const infoRes = await this.cmd.run(this.larkCliBin, infoArgs, { timeoutMs: 6_000 });
        if (infoRes.code === 0) {
          const parsed = extractAvatar(safeJsonParse(infoRes.stdout));
          if (parsed.avatar) avatarUrl = parsed.avatar;
          if (!userName && parsed.name) userName = parsed.name;
          if (!openId && parsed.openId) openId = parsed.openId;
          if (!email && parsed.email) email = parsed.email;
          if (parsed.openId || parsed.avatar || parsed.name) userReady = true;
        }
      } catch {
        // fall through to contact +get-user
      }

      if (!avatarUrl) {
        try {
          const getArgs = ['contact', '+get-user', '--as', 'user'];
          if (openId) getArgs.push('--user-id', openId);
          getArgs.push('--json');
          if (activeProfile) getArgs.push('--profile', activeProfile);
          const getRes = await this.cmd.run(this.larkCliBin, getArgs, { timeoutMs: 6_000 });
          if (getRes.code === 0) {
            const parsed = extractAvatar(safeJsonParse(getRes.stdout));
            if (parsed.avatar) avatarUrl = parsed.avatar;
            if (!userName && parsed.name) userName = parsed.name;
            if (!openId && parsed.openId) openId = parsed.openId;
            if (!email && parsed.email) email = parsed.email;
            if (parsed.openId || parsed.avatar || parsed.name) userReady = true;
          }
        } catch {
          // optional best-effort
        }
      }
    }

    try {
      const bytedRes = await this.cmd.run(
        this.bytedCliBin,
        ['--no-auto-upgrade', '--json', 'auth', 'status'],
        { timeoutMs: 12_000 },
      );
      if (bytedRes.code === 0) {
        const parsed = safeJsonParse(bytedRes.stdout);
        const data = (parsed?.data as Record<string, unknown> | undefined) ?? parsed ?? {};
        const bcIdentity = (data.bytecloud_auth as Record<string, unknown> | undefined)?.identity as
          | Record<string, unknown>
          | undefined;
        const rawUser =
          data.username ??
          data.user ??
          (data.userInfo as Record<string, unknown> | undefined)?.username ??
          bcIdentity?.username;
        const rawEmail =
          data.email ??
          (data.userInfo as Record<string, unknown> | undefined)?.email ??
          bcIdentity?.email;
        if (typeof rawUser === 'string' && rawUser.trim()) {
          bytedUsername = rawUser.trim();
          email =
            typeof rawEmail === 'string' && rawEmail.trim()
              ? rawEmail.trim()
              : `${bytedUsername}@bytedance.com`;
        }
      }
    } catch {
      // optional best-effort
    }

    if (openId && userName) {
      this.registerLabel(openId, userName);
    }

    return {
      userName,
      openId,
      avatarUrl,
      appId,
      activeProfile,
      userReady,
      botReady,
      bytedUsername,
      email,
      discoveredAt: ts,
    };
  }

  setPeerAvatarUrl(openId: string, url: string, name?: string): void {
    const cleanId = openId.trim();
    if (!cleanId) return;
    if (name?.trim()) this.registerLabel(cleanId, name.trim());
    this.peerAvatarCache.set(cleanId, {
      url: url.trim() || undefined,
      name: name?.trim(),
      expiresAt: this.now() + 6 * 3_600_000,
    });
  }

  async resolveAvatarInfo(target: string): Promise<{
    url?: string;
    label: string;
    isSelf: boolean;
  }> {
    const clean = target.trim();
    const id = this.cachedIdentity;
    const isSelf =
      clean === 'me' ||
      clean === 'self' ||
      Boolean(id?.openId && clean === id.openId);
    if (isSelf) {
      return {
        url: id?.avatarUrl,
        label: id?.userName || id?.bytedUsername || '我',
        isSelf: true,
      };
    }

    const label = this.resolveLabel(clean) || clean;
    const cached = this.peerAvatarCache.get(clean);
    if (cached && cached.expiresAt > this.now()) {
      return {
        url: cached.url,
        label: cached.name || label,
        isSelf: false,
      };
    }

    if (this.cmd && id?.userReady && /^ou_[A-Za-z0-9_-]+$/.test(clean)) {
      try {
        const args = [
          'api',
          'GET',
          `/open-apis/contact/v3/users/${clean}?user_id_type=open_id`,
          '--as',
          'user',
        ];
        if (id.activeProfile) args.push('--profile', id.activeProfile);
        const res = await this.cmd.run(this.larkCliBin, args, { timeoutMs: 5_000 });
        if (res.code === 0) {
          const parsed = safeJsonParse(res.stdout);
          const data = (parsed?.data as Record<string, unknown> | undefined) ?? parsed ?? {};
          const user = (data.user as Record<string, unknown> | undefined) ?? data;
          const av = (user.avatar as Record<string, unknown> | undefined) ?? {};
          const urlRaw =
            av.avatar_240 ?? av.avatar_640 ?? av.avatar_origin ?? av.avatar_72 ?? user.avatar_url;
          const nmRaw = user.name ?? user.en_name;
          const foundUrl = typeof urlRaw === 'string' && urlRaw.trim() ? urlRaw.trim() : undefined;
          const foundName = typeof nmRaw === 'string' && nmRaw.trim() ? nmRaw.trim() : undefined;
          if (foundName) this.registerLabel(clean, foundName);
          this.peerAvatarCache.set(clean, {
            url: foundUrl,
            name: foundName,
            expiresAt: this.now() + 6 * 3_600_000,
          });
          return {
            url: foundUrl,
            label: foundName || label,
            isSelf: false,
          };
        }
      } catch {
        // cache negative probe briefly so we don't hammer CLI
      }
      this.peerAvatarCache.set(clean, {
        url: undefined,
        name: undefined,
        expiresAt: this.now() + 10 * 60_000,
      });
    }

    return {
      url: undefined,
      label,
      isSelf: false,
    };
  }

  private async discoverPinnedChats(profile: string): Promise<boolean> {
    if (!this.cmd) return false;
    try {
      const args = ['im', '+feed-shortcut-list', '--as', 'user', '--json'];
      if (profile) args.push('--profile', profile);
      const res = await this.cmd.run(this.larkCliBin, args, { timeoutMs: 8_000 });
      if (res.code !== 0) return false;
      const parsed = safeJsonParse(res.stdout);
      const data = (parsed?.data as Record<string, unknown> | undefined) ?? parsed ?? {};
      const rawItems = Array.isArray(data.items)
        ? data.items
        : Array.isArray(data.shortcuts)
          ? data.shortcuts
          : [];
      let changed = false;
      for (const item of rawItems.slice(0, 20)) {
        if (!item || typeof item !== 'object') continue;
        const rec = item as Record<string, unknown>;
        const detail = (rec.detail as Record<string, unknown> | undefined) ?? {};
        const chatId = String(rec.feed_card_id ?? rec.chat_id ?? detail.chat_id ?? '').trim();
        if (!/^oc_/.test(chatId)) continue;
        const name = String(detail.name ?? rec.name ?? '').trim();
        const current = this.read('CONTACTS.md');
        if (!current.includes(chatId)) {
          this.appendBullet(
            'CONTACTS.md',
            `[pinned] ${chatId}${name ? ` | name=${name}` : ''}`,
            '## Tier 1 主动感知会话（置顶 / VIP / 显式盯防）',
          );
          changed = true;
        }
      }
      return changed;
    } catch {
      return false;
    }
  }

  private async seedSoulFromSentHistory(openId: string, profile: string): Promise<boolean> {
    if (!this.cmd) return false;
    try {
      const listArgs = [
        'im',
        '+chat-list',
        '--types=p2p,group',
        '--sort-type',
        'ByActiveTimeDesc',
        '--as',
        'user',
        '--json',
      ];
      if (profile) listArgs.push('--profile', profile);
      const listRes = await this.cmd.run(this.larkCliBin, listArgs, { timeoutMs: 8_000 });
      if (listRes.code !== 0) return false;
      const parsed = safeJsonParse(listRes.stdout);
      const data = (parsed?.data as Record<string, unknown> | undefined) ?? parsed ?? {};
      const chats = Array.isArray(data.items) ? data.items : [];
      const selfTexts: string[] = [];

      for (const rawChat of chats.slice(0, 3)) {
        if (!rawChat || typeof rawChat !== 'object') continue;
        const chatId = String((rawChat as Record<string, unknown>).chat_id ?? '').trim();
        if (!chatId) continue;
        const msgArgs = ['im', '+chat-messages-list', '--chat-id', chatId, '--as', 'user', '--no-reactions', '--json'];
        if (profile) msgArgs.push('--profile', profile);
        const msgRes = await this.cmd.run(this.larkCliBin, msgArgs, { timeoutMs: 8_000 });
        if (msgRes.code !== 0) continue;
        const msgParsed = safeJsonParse(msgRes.stdout);
        const msgData = (msgParsed?.data as Record<string, unknown> | undefined) ?? msgParsed ?? {};
        const items = Array.isArray(msgData.items)
          ? msgData.items
          : Array.isArray(msgData.messages)
            ? msgData.messages
            : [];
        for (const m of items) {
          if (!m || typeof m !== 'object') continue;
          const row = m as Record<string, unknown>;
          const sender =
            typeof row.sender_id === 'string'
              ? row.sender_id
              : String((row.sender as Record<string, unknown> | undefined)?.id ?? '');
          if (sender !== openId) continue;
          const rawText = typeof row.text === 'string' ? row.text : '';
          if (rawText.trim()) selfTexts.push(rawText.trim());
        }
        if (selfTexts.length >= 25) break;
      }

      const traits = extractStyleTraitsFromMessages(selfTexts);
      if (traits.length === 0) return false;
      for (const trait of traits) {
        this.appendBullet('SOUL.md', `[样本提炼] ${trait}`, '## 演化记录（来自真实回复与改稿 Diff）');
      }
      return true;
    } catch {
      return false;
    }
  }

  updateCodingSoulSummary(
    bullets: string[],
    todayNarrative?: string,
  ): { path: string; previousContent: string; nextContent: string; updated: boolean } {
    const cleanBullets = bullets
      .map((b) => b.trim().replace(/^-\s*/, ''))
      .filter(Boolean);
    const current = this.read('CODING_SOUL.md');
    const heading = '## 四源研发脉搏提炼（自动更新）';
    const headingIdx = current.indexOf(heading);
    const prefix =
      headingIdx >= 0
        ? current.slice(0, headingIdx).trimEnd()
        : current.trimEnd();
    const lines: string[] = [prefix, '', heading];
    if (todayNarrative && todayNarrative.trim()) {
      lines.push(`- 今日研发脉络：${todayNarrative.trim()}`);
    }
    for (const b of cleanBullets.slice(0, 12)) {
      lines.push(`- ${b}`);
    }
    lines.push('');
    const nextContent = lines.join('\n');
    if (nextContent === current || nextContent + '\n' === current) {
      return {
        path: this.resolvePath('CODING_SOUL.md'),
        previousContent: current,
        nextContent: current,
        updated: false,
      };
    }
    const res = this.write('CODING_SOUL.md', nextContent);
    return { ...res, updated: true };
  }

  /**
   * Parses human-readable traits from SOUL.md / CODING_SOUL.md / USER.md / CONTACTS.md
   * so normal users can browse, add, or 1-click delete what the digital twin knows about them
   * without touching raw Markdown files!
   */
  listUserProfileTraits(): UserProfileTrait[] {
    const sources: Array<{
      file: MemoryFileName;
      section: UserProfileTrait['section'];
      label: string;
    }> = [
      { file: 'SOUL.md', section: 'style', label: '沟通风格' },
      { file: 'CODING_SOUL.md', section: 'coding', label: '研发与代码习惯' },
      { file: 'USER.md', section: 'identity', label: '个人与工作节奏' },
      { file: 'CONTACTS.md', section: 'contacts', label: '重点联系人与群' },
    ];
    const traits: UserProfileTrait[] = [];
    for (const src of sources) {
      const content = this.read(src.file);
      if (!content) continue;
      const lines = content.split(/\r?\n/);
      lines.forEach((rawLine, idx) => {
        const trimmed = rawLine.trim();
        if (!trimmed.startsWith('- ')) return;
        const body = trimmed.slice(2).trim();
        if (!body || body.startsWith('（暂无') || body.startsWith('(暂无')) return;
        // Skip internal placeholder template guidance lines
        if (/^默认|自动同步|占位/.test(body) && body.length < 24) return;
        let displayText = body.replace(/^\[(?:样本提炼|自动学习)\]\s*/, '');
        if (src.file === 'CONTACTS.md') {
          const chatMatch = displayText.match(
            /^\[(watched|muted|boss|vip|normal)\]\s+([^\s|]+)(?:\s*\|\s*name=(.+))?$/i,
          );
          if (chatMatch) {
            const tier = chatMatch[1]!.toLowerCase();
            const rawId = chatMatch[2]!.trim();
            const name = chatMatch[3]?.trim() || rawId;
            const tierLabel =
              tier === 'watched'
                ? '重点关注（不再挡掉）'
                : tier === 'muted'
                  ? '静默挡掉（不打扰）'
                  : tier === 'boss'
                    ? '老板 / 上级（一律先问我）'
                    : tier === 'vip'
                      ? '重要联系人'
                      : '普通关注';
            displayText = `${tierLabel}：${name}`;
          }
        }
        traits.push({
          id: `${src.file}:${idx}`,
          section: src.section,
          section_label: src.label,
          file: src.file,
          text: displayText,
          line_index: idx,
        });
      });
    }
    return traits;
  }

  addUserProfileTrait(
    section: UserProfileTrait['section'],
    text: string,
  ): { ok: boolean; trait?: UserProfileTrait; traits: UserProfileTrait[] } {
    const clean = text.trim().replace(/^-\s*/, '');
    if (!clean) return { ok: false, traits: this.listUserProfileTraits() };
    const fileMap: Record<UserProfileTrait['section'], MemoryFileName> = {
      style: 'SOUL.md',
      coding: 'CODING_SOUL.md',
      identity: 'USER.md',
      contacts: 'CONTACTS.md',
    };
    const file = fileMap[section] ?? 'SOUL.md';
    this.appendBullet(file, clean);
    const traits = this.listUserProfileTraits();
    const added = traits.find((t) => t.file === file && t.text.includes(clean));
    return { ok: true, trait: added, traits };
  }

  removeUserProfileTrait(traitId: string): { ok: boolean; traits: UserProfileTrait[] } {
    const colon = traitId.indexOf(':');
    if (colon <= 0) return { ok: false, traits: this.listUserProfileTraits() };
    const fileName = traitId.slice(0, colon) as MemoryFileName;
    const lineIdx = Number(traitId.slice(colon + 1));
    if (!MEMORY_FILE_NAMES.includes(fileName) || !Number.isInteger(lineIdx) || lineIdx < 0) {
      return { ok: false, traits: this.listUserProfileTraits() };
    }
    const content = this.read(fileName);
    const lines = content.split(/\r?\n/);
    if (lineIdx >= lines.length || !lines[lineIdx]?.trim().startsWith('- ')) {
      return { ok: false, traits: this.listUserProfileTraits() };
    }
    lines.splice(lineIdx, 1);
    this.write(fileName, lines.join('\n'));
    return { ok: true, traits: this.listUserProfileTraits() };
  }
}
