import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { assertReadOnly, commandFor } from '../../tools/recorder/commands.ts';
import type { Runner } from '../../tools/recorder/commands.ts';
import { exportMirror, readMirror } from '../../tools/recorder/mirror.ts';
import { parseCandidates } from '../../tools/recorder/candidates.ts';
import { record } from '../../tools/recorder/record.ts';

const start = '2026-12-02T15:00:00+08:00';
const end = '2026-12-02T16:00:00+08:00';
const seconds = Date.parse(start) / 1000;
const windowArgs = ['--start', start, '--end', end];
const clock = () => new Date('2026-12-03T00:00:00Z');
const markdown = [
  '| topic | references |',
  '|---|---|',
  '| approvals | BPM 123456,234567 / bpm.bytedance.net/record/123456 |',
  '| approvals | instance 1234567890123456789, instance_code abcdefab-abcd-abcd-abcd-abcdefabcdef |',
  '| risks | https://soc.bytedance.net/risk-manager/my-risk/0123456789abcdef01234567 |',
  '| oncall | https://cloud.bytedance.net/oncall/lark/flow?id=654321 and flow 654321 |',
  '| MR | code.byted.org/team/tool/merge_requests/11 and team/lib !12 |',
  '| build | SCM 构建失败 team/service/build 1.0.0.42 |',
  '| appendix | 1234567890987654321 / oc_sample / https://elsewhere.example/a/b |',
  'BPM 999999 and team/outside!123',
].join('\n');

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
const success = (data: unknown) => ({ exitCode: 0, stdout: JSON.stringify({ data }), stderr: '' });

test('exact executable, subcommand, flags, arity, and operand shape are enforced', () => {
  assertReadOnly('bytedcli', ['--json', 'bpm', 'ticket', 'get', '--ticket-id', '12345']);
  const good = commandFor('chat', { chat: 'oc_a', start, end }, 'abc+/==');
  assertReadOnly(good.command, good.args);
  for (const [name, args] of [
    ['sh', ['-c', 'true']],
    ['lark-cli', ['im', 'mutate']],
    ['lark-cli', ['approval', 'tasks', 'update', '--as', 'user']],
    ['bytedcli', ['--json', 'bpm', 'ticket', 'delete', '--ticket-id', '123']],
    ['bytedcli', ['--json', 'unrelated', 'list']],
    ['bytedcli', ['--json', 'bpm', 'ticket', 'get', '--ticket-id', '--help']],
    ['bytedcli', ['security-fde', '--help', 'update']],
    ['bytedcli', ['--json', 'scm', 'repo', 'version', 'list', '../other', '--page-size', '30']],
    ['lark-cli', [...good.args, '--output', 'file']],
    ['lark-cli', [...good.args.slice(0, -1), '--another-option']],
    ['lark-cli', [...good.args.slice(0, -1), 'abc\ndef']],
  ] as const) assert.throws(() => assertReadOnly(name, args), /allowlist/);
});

test('extracts explicit keys only from tables and deduplicates links, labels and repeated IDs', () => {
  const targets = parseCandidates(markdown);
  assert.deepEqual([...targets.bpm], ['123456', '234567']);
  assert.deepEqual([...targets.instances], ['1234567890123456789', 'abcdefab-abcd-abcd-abcd-abcdefabcdef']);
  assert.deepEqual([...targets.risks], ['0123456789abcdef01234567']);
  assert.deepEqual([...targets.flows], ['654321']);
  assert.deepEqual([...targets.mrs.values()], [{ repo: 'team/tool', number: '11' }, { repo: 'team/lib', number: '12' }]);
  assert.deepEqual([...targets.repos].sort(), ['team/lib', 'team/service/build', 'team/tool']);
});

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

