import { appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { commandFor, validCursor } from './commands.ts';
import type { Operands, Operation, Runner } from './commands.ts';
import { recordedResponse } from './recorded-response.ts';
import { jsonLine, object } from './raw.ts';

const originalSources = {
  chat: 'larkcli/chats', mentions: 'larkcli/mentions', discoverChats: 'larkcli/discovery',
  bpmList: 'capabilities/bpm', bpmGet: 'capabilities/bpm',
  approvals: 'capabilities/approval', instance: 'capabilities/approval',
  securityHelp: 'capabilities/security', riskHelp: 'capabilities/security', myRisks: 'capabilities/security', risk: 'capabilities/security',
  oncallHelp: 'capabilities/oncall', flows: 'capabilities/oncall', flow: 'capabilities/oncall',
  versions: 'capabilities/scm', mrHelp: 'capabilities/codebase', review: 'capabilities/codebase',
  authored: 'capabilities/codebase', mr: 'capabilities/codebase',
} as const;
const sources={
  ...originalSources,
  larkStatus:'larkcli/profile',larkInstance:'capabilities/approval',larkPending:'capabilities/approval',larkPendingPage:'capabilities/approval',
  larkRooms:'larkcli/discovery',larkRoomsPage:'larkcli/discovery',larkHistory:'larkcli/chats',larkHistoryPage:'larkcli/chats',
  larkExactHistory:'larkcli/chats',
  codebaseMcpHelp:'capabilities/codebase',codebaseIdentity:'capabilities/codebase',codebaseReview:'capabilities/codebase',codebaseAuthored:'capabilities/codebase',
  codebaseMR:'capabilities/codebase',codebaseReviewers:'capabilities/codebase',
} satisfies Record<Operation, string>;

type Failure = { capability: string; command: string; args: string[]; ranAt: string; exitCode: number; error: string };
function failureSummary(code: number, diagnostic: string) {
  if (code === 124) return 'CLI timeout';
  if (code === 127) return 'CLI could not start';
  if (/missing[_ ]scope/i.test(diagnostic)) return 'Missing scope';
  if (/RiskNotFound|not[_ ]found/i.test(diagnostic)) return 'Object not found';
  if (/permission|forbidden|access.denied/i.test(diagnostic)) return 'Permission denied';
  return 'CLI error';
}

export class Capture {
  dir: string;
  run: Runner;
  clock: () => Date;
  counts: Record<string, number> = {};
  failures: Failure[] = [];
  gaps = new Set<string>();

  constructor(dir: string, run: Runner, clock: () => Date) {
    this.dir = dir;
    this.run = run;
    this.clock = clock;
    for (const source of Object.values(originalSources)) this.counts[source] = 0;
  }

  async call(op: Operation, values: Operands = {}, token?: string) {
    const { command, args } = commandFor(op, values, token);
    const ranAt = this.clock().toISOString();
    let result;
    try { result = await this.run(command, args); } catch (error) {
      result = { exitCode: 127, stdout: '', stderr: error instanceof Error ? error.message : 'Runner error' };
    }
    const capability = sources[op].split('/')[1]!;
    const { exitCode, stderr } = result;
    const record=recordedResponse(capability,command,args,ranAt,result,op.startsWith('codebase'));
    const {stdout}=record;
    appendFileSync(join(this.dir, sources[op] + '.jsonl'), jsonLine(record), { mode: 0o600 });
    this.counts[sources[op]]=(this.counts[sources[op]] ?? 0)+1;
    const envelope = object(stdout);
    if (exitCode !== 0 || envelope.ok === false || envelope.status === 'error') {
      // A response or error can contain entire conversations. Only fixed categories
      // reach the manifest. The full diagnostic stays in the private raw record.
      const error = failureSummary(exitCode, stderr + result.stdout);
      const manifestArgs = args.map((arg, i) => args[i - 1] === '--page-token' ? '<cursor>' : arg);
      this.failures.push({ capability, command, args: manifestArgs, ranAt, exitCode, error });
      return undefined;
    }
    return { stdout, data: object(envelope.data ?? stdout) };
  }

  async cursorPages(op: 'chat' | 'mentions' | 'discoverChats' | 'approvals' | 'review' | 'authored',
    values: Operands, visit?: (data: Record<string, unknown>) => void) {
    const seen = new Set<string>();
    let token: string | undefined;
    for (;;) {
      const result = await this.call(op, values, token);
      if (!result) return false;
      visit?.(result.data);
      const data = result.data;
      const isMR = op === 'review' || op === 'authored';
      const next = isMR ? data.next_page_token : data.page_token;
      if (data.has_more === false || (isMR && !next && Array.isArray(data.merge_requests))) return true;
      if (data.has_more === undefined && !next && !isMR && (op === 'mentions' || op === 'discoverChats')
          && Array.isArray(data.messages) && data.messages.length === 0) return true;
      if (!validCursor(next) || seen.has(next)) {
        this.gaps.add(op + ': pagination ended without a valid new cursor or exhaustion marker');
        return false;
      }
      token = next;
      seen.add(token);
    }
  }
}
