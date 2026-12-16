// Throwaway prototype data builder. Reads the private gold candidates + a COPY of the
// larkx store and writes ui/src/proto-data.local.json (gitignored). Not part of v2 core.
// Usage: node ui/proto/build-data.mjs [/tmp/gold/messages.db]
import { readFileSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const goldPath = join(root, '.gold', 'candidates-2026-12-03.md');
const dbPath = process.argv[2] ?? '/tmp/gold/messages.db';
const outPath = join(root, 'ui', 'src', 'proto-data.local.json');

const md = readFileSync(goldPath, 'utf8');
const lines = md.split('\n');

function cells(line) {
  return line.split('|').slice(1, -1).map((c) => c.trim());
}

// Main table: header row starts with "| id | category".
const headerIdx = lines.findIndex((l) => /^\|\s*id\s*\|\s*category/.test(l));
const header = cells(lines[headerIdx]).map((h) => h.replace(/\*/g, '').trim());
const col = (name) => header.findIndex((h) => h.toLowerCase().startsWith(name));
const items = [];
for (let i = headerIdx + 2; i < lines.length && lines[i].startsWith('| G'); i++) {
  const c = cells(lines[i]);
  const get = (name) => (col(name) >= 0 ? c[col(name)] ?? '' : '');
  items.push({
    id: c[0],
    category: c[1],
    title: c[2],
    counterparty: c[3],
    firstSeen: c[4],
    sor: c[5],
    verified: c[6],
    replied: c[7],
    inDoubao: c[8],
    inOld: c[9],
    label: get('label'),
    priority: get('priority'),
    evidence: get('evidence'),
    confidence: get('confidence'),
    msgIds: [],
  });
}

// Appendix A: id -> local msg ids.
const appIdx = lines.findIndex((l) => l.startsWith('## 附录 A'));
for (let i = appIdx; i < lines.length; i++) {
  if (!lines[i].startsWith('| G')) continue;
  const c = cells(lines[i]);
  const item = items.find((x) => x.id === c[0]);
  if (!item) continue;
  item.msgIds = (c[2] ?? '').split(',').map((s) => s.trim()).filter((s) => /^\d+$/.test(s)).slice(0, 12);
}

// Card text extraction (prototype quality).
function collectText(node, out) {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) return node.forEach((n) => collectText(n, out));
  for (const [k, v] of Object.entries(node)) {
    if ((k === 'content' || k === 'text') && typeof v === 'string' && v.trim()) out.push(v.trim());
    else collectText(v, out);
  }
}
function renderContent(row) {
  const text = row.content ?? '';
  if (row.msg_type_name === 'CARD' || text.startsWith('[卡片]')) {
    const body = text.replace(/^\[卡片\]\s*/, '');
    const brace = body.indexOf('{');
    const title = (brace >= 0 ? body.slice(0, brace) : body).trim();
    const parts = [];
    if (brace >= 0) {
      const json = body.slice(brace);
      try {
        collectText(JSON.parse(json), parts);
      } catch {
        for (const m of json.matchAll(/"content":"((?:[^"\\]|\\.)*)"/g)) parts.push(m[1].replace(/\\n/g, ' '));
      }
    }
    const uniq = [...new Set(parts)].filter((p) => p !== title && p.length > 1).slice(0, 6);
    return { kind: 'card', title, lines: uniq.map((p) => p.slice(0, 160)) };
  }
  return { kind: 'text', text: text.slice(0, 600) };
}

const db = new DatabaseSync(dbPath, { readOnly: true });
const byId = db.prepare('select * from messages where msg_id = ? limit 1');
const around = db.prepare(
  `select * from messages where chat_id = ? and create_time between ? and ? and msg_type_name != 'SYSTEM'
   order by create_time limit 40`,
);
const chats = {};
const messages = {};
function toMsg(r) {
  return {
    id: r.msg_id,
    chat: r.chat_id,
    sender: r.sender_name || '未知',
    self: r.direction === 'out',
    at: Number(r.create_time),
    body: renderContent(r),
  };
}
for (const item of items) {
  for (const mid of item.msgIds) {
    const r = byId.get(mid);
    if (!r) continue;
    chats[r.chat_id] = { id: r.chat_id, name: r.chat_name || '私聊', type: r.chat_type };
    const t = Number(r.create_time);
    const span = t > 1e12 ? 3 * 3600 * 1000 : 3 * 3600;
    for (const m of around.all(r.chat_id, t - span, t + span)) messages[m.msg_id] = toMsg(m);
    messages[r.msg_id] = toMsg(r);
  }
}

// Name p2p chats and nameless bot senders after the other participant.
for (const chat of Object.values(chats)) {
  if (chat.name && chat.name !== '私聊') continue;
  const other = Object.values(messages).find((m) => m.chat === chat.id && !m.self && m.sender !== '未知');
  const owner = items.find((it) => it.msgIds.some((id) => messages[id]?.chat === chat.id));
  chat.name = other?.sender ?? (owner && owner.counterparty !== '—' ? owner.counterparty : '私聊');
}
for (const m of Object.values(messages)) {
  if (m.sender === '未知' && !m.self) m.sender = chats[m.chat]?.name ?? '未知';
}

writeFileSync(outPath, JSON.stringify({ builtAt: new Date().toISOString(), items, chats, messages }, null, 0));
console.log(`items=${items.length} chats=${Object.keys(chats).length} messages=${Object.keys(messages).length} labeled=${items.filter((i) => i.label).length}`);