test('dry-run only prints command plans, with no runner, DB, or output directory access', async t => {
  const dir = temporary(t);
  const out = join(dir, 'bundle');
  const printed: string[] = [];
  let calls = 0;
  const candidates = join(dir, 'candidates.md');
  writeFileSync(candidates, markdown);
  await record([...windowArgs, '--out', out, '--candidates', candidates, '--dry-run'], {
    run: async () => { calls++; throw Error(); }, database: join(dir, 'absent.db'), print: line => printed.push(line),
  });
  assert.equal(calls, 0);
  assert.deepEqual(readdirSync(dir), ['candidates.md']);
  assert.ok(printed.some(line => line.endsWith('--ticket-id 234567')));
  assert.ok(printed.every(line => /^(bytedcli|lark-cli) /.test(line)));
  assert.ok(printed.some(line => line.includes('+chat-messages-list') && line.includes(start)));
  assert.ok(printed.some(line => line.includes('--my-actionable')));
});

test('raw replay bundle records pages, errors, counters, and discovery without leaking private output', async t => {
  const dir = temporary(t);
  const { file } = fixture(t, dir);
  const out = join(dir, 'bundle');
  const candidates = join(dir, 'targets.md');
  writeFileSync(candidates, markdown);
  const waits: number[] = [];
  const printed: string[] = [];
  const run: Runner = async (name, args) => {
    assertReadOnly(name, args);
    if (args.includes('--help')) return { exitCode: 0, stdout: 'Usage: commands', stderr: '' };
    if (args.includes('+messages-search')) {
      if (args.includes('--is-at-me')) return success({ messages: [{ chat_id: 'oc_b' }], has_more: false });
      return success({ messages: [{ chat_id: 'oc_server' }], has_more: false });
    }
    if (args.includes('+chat-messages-list')) {
      if (args.includes('1234567')) return { exitCode: 1, stdout: '', stderr: 'private numeric chat error' };
      if (args.includes('oc_server')) return success({ messages: [], has_more: false });
      if (args.includes('--page-token')) return { exitCode: 0, stdout: '{"data":{"has_more":false,"messages":[{"id":90071992547409931234}]}}', stderr: '' };
      return success({ messages: [{ content: 'SCM team/from-message' }], has_more: true, page_token: 'next' });
    }
    if (args.includes('--my-actionable')) {
      const page = Number(args[args.indexOf('--page') + 1]);
      return success({ records: [], page, has_more: page === 1 });
    }
    if (args.includes('query')) return { exitCode: 3, stdout: 'non-JSON stdout', stderr: 'missing_scope private message and private name' };
    if (args.includes('flow') && args.includes('get')) throw new Error('private runner error');
    if (args.includes('--assigned-to-me')) return success({ items: [], total: 0 });
    if (args.includes('search')) return success({ merge_requests: [], next_page_token: null });
    return success({ value: 1 });
  };
  const deps = { database: file, run, clock, print: (s: string) => printed.push(s), sleep: async (ms: number) => { waits.push(ms); } };
  const argv = [...windowArgs, '--out', out, '--candidates', candidates];
  await record(argv, deps);
  const manifestText = readFileSync(join(out, 'manifest.json'), 'utf8');
  const manifest = JSON.parse(manifestText);
  assert.ok(manifest.observedAfterWindow && manifest.capabilityObservations.observedAfterWindow);
  assert.equal(manifest.counts['larkx/messages'], 2);
  assert.equal(manifest.counts['larkcli/chats'], 4);
  assert.equal(manifest.counts['capabilities/bpm'], 4);
  assert.equal(manifest.failedCalls.length, 3);
  assert.ok(manifest.failedCalls.some((f: {error: string}) => f.error === 'Missing scope'));
  assert.ok(manifest.knownGaps.some((s: string) => s.includes('ByteSOC')));
  assert.doesNotMatch(manifestText + printed.join(''), /private (name|message|runner|numeric)/);
  assert.deepEqual(waits, [300, 300]);
  const raw = join(out, 'raw');
  for (const [source, count] of Object.entries(manifest.counts)) {
    if (count === 0) continue;
    const path = join(raw, source + '.jsonl');
    assert.equal(lines(path).length, count);
    assert.equal(statSync(path).mode & 0o777, 0o600);
  }
  assert.equal(statSync(out).mode & 0o777, 0o700);
  const scm = lines(join(raw, 'capabilities/scm.jsonl')).map(r => r.args[5]);
  assert.ok(scm.includes('team/mirror') && scm.includes('team/from-message'));
  const approval = lines(join(raw, 'capabilities/approval.jsonl'))[0];
  assert.deepEqual(Object.keys(approval).sort(), ['args','capability','command','exitCode','ranAt','stderr','stdout']);
  assert.equal(approval.stderr, 'missing_scope private message and private name');
  assert.equal(approval.stdout, 'non-JSON stdout');
  assert.match(readFileSync(join(raw, 'larkcli/chats.jsonl'), 'utf8'), /"id":90071992547409931234/);
  await assert.rejects(record(argv, deps), /directory in use/);
  assert.equal(readFileSync(join(out, 'manifest.json'), 'utf8'), manifestText);
});

