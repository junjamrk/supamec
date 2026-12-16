#!/usr/bin/env node
import { readFileSync, realpathSync, existsSync, statSync } from 'node:fs';
import { resolve, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { cliRunner, fields, text, readGroup, readTask, readGroupConsumers, notArchived, mailboxIdentity, intendedForGroup } from './task-cli.mjs';

const kinds = ['tasks', 'details', 'resources', 'artifacts', 'mailbox', 'trace'];
export function validateQuery(input) {
  fields(input, ['scope', 'include', 'page', 'pageSize', 'cursor', 'mailboxSessionId', 'traceOutput'], 'input');
  fields(input.scope, ['groupId', 'taskId', 'consumerId'], 'scope');
  text(input.scope.groupId, 'scope.groupId');
  for (const key of ['taskId', 'consumerId']) if (input.scope[key] !== undefined) text(input.scope[key], `scope.${key}`);
  if (input.scope.consumerId !== undefined && !input.scope.taskId) throw new Error('consumerId 需要同时指定 taskId');
  if (input.include !== undefined && (!Array.isArray(input.include) || !input.include.length ||
      new Set(input.include).size !== input.include.length || input.include.some(item => !kinds.includes(item))))
    throw new Error('include 必须是非空、不重复的已支持查询类别列表');
  for (const key of ['page', 'pageSize']) if (input[key] !== undefined && (!Number.isSafeInteger(input[key]) || input[key] < 1 || (key === 'pageSize' && input[key] > 100)))
    throw new Error(`${key} 必须是正整数；pageSize 最大 100`);
  for (const key of ['cursor', 'mailboxSessionId', 'traceOutput']) if (input[key] !== undefined) text(input[key], key);
  const include = input.include ?? ['tasks'];
  if (include.some(kind => ['trace'].includes(kind)) && !input.scope.consumerId)
    throw new Error('Trace 查询需要确切的 taskId/consumerId，不自动选择执行');
  if (include.includes('trace') && (!input.traceOutput || !isAbsolute(input.traceOutput))) throw new Error('traceOutput 必须为绝对文件路径');
  if (include.includes('mailbox') && !input.mailboxSessionId) throw new Error('Mailbox 查询需要明确的 mailboxSessionId');
  if (input.scope.taskId && include.includes('artifacts')) throw new Error('artifacts 查询使用整个 group；任务资源请选 resources');
}

export function query(input, { run, preview = false } = {}) {
  try { validateQuery(input); } catch (error) { return { outcome: 'blocked', summary: error.message }; }
  const include = input.include ?? ['tasks'], scope = input.scope;
  const result = (outcome, summary, sections = []) => ({ outcome, summary, scope, queriedAt: new Date().toISOString(), sections });
  if (preview) return result('preview', '查询参数有效，未访问 SupaMec');
  if (typeof run !== 'function') return result('blocked', '需要提供 SupaMec CLI 调用器');
  const sections = [], detailCache = new Map();
  let group, selected;
  const detailOf = taskId => {
    if (!detailCache.has(taskId)) {
      const detail = readTask(run, taskId);
      if (!notArchived(detail.task)) throw new Error('目标任务已归档，不查询其执行、资源或 Trace');
      detailCache.set(taskId, detail);
    }
    return detailCache.get(taskId);
  };
  let consumers;
  const visibleAsset = item => {
    const resource = item.resource ?? item;
    if (!notArchived(item) || !notArchived(resource) || (item.review && !notArchived(item.review))) return false;
    const taskId = item.taskId ?? item.review?.taskId ?? (resource.scopeType === 'task' ? resource.scopeId : undefined);
    if (taskId && taskId !== scope.taskId && !group.detail.tasks.some(task => task.taskId === taskId)) return false;
    const sessionId = item.sessionId ?? (resource.scopeType === 'session' ? resource.scopeId : undefined);
    const consumerId = item.consumerId ?? item.review?.consumerId ?? (resource.scopeType === 'consumer' ? resource.scopeId : undefined);
    if (sessionId === scope.groupId || (resource.scopeType === 'group' && resource.scopeId === scope.groupId)) return true;
    if (sessionId || consumerId) {
      consumers ??= scope.taskId ? detailOf(scope.taskId).consumers : readGroupConsumers(run, group);
      return consumers.some(row => (!consumerId || row.consumerId === consumerId) &&
        (!sessionId || (row.clientSessionId ?? row.sessionId) === sessionId));
    }
    return true;
  };
  try {
    group = readGroup(run, scope.groupId);
    if ([2, 'archived'].includes(group.detail.group?.status)) throw new Error('目标协作小组已归档，不执行普通查询');
    const tasks = group.detail.tasks;
    const registered = scope.taskId && tasks.some(task => task.taskId === scope.taskId);
    if (scope.taskId && !registered && !intendedForGroup(detailOf(scope.taskId).task, scope.groupId))
      throw new Error('目标任务未加入指定小组，也没有匹配的派发小组标识');
    if (scope.taskId) detailOf(scope.taskId);
    const page = input.page ?? 1, pageSize = input.pageSize ?? 20;
    selected = scope.taskId ? [registered ? tasks.find(task => task.taskId === scope.taskId) : detailOf(scope.taskId).task] : tasks.slice((page - 1) * pageSize, page * pageSize);
    if (scope.consumerId) {
      const matches = detailOf(scope.taskId).consumers.filter(item => item.consumerId === scope.consumerId);
      if (matches.length !== 1) throw new Error('指定 Consumer 不属于目标任务或身份不唯一');
    }
  } catch (error) { return result('blocked', error.message); }

  for (const kind of include) {
    try {
      let data;
      const pageArgs = ['--page', String(input.page ?? 1), '--page-size', String(input.pageSize ?? 20)];
      if (kind === 'tasks') data = {
        items: selected, total: scope.taskId ? selected.length : group.detail.tasks.length,
        page: input.page ?? 1, pageSize: input.pageSize ?? 20,
        hasMore: !scope.taskId && (input.page ?? 1) * (input.pageSize ?? 20) < group.detail.tasks.length,
        ...(scope.taskId ? { groupMembership: group.detail.tasks.some(task => task.taskId === scope.taskId) ? 'registered' : 'not_registered' } : {}),
        scopeNote: '小组目录包含直接关联任务，不要求执行Session已注册；旧任务未入组时按明确taskId查询，不代表全平台快照',
      };
      if (kind === 'details') {
        // 每个任务独立保留成功或失败，不把局部查询失败抹成空列表。
        data = { items: selected.map(task => {
          try { return { taskId: task.taskId, status: 'ok', detail: detailOf(task.taskId) }; }
          catch (error) { return { taskId: task.taskId, status: 'failed', error: error.message }; }
        }), page: input.page ?? 1, pageSize: input.pageSize ?? 20,
          hasMore: !scope.taskId && (input.page ?? 1) * (input.pageSize ?? 20) < group.detail.tasks.length };
      }
      if (kind === 'resources') {
        data = run(['task-center', 'resource', 'list',
          scope.consumerId ? '--consumer-id' : scope.taskId ? '--task-id' : '--group-id',
          scope.consumerId ?? scope.taskId ?? scope.groupId, '--include-versions', ...pageArgs]).result;
        if (!Array.isArray(data?.list?.items)) throw new Error('Resource 目录响应不完整');
        data = { ...data, list: { ...data.list, items: data.list.items.filter(visibleAsset) } };
      }
      if (kind === 'artifacts') {
        data = run(['task-center', 'artifacts', '--group-id', scope.groupId, ...pageArgs]).result;
        if (!Array.isArray(data?.items) || !data.pagination) throw new Error('协作产物目录或分页响应不完整');
        // The public lightweight catalog is authoritative for this query. Do not
        // return the redundant raw aggregation, which may retain archived owners.
        const { artifacts, ...catalog } = data;
        data = { ...catalog, items: data.items.filter(visibleAsset) };
      }
      if (kind === 'mailbox') {
        const envelope = run(['task-center', 'mailbox', 'list', '--group-id', scope.groupId,
          '--session-id', input.mailboxSessionId, '--limit', String(input.pageSize ?? 20),
          ...(input.cursor ? ['--cursor', input.cursor] : [])]);
        mailboxIdentity(envelope, { groupId: scope.groupId, sessionId: input.mailboxSessionId });
        data = envelope.result;
        if (!Array.isArray(data?.messages)) throw new Error('Mailbox 信封列表不完整');
        data = { ...data, messages: data.messages.filter(notArchived), scopeNote: '指定 Session 当前成员可见的未归档邮件信封；无正文，不代表全组通信记录' };
      }
      if (kind === 'trace') {
        if (existsSync(input.traceOutput)) throw new Error('traceOutput 已存在，拒绝覆盖');
        data = run(['task-center', 'telemetry', 'export', scope.consumerId, '--output', input.traceOutput]).result;
        if (data?.consumerId !== scope.consumerId || data?.filePath !== input.traceOutput || !existsSync(input.traceOutput) || !statSync(input.traceOutput).isFile() || statSync(input.traceOutput).size !== data.bytes)
          throw new Error('Trace 导出身份或实际文件未确认');
      }
      if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('查询未返回结构化事实');
      const failed = kind === 'details' && data.items.some(item => item.status === 'failed');
      sections.push({ kind, status: failed ? 'partial' : 'ok', data });
    } catch (error) { sections.push({ kind, status: 'failed', error: error.message }); }
  }
  return result(sections.every(item => item.status === 'ok') ? 'queried' : 'partial', '已返回所选范围的查询事实；不判断业务完成', sections);
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const { values } = parseArgs({ options: { input: { type: 'string' }, workspace: { type: 'string' }, preview: { type: 'boolean' } } });
    if (!values.input) throw new Error('需要 --input <JSON文件>；--preview 不访问 SupaMec');
    const output = query(JSON.parse(readFileSync(resolve(values.input), 'utf8')), {
      run: cliRunner(resolve(values.workspace ?? process.cwd())), preview: values.preview === true,
    });
    console.log(JSON.stringify(output, null, 2));
    if (['blocked', 'partial'].includes(output.outcome)) process.exitCode = 1;
  } catch (error) { console.log(JSON.stringify({ outcome: 'blocked', summary: error.message })); process.exitCode = 1; }
}
