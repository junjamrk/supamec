import raw from './proto-data.local.json';

export type RawItem = {
  id: string;
  category: string;
  title: string;
  counterparty: string;
  firstSeen: string;
  sor: string;
  verified: string;
  replied: string;
  inDoubao: string;
  inOld: string;
  label: string;
  priority: string;
  evidence: string;
  confidence: string;
  msgIds: string[];
};

export type MsgBody = { kind: 'text'; text: string } | { kind: 'card'; title: string; lines: string[] };
export type Msg = { id: string; chat: string; sender: string; self: boolean; at: number; body: MsgBody };
export type Chat = { id: string; name: string; type: number };

export type Group = 'pending' | 'waiting' | 'done' | 'life' | 'noise';
export type Verification =
  | { state: 'fresh'; text: string; at: string }
  | { state: 'failed'; text: string; reason: string }
  | { state: 'unverified'; text: string };

export type Item = RawItem & {
  group: Group;
  prio: 0 | 1 | 2 | 3;
  verification: Verification;
  link?: string;
  batchKey?: string;
};

const data = raw as unknown as { builtAt: string; items: RawItem[]; chats: Record<string, Chat>; messages: Record<string, Msg> };

export const chats = data.chats;
export const messages = data.messages;
export const builtAt = data.builtAt;

const CATEGORY_NAME: Record<string, string> = {
  approval: '审批',
  security: '安全',
  mr: 'MR',
  oncall: 'Oncall',
  build: '构建',
  ops: '运维',
  alert: '告警',
  'chat-commitment': '会话',
  life: '生活',
  noise: '噪音',
};
export const categoryName = (c: string) => CATEGORY_NAME[c] ?? c;

function deriveGroup(r: RawItem): Group {
  const label = r.label.replace(/\s/g, '');
  if (label) {
    if (label.startsWith('噪音')) return 'noise';
    if (label.startsWith('需处理')) return r.category === 'life' ? 'life' : 'pending';
    if (label.startsWith('已处理')) return /等|待对方|待他|复核/.test(r.evidence) ? 'waiting' : 'done';
  }
  if (r.category === 'noise' || r.category === 'alert') return 'noise';
  if (r.category === 'life') return 'life';
  if (/finish|已完成|已合入|已关闭|部署成功|发布完成/.test(r.verified + r.title)) return 'done';
  if (r.replied.startsWith('是')) return 'waiting';
  return 'pending';
}

function derivePrio(r: RawItem, group: Group): 0 | 1 | 2 | 3 {
  const m = r.priority.match(/P?([0-3])/);
  if (m) return Number(m[1]) as 0 | 1 | 2 | 3;
  if (group !== 'pending') return 3;
  if (r.category === 'security' && /逾期|高危/.test(r.title)) return 0;
  if (r.category === 'approval' || r.category === 'mr') return 1;
  if (r.category === 'chat-commitment') return 1;
  return 2;
}

function deriveVerification(v: string): Verification {
  if (/^不可验证/.test(v)) {
    const scope = v.match(/missing scope ([\w:]+)/)?.[1];
    const notFound = /NotFound/i.test(v);
    return {
      state: 'failed',
      text: scope ? `无法查证 · 缺 ${scope}` : notFound ? '无法查证 · 系统查无此项' : '无法查证',
      reason: v,
    };
  }
  const at = v.match(/@\s*(\d{2}-\d{2}\s+\d{2}:\d{2}|\d{2}:\d{2})/)?.[1];
  if (at && !/^未查询/.test(v)) {
    const state = v.split(/[；;：:]/)[0]?.trim() ?? '';
    return { state: 'fresh', text: state, at };
  }
  return { state: 'unverified', text: '未查证' };
}

function deriveLink(r: RawItem): string | undefined {
  const url = r.sor.match(/https?:\/\/[^\s|)）]+/)?.[0] ?? r.sor.match(/[\w.-]+\.bytedance\.net\/[^\s|)）]+/)?.[0];
  if (url) return url.startsWith('http') ? url : `https://${url}`;
  const bpm = r.sor.match(/BPM\s+(\d{6,})/)?.[1];
  if (bpm) return `https://bpm.bytedance.net/record/${bpm}`;
  const risk = r.sor.match(/ByteSOC risk ([0-9a-f]{16,})/)?.[1];
  if (risk) return `https://soc.bytedance.net/risk-manager/my-risk/${risk}`;
  const flow = r.sor.match(/[Ff]low\s*`?(\d{9,})/)?.[1];
  if (flow) return `https://cloud.bytedance.net/oncall/lark/flow?id=${flow}`;
  const mr = (r.sor + ' ' + r.title).match(/([\w.-]+\/[\w.-]+)\s*!(\d+)/);
  if (mr) return `https://code.byted.org/${mr[1]}/merge_requests/${mr[2]}`;
  return undefined;
}

function deriveBatchKey(r: RawItem): string | undefined {
  if (r.category !== 'approval') return undefined;
  return r.title.replace(/#\d+$/, '').replace(/_CN$/, '').replace(/（.*?）$/, '').trim();
}

export const items: Item[] = data.items.map((r) => {
  const group = deriveGroup(r);
  return {
    ...r,
    group,
    prio: derivePrio(r, group),
    verification: deriveVerification(r.verified),
    link: deriveLink(r),
    batchKey: deriveBatchKey(r),
  };
});

export function primaryAction(item: Item): { label: string; kind: 'link' | 'draft' | 'done' } {
  switch (item.category) {
    case 'approval':
      return { label: '去审批', kind: 'link' };
    case 'security':
      return { label: '打开风险项', kind: 'link' };
    case 'mr':
      return { label: '打开 MR', kind: 'link' };
    case 'oncall':
      return { label: '打开工单', kind: 'link' };
    case 'build':
      return { label: '看构建', kind: 'link' };
    case 'chat-commitment':
      return { label: '起草回复', kind: 'draft' };
    case 'life':
      return { label: '标记已处理', kind: 'done' };
    default:
      return { label: '打开来源', kind: 'link' };
  }
}

export function evidenceMessages(item: Item): Msg[] {
  return item.msgIds.map((id) => messages[id]).filter((m): m is Msg => Boolean(m));
}

export function chatMessages(chatId: string): Msg[] {
  return Object.values(messages)
    .filter((m) => m.chat === chatId)
    .sort((a, b) => a.at - b.at);
}

export function formatTime(at: number): string {
  const ms = at > 1e12 ? at : at * 1000;
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function stripEmoji(s: string): string {
  return s.replace(/^[\p{Extended_Pictographic}️\s]+/u, '').trim();
}

export function shortTime(s: string): string {
  return s.match(/\d{2}-\d{2} \d{2}:\d{2}/)?.[0] ?? '—';
}
