import { createHash } from 'node:crypto';
import { chmodSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { Capture } from './capture.ts';
import { collectRepos, parseCandidates } from './candidates.ts';
import { describe, runCommand } from './commands.ts';
import type { Runner } from './commands.ts';
import { options } from './options.ts';
import { jsonLine, object } from './raw.ts';
import { exportMirror } from './mirror.ts';

export interface Dependencies {
  database?: string;
  run?: Runner;
  clock?: () => Date;
  sleep?: (ms: number) => Promise<void>;
  print?: (line: string) => void;
}

function bundleDirectory(out: string) {
  mkdirSync(dirname(out), { recursive: true, mode: 0o700 });
  try { mkdirSync(out, { mode: 0o700 }); } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    if (!lstatSync(out).isDirectory() || readdirSync(out).length) throw new Error('Output directory in use');
  }
  // An exclusive mkdir also arbitrates concurrent recorders using an empty --out.
  const raw = join(out, 'raw');
  mkdirSync(raw, { mode: 0o700 });
  chmodSync(out, 0o700);
  writeFileSync(join(out, '.gitignore'), '*\n', { flag: 'wx', mode: 0o600 });
  for (const part of ['larkx', 'larkcli', 'capabilities']) mkdirSync(join(raw, part), { mode: 0o700 });
  return raw;
}

function inputCandidates(path: string, explicit: boolean) {
  try { return { found: true, ...parseCandidates(readFileSync(path, 'utf8')) }; } catch (err) {
    if (explicit || (err as NodeJS.ErrnoException).code !== 'ENOENT') throw new Error('Candidates unavailable');
    return { found: false, ...parseCandidates('') };
  }
}

type Candidates = ReturnType<typeof inputCandidates>;

function printPlan(targets: Candidates, window: { start: string; end: string }, print: (line: string) => void) {
  print(describe('mentions', window));
  print(describe('chat', window) + '  # per active chat, including discovered server IDs');
  print(describe('discoverChats', window) + '  # if the mirror or a numeric chat is unavailable');
  print(describe('bpmList') + '  # starting at page 1, while has_more');
  for (const number of targets.bpm) print(describe('bpmGet', { number }));
  print(describe('approvals'));
  for (const instance of targets.instances) print(describe('instance', { instance }));
  print(describe('securityHelp'));
  print(describe('riskHelp'));
  print(describe('myRisks') + '  # only if installed help advertises --mine');
  for (const risk of targets.risks) print(describe('risk', { risk }));
  print(describe('oncallHelp'));
  print(describe('flows') + '  # starting at page 1');
  for (const number of targets.flows) print(describe('flow', { number }));
  // Repo and chat names may identify people. Keep these two operands symbolic.
  print(describe('versions') + '  # per repository from candidates or window messages');
  print(describe('mrHelp'));
  print(describe('review'));
  print(describe('authored'));
  for (const { number } of targets.mrs.values()) print(describe('mr', { number }));
}

async function capabilities(capture: Capture, targets: Candidates) {
  for (let page = 1; ; page++) {
    const result = await capture.call('bpmList', { page: String(page) });
    if (!result || result.data.has_more === false) break;
    if (result.data.has_more !== true || result.data.page !== page) {
      capture.gaps.add('bpm: unrecognized pagination response');
      break;
    }
  }
  for (const number of targets.bpm) await capture.call('bpmGet', { number });

  await capture.cursorPages('approvals', {});
  for (const instance of targets.instances) await capture.call('instance', { instance });

  await capture.call('securityHelp');
  const riskHelp = await capture.call('riskHelp');
  if (typeof riskHelp?.stdout === 'string' && /^\s*--mine(?:\s|$)/m.test(riskHelp.stdout)) {
    await capture.call('myRisks');
  } else {
    capture.gaps.add('security: installed help does not confirm a personal risk list; unscoped risks were not queried');
  }
  capture.gaps.add('security: Orbit delivery risks and ByteSOC use different systems; Orbit does not establish ByteSOC status');
  for (const risk of targets.risks) await capture.call('risk', { risk });

  await capture.call('oncallHelp');
  const seenPages = new Set<string>();
  for (let page = 1; ; page++) {
    const result = await capture.call('flows', { page: String(page) });
    if (!result) break;
    const data = result.data;
    const pagination = object(data.pagination ?? data.page_info);
    const items = data.items ?? data.flows;
    const total = pagination.total ?? data.total;
    const more = pagination.has_more ?? data.has_more;
    const returnedPage = pagination.page ?? data.page;
    if (returnedPage !== undefined && Number(returnedPage) !== page) {
      capture.gaps.add('oncall: response page number did not advance');
      break;
    }
    if (more === false || (typeof total === 'number' && page * 50 >= total)) break;
    if (!Array.isArray(items)) {
      capture.gaps.add('oncall: unrecognized pagination response');
      break;
    }
    if (items.length < 50 && more !== true && typeof total !== 'number') break;
    const fingerprint = createHash('sha256').update(JSON.stringify(items)).digest('hex');
    if (!items.length || seenPages.has(fingerprint)) {
      capture.gaps.add('oncall: empty or repeated page before reported end');
      break;
    }
    seenPages.add(fingerprint);
  }
  for (const number of targets.flows) await capture.call('flow', { number });

  for (const repo of targets.repos) await capture.call('versions', { repo });
  await capture.call('mrHelp');
  await capture.cursorPages('review', {});
  await capture.cursorPages('authored', {});
  for (const { repo, number } of targets.mrs.values()) await capture.call('mr', { repo, number });
}

