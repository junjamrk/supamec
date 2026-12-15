import { closeSync, copyFileSync, mkdtempSync, openSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { jsonLine } from './raw.ts';

const members = ['', '-wal', '-shm'];
function signature(file: string): string | null {
  const stat = statSync(file, { bigint: true, throwIfNoEntry: false });
  return stat ? [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':') : null;
}

export function copyMirrorSnapshot(source: string, copy: string): boolean {
  const before = members.map(suffix => signature(source + suffix));
  if (before[0] === null) throw new Error('Mirror unavailable');
  try {
    for (const [i, suffix] of members.entries()) {
      if (before[i] !== null) copyFileSync(source + suffix, copy + suffix);
      else rmSync(copy + suffix, { force: true });
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
  return members.every((suffix, i) => before[i] === signature(source + suffix));
}

export function readMirror<T>(source: string, read: (db: DatabaseSync) => T): T {
  const temp = mkdtempSync(join(tmpdir(), 'ledger-mirror-'));
  const copy = join(temp, 'messages.db');
  try {
    for (let attempt = 0; attempt < 3; attempt++) {
      if (!copyMirrorSnapshot(source, copy)) continue;
      const db = new DatabaseSync(copy, { readOnly: true });
      try {
        const check = db.prepare('PRAGMA quick_check').get();
        if (check?.quick_check !== 'ok') continue;
        return read(db);
      } finally { db.close(); }
    }
    throw new Error('Could not obtain a consistent mirror copy');
  } finally { rmSync(temp, { recursive: true, force: true }); }
}

export function exportMirror(
  source: string,
  dir: string,
  start: string,
  end: string,
  onContentText?: ((text: string) => void) | Set<string>,
) {
  return readMirror(source, db => {
    const schema = {
      messages: db.prepare('PRAGMA table_info(messages)').all(),
      chats: db.prepare('PRAGMA table_info(chats)').all(),
    };
    if (!schema.messages.some(col => col.name === 'create_time') || !schema.chats.some(col => col.name === 'chat_id')) {
      throw new Error('Unsupported mirror schema');
    }
    const bounds = [Math.ceil(Date.parse(start) / 1000), Math.ceil(Date.parse(end) / 1000)];
    const filter = 'create_time >= ? AND create_time < ?';
    const queries = {
      messages: 'SELECT * FROM messages WHERE ' + filter + ' ORDER BY create_time, msg_id',
      chats: 'SELECT * FROM chats WHERE chat_id IN (SELECT chat_id FROM messages WHERE ' + filter + ') ORDER BY chat_id',
    };
    const counts = { messages: 0, chats: 0 };
    const chatIds = new Set<string>();
    for (const kind of ['messages', 'chats'] as const) {
      const query = db.prepare(queries[kind]);
      query.setReadBigInts(true);
      const fd = openSync(join(dir, kind + '.jsonl'), 'wx', 0o600);
      try {
        for (const row of query.iterate(...bounds)) {
          writeFileSync(fd, jsonLine(row));
          counts[kind]++;
          if (kind === 'messages') {
            if (row.chat_id != null) chatIds.add(String(row.chat_id));
            if (typeof onContentText === 'function') {
              for (const field of [row.content, row.content_data]) {
                if (typeof field === 'string') onContentText(field);
              }
            }
          }
        }
      } finally { closeSync(fd); }
    }
    return { schema, counts, chatIds };
  });
}
