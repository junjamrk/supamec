import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { exportMirror, readMirror } from '../../tools/recorder/mirror.ts';

const start = '2026-12-02T15:00:00+08:00';
const end = '2026-12-02T16:00:00+08:00';
const seconds = Date.parse(start) / 1000;
function temporary(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'recorder-fixture-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function fixture(t: TestContext, dir: string) {
  const file = join(dir, 'fixture.db');
  const db = new DatabaseSync(file);
  t.after(() => db.close());
  db.exec(`
    PRAGMA journal_mode=WAL;
    PRAGMA wal_autocheckpoint=0;
    CREATE TABLE chats (chat_id TEXT PRIMARY KEY, name TEXT, extra TEXT);
    CREATE TABLE messages (msg_id TEXT PRIMARY KEY, chat_id TEXT, create_time BIGINT,
        content TEXT, content_data TEXT, native_id INTEGER, binary BLOB);
    PRAGMA wal_checkpoint(TRUNCATE);
    INSERT INTO chats VALUES ('1234567','private name',null), ('oc_b','private room','x'), ('oc_old','old','y');
  `);
  const insert = db.prepare('INSERT INTO messages VALUES (?, ?, ?, ?, ?, 9007199254740993, ?)');
  for (const [i, [chat, ts]] of ([
    ['oc_old', seconds - 1], ['1234567', seconds], ['oc_b', seconds + 3599], ['oc_old', seconds + 3600],
  ] as const).entries()) insert.run(String(i), chat, ts, 'private message', '{"repo_name":"team/mirror"}', Buffer.from([0, 255]));
  return { file, db };
}

function lines(file: string) {
  return readFileSync(file, 'utf8').trimEnd().split('\n').map(s => JSON.parse(s));
}
test('the opened DB is a read-only private copy, contains live WAL, and is removed afterwards', t => {
  const dir = temporary(t);
  const { file, db } = fixture(t, dir);
  let copy = '';
  readMirror(file, snapshot => {
    copy = String(snapshot.prepare('PRAGMA database_list').get()!.file);
    assert.notEqual(copy, file);
    assert.ok(existsSync(copy + '-wal') && existsSync(copy + '-shm'));
    db.exec("INSERT INTO chats VALUES ('late', 'only on source', null)");
    assert.equal(snapshot.prepare("SELECT count(*) AS n FROM chats WHERE chat_id='late'").get()!.n, 0);
    assert.throws(() => snapshot.exec("UPDATE chats SET name='changed'"), /readonly/i);
    assert.equal(snapshot.prepare('SELECT count(*) AS n FROM messages').get()!.n, 4);
  });
  assert.equal(existsSync(copy), false);
  const data = exportMirror(file, dir, start, end, new Set());
  assert.deepEqual(data.counts, { messages: 2, chats: 2 });
  const output = readFileSync(join(dir, 'messages.jsonl'), 'utf8');
  assert.match(output, /"native_id":9007199254740993/);
  assert.deepEqual(lines(join(dir, 'messages.jsonl')).map(r => r.msg_id), ['1', '2']);
  assert.deepEqual(lines(join(dir, 'chats.jsonl')).map(r => r.chat_id), ['1234567', 'oc_b']);
  const first = lines(join(dir, 'messages.jsonl'))[0];
  assert.deepEqual(first.binary, { $blob: 'AP8=' });
  assert.equal(first.content_data, '{"repo_name":"team/mirror"}');
});