async function im(capture: Capture, chatIds: Set<string>, window: { start: string; end: string },
  repos: Set<string>, sleep: (ms: number) => Promise<void>, missingMirror: boolean) {
  const visit = (data: Record<string, unknown>) => {
    const messages = data.messages ?? data.items;
    if (!Array.isArray(messages)) {
      capture.gaps.add('larkcli: unrecognized message collection; consult raw response');
      return;
    }
    for (const message of messages) {
      const id = object(message).chat_id;
      if (typeof id === 'string' && /^oc_[\w]+$/.test(id)) chatIds.add(id);
      const fields = object(message);
      for (const content of [fields.content, fields.body, fields.content_data]) {
        if (content != null) collectRepos(typeof content === 'string' ? content : JSON.stringify(content), repos);
      }
    }
  };
  await capture.cursorPages('mentions', window, visit);
  const attempted = new Set<string>();
  let numericFailed = false;
  async function listChats() {
    for (const chat of chatIds) {
      if (attempted.has(chat)) continue;
      if (!/^(?:oc_\w+|\d{1,32})$/.test(chat)) {
        capture.gaps.add('larkcli: unsupported mirror chat identifier');
        continue;
      }
      if (attempted.size) await sleep(300);
      attempted.add(chat);
      const ok = await capture.cursorPages('chat', { ...window, chat }, visit);
      if (!ok && /^\d+$/.test(chat)) numericFailed = true;
    }
  }
  await listChats();
  if (numericFailed || missingMirror) {
    capture.gaps.add('larkcli: fallback time-bounded search covers indexed server chats only');
    await capture.cursorPages('discoverChats', window, visit);
    await listChats();
  }
}

export async function record(argv: string[], deps: Dependencies = {}) {
  const opts = options(argv);
  const print = deps.print ?? console.log;
  const targets = inputCandidates(opts.candidates, opts.explicitCandidates);
  if (opts.dryRun) {
    printPlan(targets, { start: opts.start, end: opts.end }, print);
    return;
  }
  const clock = deps.clock ?? (() => new Date());
  const started = clock();
  if (Date.parse(opts.end) > started.getTime()) throw new Error('Window has not ended');
  const raw = bundleDirectory(opts.out);
  const capture = new Capture(raw, deps.run ?? runCommand, clock);
  if (!targets.found) capture.gaps.add('candidates: no default file for window end date');
  let mirror: ReturnType<typeof exportMirror> | undefined;
  try {
    mirror = exportMirror(deps.database ?? opts.database, join(raw, 'larkx'), opts.start, opts.end, targets.repos);
  } catch (error) {
    // File write errors are fatal: an incomplete export must never be published as a bundle.
    const code = (error as NodeJS.ErrnoException).code;
    if (code && !['ENOENT', 'EACCES', 'EPERM', 'ERR_SQLITE_ERROR'].includes(code)) throw error;
    if (readdirSync(join(raw, 'larkx')).length) throw error;
    capture.gaps.add('larkx: mirror unavailable, schema unsupported or stable snapshot unavailable');
  }
  if (mirror && mirror.chatIds.size > mirror.counts.chats) capture.gaps.add('larkx: some active chats have no metadata');
  await im(capture, mirror?.chatIds ?? new Set(), { start: opts.start, end: opts.end }, targets.repos, deps.sleep ?? pause, !mirror);
  await capabilities(capture, targets);
  capture.gaps.add('model: no model-response source supplied for T2');
  if (capture.failures.length) capture.gaps.add('Failed CLI observations are listed in failedCalls; their raw streams are retained');
  if (targets.repos.size) capture.gaps.add('scm: the version list is the latest 30 entries at observation time');
  const counts: Record<string, number> = { 'larkx/messages': mirror?.counts.messages ?? 0, 'larkx/chats': mirror?.counts.chats ?? 0, ...capture.counts };
  const manifest = {
    recorderVersion: '1.0.0', window: { start: opts.start, end: opts.end, bounds: '[start,end)', serverBounds: 'Native CLI time filters; raw responses retained as returned' },
    recordedAt: started.toISOString(), finishedAt: clock().toISOString(),
    observedAfterWindow: true, capabilityObservations: { observedAfterWindow: true, timeField: 'ranAt' },
    countUnit: 'JSONL records per source (rows for larkx, CLI invocations including help and failures elsewhere)',
    counts, mirrorSchema: mirror?.schema ?? null, sqliteBlobEncoding: '{ "$blob": "<base64>" }',
    failedCalls: capture.failures, knownGaps: [...capture.gaps],
  };
  const tmp = join(opts.out, 'manifest.tmp');
  writeFileSync(tmp, jsonLine(manifest), { mode: 0o600, flag: 'wx' });
  renameSync(tmp, join(opts.out, 'manifest.json'));
  print(JSON.stringify({ counts, errors: capture.failures.length, gaps: capture.gaps.size }));
  return manifest;
}
