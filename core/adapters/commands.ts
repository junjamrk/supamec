import { createHash } from 'node:crypto'
import { approvalCode,chatID,exactHistoryParams,pageToken,profileName } from './lark-read-fields.ts'

// These are complete argv grammars. Only the marked operands vary. Help text,
// candidate Markdown and response cursors never supply command names or flags.
const rooms='lark-cli <profileOption> im +chat-list --types=p2p,group --sort active_time --page-size <chatSize>'
const history='lark-cli <profileOption> im +chat-messages-list --chat-id <chatId> --order desc --page-size <chatSize>'
const pending='lark-cli <profileOption> approval tasks query --topic 1 --definition-code <approvalCode> --page-size 100'
const asUser=' --as user --format json', asApprovalUser=' --user-id-type open_id --as user --json'
const grammars = {
  chat: 'lark-cli im +chat-messages-list --chat-id <chat> --start <start> --end <end> --page-size 50 --as user',
  mentions: 'lark-cli im +messages-search --is-at-me --start <start> --end <end> --page-all --page-limit 40 --page-size 50 --as user',
  discoverChats: 'lark-cli im +messages-search --start <start> --end <end> --page-all --page-limit 40 --page-size 50 --as user',
  bpmList: 'bytedcli --json bpm ticket list --my-actionable --page <page> --page-size 50 --max-pages 1 --limit 50',
  bpmGet: 'bytedcli --json bpm ticket get --ticket-id <number>',
  approvals: 'lark-cli approval tasks query --topic 1 --page-size 100 --as user',
  instance: 'lark-cli approval instances get --instance-code <instance> --as user',
  securityHelp: 'bytedcli security-fde --help',
  riskHelp: 'bytedcli security-fde risk list --help',
  myRisks: 'bytedcli --site cn --json security-fde risk list --scene delivery --mine --all',
  risk: 'bytedcli --site cn --json security-fde risk get --scene delivery --risk-id <risk>',
  oncallHelp: 'bytedcli oncall --help',
  flows: 'bytedcli --json oncall flow list --assigned-to-me --solved=false --page <page> --page-size 50',
  flow: 'bytedcli --json oncall flow get --id <number>',
  versions: 'bytedcli --json scm repo version list <repo> --page-size 30',
  mrHelp: 'bytedcli codebase mr --help',
  review: 'bytedcli --json codebase search mr --reviewer @me --status open --review-status pending --page-size 100',
  authored: 'bytedcli --json codebase search mr --author @me --page-size 100',
  mr: 'bytedcli --json codebase mr get -R <repo> <number>',
  larkStatus:'lark-cli <profileOption> auth status --json',
  larkInstance:'lark-cli <profileOption> approval instances get --instance-code <approvalCode>'+asApprovalUser,
  larkPending:pending+asApprovalUser,larkPendingPage:pending+' <pageOption>'+asApprovalUser,
  larkRooms:rooms+asUser,larkRoomsPage:rooms+' <pageOption>'+asUser,
  larkHistory:history+asUser,larkHistoryPage:history+' <pageOption>'+asUser,
  larkExactHistory:'lark-cli <profileOption> api GET /open-apis/im/v1/messages --as user --params <historyParams> --format json',
  codebaseMcpHelp: 'bytedcli --no-auto-upgrade mcp --help',
  codebaseIdentity: 'bytedcli --no-auto-upgrade --json codebase user get',
  codebaseReview: 'bytedcli --no-auto-upgrade --json codebase search mr --repo-path <repo> --reviewer @me --status open --page-size 100',
  codebaseAuthored: 'bytedcli --no-auto-upgrade --json codebase search mr --repo-path <repo> --author @me --status open --page-size 100',
  codebaseMR: 'bytedcli --no-auto-upgrade --json codebase mr get -R <repo> <number>',
  codebaseReviewers: 'bytedcli --no-auto-upgrade --json codebase mr reviewer list --repo-id <repoId> --mr-id <mrId> --with-pending-effective-approver true',
} as const;

export const isoPattern = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?\+08:00$/;
export const repoPattern=/^[A-Za-z0-9][\w.-]*(?:\/[A-Za-z0-9][\w.-]*)+$/u;
export const positiveIdPattern=/^[1-9]\d{0,31}$/u;
const patterns: Record<string, RegExp> = {
  '<start>': isoPattern, '<end>': isoPattern,
  '<chat>': /^(?:oc_[A-Za-z0-9_]+|\d{1,32})$/,
  '<page>': /^[1-9]\d{0,9}$/,
  '<number>': positiveIdPattern,
  '<risk>': /^[a-f\d]{24}$/i,
  '<instance>': /^(?:[a-f\d]{24}|\d{1,32}|[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12})$/i,
  '<repoId>': positiveIdPattern, '<mrId>': positiveIdPattern,
  '<repo>': repoPattern,
};

const checkedFields:Record<string,(v:string)=>boolean>={
  '<profileOption>':v=>v.startsWith('--profile=') && profileName.safeParse(v.slice(10)).success,
  '<pageOption>':v=>v.startsWith('--page-token=') && pageToken.safeParse(v.slice(13)).success,
  '<chatId>':v=>chatID.safeParse(v).success,
  '<approvalCode>':v=>approvalCode.safeParse(v).success,
  '<chatSize>':v=>/^(?:[1-9]|[1-4]\d|50)$/u.test(v),
  '<historyParams>':exactHistoryParams,
}
export type Operation = keyof typeof grammars;
const withCursor = new Set<Operation>(['chat', 'mentions', 'discoverChats', 'approvals', 'review', 'authored','codebaseReview','codebaseAuthored']);
export type Command = { command: string; args: string[] };
export type Result = { exitCode: number; stdout: string; stderr: string };
export type Runner = (command: string, args: readonly string[]) => Promise<Result>;
export type Operands = Record<string, string>;

export function validCursor(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 8192
    && !value.startsWith('-') && !/[\s\x00-\x1f\x7f]/u.test(value);
}

export function assertReadOnly(command: string, args: readonly string[]): void {
  const words = [command, ...args];
  for (const [key, grammar] of Object.entries(grammars)) {
    const parts = grammar.split(' ');
    const cursor = withCursor.has(key as Operation) && words.length === parts.length + 2
      && words.at(-2) === '--page-token' && validCursor(words.at(-1));
    if (words.length !== parts.length && !cursor) continue;
    if (parts.every((part, i) => {
      const word = words[i];
      if (typeof word !== 'string' || /[\r\n\0]/.test(word)) return false;
      if(!part.startsWith('<'))return part===word
      return checkedFields[part]?.(word) ?? patterns[part]!.test(word)
    })) return;
  }
  throw new Error('Command rejected by recorder allowlist');
}

export function commandFor(op: Operation, values: Operands = {}, token?: string): Command {
  if(!Object.hasOwn(grammars,op))throw Error('Unknown command in read allowlist')
  const [command, ...parts] = grammars[op].split(' ');
  const args = parts.map(word => word.startsWith('<') ? values[word.slice(1, -1)] ?? '' : word);
  if (token !== undefined) args.push('--page-token', token);
  assertReadOnly(command!, args);
  return { command: command!, args };
}

export function describe(op: Operation, values: Operands = {}): string {
  const parts = grammars[op].split(' ').map(word => word.startsWith('<') ? values[word.slice(1, -1)] ?? word : word);
  return parts.join(' ') + (withCursor.has(op) ? ' [--page-token <cursor>]' : '');
}

export function commandDigest(command:string,args:readonly string[]) {
  assertReadOnly(command,args)
  return createHash('sha256').update(JSON.stringify([command,...args])).digest('hex')
}
