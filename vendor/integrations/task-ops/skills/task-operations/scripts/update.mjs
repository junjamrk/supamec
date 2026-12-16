#!/usr/bin/env node
import { readFileSync, realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs, isDeepStrictEqual } from 'node:util';
import { cliRunner, readGroup, readTask, fields, text } from './task-cli.mjs';
import { prepare } from './dispatch.mjs';
import { renderTaskDescription } from './task-description.mjs';
import { inputResources } from './business-inputs.mjs';

function strings(value, name) {
  if (!Array.isArray(value) || value.some(v => typeof v !== 'string' || !v.trim()) || new Set(value).size !== value.length)
    throw new Error(`${name} 必须是无重复的字符串数组`);
}
const sameSet = (a, b) => isDeepStrictEqual([...a].sort(), [...b].sort());
const unclaimed = new Set(['unclaimed', 'pending']);
const ongoing = new Set(['picked', 'claimed', 'pending', 'running', 'sleeping', 'waiting_review']);
const ended = new Set(['completed', 'failed', 'cancelled']);
function assigneeChangeIssue({ task, consumers }, target) {
  if ((!unclaimed.has(task.status) && !ongoing.has(task.status)) ||
      consumers.some(c => !ongoing.has(c.status) && !ended.has(c.status)))
    return '任务已结束或执行状态未知，不能调整执行人；先核验原任务';
  if (!consumers.length && unclaimed.has(task.status)) return;
  if (!consumers.some(c => ongoing.has(c.status)))
    return '没有可核验的在途执行，不能将结束或缺失的执行记录当作未承接';
  if (task.assignees.some(person => !target.includes(person)))
    return '任务已承接，只允许保留全部原执行人并追加，不能移除或替换';
}
export function prepareUpdate(input) {
  fields(input, ['scope', 'requestId', 'expected', 'task', 'resources', 'taskContext', 'notify'], 'input');
  fields(input.scope, ['groupId', 'taskId', 'taskKey', 'assignees'], 'scope');
  for (const key of ['groupId', 'taskId', 'taskKey']) text(input.scope[key], `scope.${key}`);
  text(input.requestId, 'requestId');
  fields(input.expected, ['title', 'description', 'tags', 'consumerIds', 'status', 'assignees'], 'expected');
  text(input.expected.title, 'expected.title'); text(input.expected.description, 'expected.description');
  text(input.expected.status, 'expected.status');
  strings(input.expected.tags, 'expected.tags'); strings(input.expected.consumerIds, 'expected.consumerIds');
  if (input.expected.assignees !== undefined) strings(input.expected.assignees, 'expected.assignees');
  const reassign = input.scope.assignees !== undefined;
  if (reassign) {
    strings(input.scope.assignees, 'scope.assignees');
    strings(input.expected.assignees, 'expected.assignees');
    if (!input.scope.assignees.length || input.scope.assignees.some(v => /[,\s]/.test(v)))
      throw new Error('调整执行人须有明确的非空目标，不能包含 CSV 分隔符或空白');
    if (!Array.isArray(input.task?.assignees) || !sameSet(input.scope.assignees, input.task.assignees))
      throw new Error('新执行人与本次授权 scope.assignees 不一致');
  } else if (input.expected.assignees !== undefined &&
      (!Array.isArray(input.task?.assignees) || !sameSet(input.expected.assignees, input.task.assignees))) {
    throw new Error('换执行人须在 scope.assignees 显式授权目标');
  }
  if (input.expected.tags.some(tag => tag.includes(','))) throw new Error('原标签包含 CLI CSV 分隔符，不能安全原样更新');
  if (input.resources === undefined && input.task?.inputs === undefined) throw new Error('修订须明确提供业务 inputs 或兼容 resources（可为空）');
  if (input.resources !== undefined && !Array.isArray(input.resources)) throw new Error('resources 必须是数组');
  let notify = input.notify;
  if (notify === undefined) {
    const chats = [...input.expected.description.matchAll(/^- 触发群（chatId）：`([^`\r\n]*)`。$/gm)];
    if (chats.length > 1) throw new Error('原描述包含多个触发群，请显式提供已核验的 notify.chatId');
    if (chats.length === 1) notify = { chatId: chats[0][1] };
  }
  const generated = prepare({ scope: { groupId: input.scope.groupId, taskKey: input.scope.taskKey, action: 'create-only' },
    requestId: input.requestId, task: input.task, resources: input.resources,
    ...(notify !== undefined ? { notify } : {}),
    ...(input.taskContext ? { taskContext: input.taskContext } : {}) });
  // Meego-created tasks may have no Harness work tag. Exact Task/Group identity
  // is checked below; an existing, different work identity must not be rebound.
  if (input.expected.tags.some(tag => tag.startsWith('e2e-work:') && tag !== generated.tags[0]))
    throw new Error('原任务工作标识冲突');
  // Drop retired content labels when explicitly revising a task. Other tags,
  // including its stable work identity and execution mode, remain unchanged.
  const tags = input.expected.tags.filter(tag => !tag.startsWith('e2e-content:') && !tag.startsWith('e2e-task-content:'));
  // Validation reuses create-only preparation; rendering uses the real update
  // scope so the child's own Task ID is not lost or borrowed from the PMO.
  const description = renderTaskDescription({ ...input, notify });
  return { title: input.task.title, description, tags, assignees: input.task.assignees,
    command: ['task-center', 'update', input.scope.taskId, '--title', input.task.title, '--description', description, '--tags', tags.join(','),
      ...(reassign && !sameSet(input.scope.assignees, input.expected.assignees) ? ['--assignee', input.scope.assignees.join(',')] : [])] };
}
export function updateTask(input, { run, preview = false, apply = false } = {}) {
  let target;
  try { target = prepareUpdate(input); } catch (error) { return { outcome: 'blocked', summary: error.message }; }
  const result = (outcome, summary, facts) => ({ outcome, summary, scope: input.scope, requestId: input.requestId,
    taskId: input.scope.taskId, ...(facts ? { facts } : {}) });
  if (preview) return { ...result('preview', '仅生成内容修订及显式执行人调整，不查询或写入'), commands: [target.command] };
  let writing = false;
  try {
    const group = readGroup(run, input.scope.groupId);
    if (![1, 'active'].includes(group.detail.group?.status) || group.detail.tasks.filter(t => t.taskId === input.scope.taskId).length !== 1)
      return result('needs_decision', '原任务未确认属于目标 active 小组');
    const before = readTask(run, input.scope.taskId), task = before.task;
    if (task.taskKind !== 'standard' || task.archived === true)
      return result('needs_decision', '仅修订未归档的普通业务任务，不操作主协调会话任务', before);
    if (!Array.isArray(task.assignees)) throw new Error('原执行人不可核验');
    const consumerIds = before.consumers.map(c => c.consumerId);
    if (consumerIds.some(id => typeof id !== 'string' || !id) || new Set(consumerIds).size !== consumerIds.length ||
        !sameSet(consumerIds, input.expected.consumerIds) || task.status !== input.expected.status)
      return result('needs_decision', '执行身份或任务状态已变化，先重新核验', before);
    if (!Array.isArray(task.tags)) throw new Error('原任务标签不可核验');
    if (task.title === target.title && task.description === target.description && sameSet(task.tags, target.tags) && sameSet(task.assignees, target.assignees))
      return result('updated', '原任务已是同一修订内容，回读确认，不重复写入', before);
    if (!sameSet(task.assignees, input.expected.assignees ?? input.task.assignees))
      return result('needs_decision', '原执行人已变化，先重新核验，不覆盖第三方分工', before);
    if (task.title !== input.expected.title || task.description !== input.expected.description || !sameSet(task.tags, input.expected.tags))
      return result('needs_decision', '原字段或标签被修改，不覆盖第三方内容', before);
    const changingAssignees = !sameSet(task.assignees, target.assignees);
    if (changingAssignees) {
      const issue = assigneeChangeIssue(before, target.assignees);
      if (issue) return result('needs_decision', issue, before);
    }
    for (const ref of [...(input.resources ?? []), ...inputResources(input.task.inputs)]) {
      const r = run(['task-center', 'resource', 'resolve', '--resource-id', ref.resourceId, '--resource-version', String(ref.version)]).result?.resource;
      const inGroup = r?.scopeType === 'group' && r.scopeId === input.scope.groupId || r?.scopeType === 'session' &&
        group.detail.tasks.some(t => readTask(run, t.taskId).consumers.some(c =>
          !(c.clientSessionId && c.sessionId && c.clientSessionId !== c.sessionId) && (c.clientSessionId ?? c.sessionId) === r.scopeId));
      if (r?.resourceId !== ref.resourceId || r.selectedVersion?.version !== ref.version || !inGroup)
        return result('blocked', '资料固定版本或小组归属未确认，未更新');
    }
    if (!apply) return result('ready', '修订检查通过，尚未写入', before);
    // All updates write content, even without an assignee change. Resource
    // checks may take time; re-read immediately before every actual write.
    // This narrows but cannot close the CLI's non-atomic read/update window.
    const currentGroup = readGroup(run, input.scope.groupId);
    const latest = readTask(run, input.scope.taskId);
    if (![1, 'active'].includes(currentGroup.detail.group?.status) ||
        currentGroup.detail.tasks.filter(t => t.taskId === input.scope.taskId).length !== 1 ||
        !isDeepStrictEqual(latest, before))
      return result('needs_decision', '写入前任务内容、执行或组关系已变化，未写入，请重新核验', latest);
    writing = true;
    run(target.command);
    const after = readTask(run, input.scope.taskId), afterGroup = readGroup(run, input.scope.groupId);
    if (after.task.title !== target.title || after.task.description !== target.description ||
        !Array.isArray(after.task.tags) || !sameSet(after.task.tags, target.tags) ||
        !isDeepStrictEqual(after.consumers, before.consumers) || after.task.status !== task.status ||
        !Array.isArray(after.task.assignees) || !sameSet(after.task.assignees, target.assignees) ||
        after.task.taskKind !== task.taskKind || after.task.archived !== task.archived || ![1, 'active'].includes(afterGroup.detail.group?.status) ||
        afterGroup.detail.tasks.filter(t => t.taskId === input.scope.taskId).length !== 1)
      return result('uncertain', '写入后内容、原执行或组关系未确认，不自动重发', after);
    return result('updated', '原任务内容及目标执行人已回读确认；未停止、启动或转移任何执行', after);
  } catch (error) {
    return { ...result(writing ? 'uncertain' : 'blocked', error.message), error: { stage: writing ? 'update' : 'check', ...(error.cliError ?? {}) } };
  }
}
if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const { values } = parseArgs({ options: { input: { type: 'string' }, workspace: { type: 'string' }, check: { type: 'boolean' }, apply: { type: 'boolean' } } });
    if (!values.input || values.check && values.apply) throw new Error('需要input；check/apply互斥，默认仅预览');
    const output = updateTask(JSON.parse(readFileSync(resolve(values.input), 'utf8')), {
      run: cliRunner(resolve(values.workspace ?? process.cwd())), apply: !!values.apply, preview: !values.apply && !values.check });
    console.log(JSON.stringify(output, null, 2));
    if (['blocked', 'needs_decision', 'uncertain'].includes(output.outcome)) process.exitCode = 1;
  } catch (error) { console.log(JSON.stringify({ outcome: 'blocked', summary: error.message })); process.exitCode = 1; }
}
