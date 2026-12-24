import { immutableSet } from '../../../core/sdk/collections.ts'
import {
  type Command,
  createCommandGrammarHelpers,
  ExecCommands,
  type ReadSlots,
  isoPattern,
  type Operands,
  positiveIdPattern,
  repoPattern,
  type Result,
  type Runner,
  validCursor,
} from '../../../core/sdk/index.ts'
import { approvalCode, chatID, chatMembersParams, exactHistoryParams, pageToken, profileName } from './lark-read-fields.ts'

export { isoPattern, positiveIdPattern, repoPattern, validCursor }
export type { Command, Operands, Result, Runner }

const rooms = 'lark-cli <profileOption> im +chat-list --types=p2p,group --sort active_time --page-size <chatSize>'
const history = 'lark-cli <profileOption> im +chat-messages-list --chat-id <chatId> --order desc --page-size <chatSize>'
const pending = 'lark-cli <profileOption> approval tasks query --topic 1 --definition-code <approvalCode> --page-size 100'
const asUser = ' --as user --format json'
const asApprovalUser = ' --user-id-type open_id --as user --json'

const grammars = {
  chat: 'lark-cli im +chat-messages-list --chat-id <chat> --start <start> --end <end> --page-size 50 --as user',
  mentions: 'lark-cli im +messages-search --is-at-me --start <start> --end <end> --page-all --page-limit 40 --page-size 50 --as user',
  discoverChats: 'lark-cli im +messages-search --start <start> --end <end> --page-all --page-limit 40 --page-size 50 --as user',
  approvals: 'lark-cli approval tasks query --topic 1 --page-size 100 --as user',
  instance: 'lark-cli approval instances get --instance-code <instance> --as user',
  larkStatus: 'lark-cli <profileOption> auth status --json',
  larkInstance: 'lark-cli <profileOption> approval instances get --instance-code <approvalCode>' + asApprovalUser,
  larkPending: pending + asApprovalUser,
  larkPendingPage: pending + ' <pageOption>' + asApprovalUser,
  larkRooms: rooms + asUser,
  larkRoomsPage: rooms + ' <pageOption>' + asUser,
  larkHistory: history + asUser,
  larkHistoryPage: history + ' <pageOption>' + asUser,
  larkExactHistory: 'lark-cli <profileOption> api GET /open-apis/im/v1/messages --as user --params <historyParams> --format json',
  larkChatMembers: 'lark-cli <profileOption> api GET <chatMembersPath> --as user --format json',
  larkChatMembersPage: 'lark-cli <profileOption> api GET <chatMembersPath> --as user --params <chatMembersParams> --format json',
} as const

export type FeishuOperation = keyof typeof grammars
export type Operation = FeishuOperation

const withCursor = immutableSet<FeishuOperation>(['chat', 'mentions', 'discoverChats', 'approvals'])

const patterns: Record<string, RegExp> = {
  '<start>': isoPattern,
  '<end>': isoPattern,
  '<chat>': /^(?:oc_[A-Za-z0-9_]+|\d{1,32})$/,
  '<instance>': /^(?:[a-f\d]{24}|\d{1,32}|[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12})$/i,
}

const checkedFields: Record<string, (v: string) => boolean> = {
  '<profileOption>': v => v.startsWith('--profile=') && profileName.safeParse(v.slice(10)).success,
  '<pageOption>': v => v.startsWith('--page-token=') && pageToken.safeParse(v.slice(13)).success,
  '<chatId>': v => chatID.safeParse(v).success,
  '<approvalCode>': v => approvalCode.safeParse(v).success,
  '<chatSize>': v => /^(?:[1-9]|[1-4]\d|50)$/u.test(v),
  '<historyParams>': exactHistoryParams,
  '<chatMembersPath>': v => /^\/open-apis\/im\/v1\/chats\/oc_[A-Za-z0-9_-]{1,180}\/members$/u.test(v),
  '<chatMembersParams>': chatMembersParams,
}

const helpers = createCommandGrammarHelpers<FeishuOperation>({
  grammars,
  withCursor,
  patterns,
  checkedFields,
})

export const { assertReadOnly, commandFor, describe, commandDigest } = helpers

export function registerFeishuReadCommands(commands: ExecCommands): () => void {
  return commands.registerExecReadValidator('lark-cli', assertReadOnly)
}

export function createFeishuCommands(slots?: ReadSlots): ExecCommands {
  const commands = new ExecCommands(slots)
  registerFeishuReadCommands(commands)
  return commands
}