test('rejects invalid calendar dates and future observations before starting a runner', async t => {
  const dir = temporary(t);
  const candidates = join(dir, 'empty.md');
  writeFileSync(candidates, '');
  const out = join(dir, 'bundle');
  for (const [from, to] of [
    ['2026-02-30T10:00:00+08:00', end], [end, start],
    ['2026-12-02T14:59:00Z', end], [start, '2026-12-04T00:00:00+08:00'],
  ]) {
    await assert.rejects(record(['--start', from!, '--end', to!, '--candidates', candidates, '--out', out], {
      database: join(dir, 'absent'), clock, run: async () => assert.fail('unexpected command'),
    }), /time window|not ended/);
  }
  assert.equal(existsSync(out), false);
});

test('a stalled cursor is reported, failed cursors stay out of manifest, and later sources still run', async t => {
  const dir = temporary(t);
  const out = join(dir, 'bundle');
  const candidates = join(dir, 'empty.md');
  writeFileSync(candidates, '');
  let chats = 0;
  const run: Runner = async (_command, args) => {
    if (args.includes('--is-at-me')) return success({ messages: [{ chat_id: 'oc_stall' }], has_more: false });
    if (args.includes('+chat-messages-list')) {
      chats++;
      return success({ messages: [], has_more: true, page_token: 'same' });
    }
    if (args.includes('--topic') && args.includes('--page-token')) {
      return { exitCode: 1, stdout: '', stderr: 'private error' };
    }
    if (args.includes('--topic')) return success({ has_more: true, page_token: 'sensitiveOpaqueToken' });
    if (args.includes('+messages-search')) return success({ messages: [], has_more: false });
    if (args.includes('--my-actionable')) return success({ has_more: false });
    if (args.includes('--assigned-to-me')) return success({ items: [], total: 0 });
    if (args.includes('search')) return success({ merge_requests: [] });
    if (args.includes('--help')) return { exitCode: 0, stdout: 'Usage', stderr: '' };
    throw new Error('unexpected');
  };
  const manifest = await record([...windowArgs, '--out', out, '--candidates', candidates], {
    database: join(dir, 'missing'), run, clock, sleep: async () => {}, print: () => {},
  });
  assert.ok(manifest);
  assert.equal(chats, 2);
  assert.ok(manifest.knownGaps.some(s => s.includes('valid new cursor')));
  assert.equal(manifest.counts['larkcli/discovery'], 1);
  assert.equal(manifest.counts['capabilities/codebase'], 3);
  assert.doesNotMatch(JSON.stringify(manifest), /sensitiveOpaqueToken/);
  assert.match(readFileSync(join(out, 'raw/capabilities/approval.jsonl'), 'utf8'), /sensitiveOpaqueToken/);
});

test('candidate ranges retain only written ticket IDs and repo aliases must be unambiguous', () => {
  const parsed = parseCandidates([
    '| BPM 123456…123458, 898989/34/57 | SOC 0123456789abcdef01234567 |',
    '| left/service !8 | right/service !9 | team/tools !11 |',
    '| tools !42 | service !777 | unknown !15 |',
  ].join('\n'));
  assert.deepEqual([...parsed.bpm], ['123456', '123458', '898989']);
  assert.deepEqual([...parsed.risks], ['0123456789abcdef01234567']);
  assert.deepEqual([...parsed.mrs.keys()], ['left/service!8', 'right/service!9', 'team/tools!11', 'team/tools!42']);
});
