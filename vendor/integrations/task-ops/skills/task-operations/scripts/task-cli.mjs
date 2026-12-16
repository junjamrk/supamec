import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { delimiter, dirname, join } from 'node:path';

export function fields(value, names, name) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${name} 必须是对象`);
  const unknown = Object.keys(value).find(key => !names.includes(key));
  if (unknown) throw new Error(`${name}.${unknown} 不是支持的字段`);
}
export function text(value, name) {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`${name} 必须是非空字符串`);
  return value;
}
export const notArchived = row => row?.archived !== true && row?.status !== 'archived';
export function cliRunner(workspace, binary = 'task-cli') {
  return (args, { input } = {}) => {
    const child = spawnSync(binary, ['--json', ...args], { cwd: workspace, encoding: 'utf8', input, maxBuffer: 8 * 1024 * 1024 });
    let payload;
    try { payload = JSON.parse(child.stdout || '{}'); } catch { /* 日志文本不是成功回执。 */ }
    // `notify` 命令不包 ok 信封，原样回显后端 {code:0,message,data}；其余命令仍以 ok:true 为准。
    const accepted = payload?.ok === true || (args[0] === 'notify' && payload?.ok === undefined && payload?.code === 0);
    if (child.error || child.status !== 0 || !accepted) {
      const error = new Error(payload?.error?.message ?? child.error?.message ?? 'SupaMec CLI 未返回成功 JSON');
      error.cliError = payload?.error ?? { code: child.error?.code ?? 'CLI_FAILED', message: child.stderr || error.message };
      throw error;
    }
    return payload;
  };
}
// Endpoints the CLI does not wrap go through the installed CLI's own API client,
// like core/task-center/api-bridge.ts: same login and PPE routing, and the
// credentials stay inside that subprocess.
const apiScript = `
const { createRequire } = require('node:module');
const input = JSON.parse(process.argv[1]);
const req = createRequire(input.entry);
const fail = (code, data) => { console.log(JSON.stringify({ error: { code, data } })); process.exitCode = 1; };
(async () => {
  let api;
  try {
    req('./utils/invocation.js').setInvocationOptions({});
    const { TaskWorkbenchApiClient } = req('./api/index.js');
    api = new TaskWorkbenchApiClient({ retryCount: 0, retryOnUnauthorized: false, followRedirects: false, timeoutMs: 8000 });
  } catch { return fail('smc_api_bridge_unavailable'); }
  const result = await api.postJson(input.path, input.body);
  if (result.code !== 0) return fail('smc_api_rejected', { apiCode: result.code, message: result.message });
  console.log(JSON.stringify({ ok: true, data: result.data }));
})().catch(e => fail('smc_api_request_failed', { status: e?.data?.status }));
`;
export function apiRunner(workspace, binary = 'task-cli') {
  return (path, body) => {
    const bin = (process.env.PATH || '').split(delimiter).map(dir => join(dir, binary)).find(file => existsSync(file));
    let entry;
    try {
      entry = realpathSync(bin);
      if (JSON.parse(readFileSync(join(dirname(dirname(entry)), 'package.json'), 'utf8')).name !== '@supamec/task-cli' ||
          !existsSync(join(dirname(entry), 'api/index.js')) || !existsSync(join(dirname(entry), 'utils/invocation.js'))) entry = undefined;
    } catch { entry = undefined; }
    if (!entry) {
      const error = new Error('已安装的 SupaMec CLI 不提供 API 客户端');
      error.apiError = { code: 'smc_api_bridge_unavailable' };
      throw error;
    }
    const child = spawnSync(process.execPath, ['-e', apiScript, JSON.stringify({ entry, path, body })],
      { cwd: workspace, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 });
    let payload;
    try { payload = JSON.parse(child.stdout || '{}'); } catch { /* 非 JSON 输出不是成功回执。 */ }
    if (child.error || child.status !== 0 || payload?.ok !== true) {
      const error = new Error(payload?.error?.data?.message ?? payload?.error?.code ?? 'SupaMec API 未返回成功 JSON');
      error.apiError = payload?.error ?? { code: 'smc_api_request_failed' };
      throw error;
    }
    return payload.data;
  };
}
export function readGroup(run, groupId) {
  const envelope = run(['task-center', 'group', 'get', groupId, '--with', 'tasks']);
  let result = envelope.result;
  if (result?.groupId !== groupId || !result.detail || typeof result.detail !== 'object' || Array.isArray(result.detail))
    throw new Error('任务组身份或任务目录不完整');
  if (result.detail.group !== undefined && result.detail.group?.groupId !== groupId) throw new Error('任务组实际身份不匹配');
  // Installed CLI preserves the server's omitempty empty task list. Normalize only
  // this successful, fully identified Group-detail envelope, never malformed lists.
  if (!Object.hasOwn(result.detail, 'tasks') && envelope.ok === true &&
      envelope.resource?.type === 'task_group' && envelope.resource.groupId === groupId &&
      result.detail.group?.groupId === groupId && [1, 2, 'active', 'archived'].includes(result.detail.group.status))
    result = { ...result, detail: { ...result.detail, tasks: [] } };
  if (!Array.isArray(result.detail.tasks)) throw new Error('任务组身份或任务目录不完整');
  if (result.detail.tasks.some(task => typeof task?.taskId !== 'string' || !task.taskId.trim())) throw new Error('任务目录包含缺失身份的记录');
  return { ...result, detail: { ...result.detail, tasks: result.detail.tasks.filter(notArchived) } };
}
export function readTask(run, taskId) {
  const envelope = run(['task-center', 'get', taskId, '--with', 'consumers']);
  let detail = envelope.result?.detail;
  // The installed CLI omits an empty consumers list for an unclaimed Task.
  // Only normalize that fully identified success envelope; missing execution
  // history on active/failed Tasks or malformed responses remains an error.
  if (detail?.task?.taskId === taskId && !Object.hasOwn(detail, 'consumers') &&
      detail.task.status === 'unclaimed' && envelope.ok === true &&
      envelope.resource?.type === 'task_dispatch' && envelope.resource.taskId === taskId &&
      envelope.result?.taskId === taskId && envelope.result.include === 'consumers')
    detail = { ...detail, consumers: [] };
  if (detail?.task?.taskId !== taskId || !Array.isArray(detail.consumers)) throw new Error('任务详情或执行记录不完整');
  return { ...detail, consumers: detail.consumers.filter(notArchived) };
}
// Ordinary directories use current, non-archived executions, including when the
// platform returns archived rows. Archive recovery has its own explicit query.
export function readGroupConsumers(run, group) {
  return group.detail.tasks.filter(notArchived).flatMap(task => {
    const detail = readTask(run, task.taskId);
    return notArchived(detail.task) ? detail.consumers : [];
  });
}
// Mailbox CLI identities are in the public envelope.resource, not top-level result fields.
export function mailboxIdentity(payload, scope) {
  if (payload?.resource?.groupId !== scope.groupId) throw new Error('Mailbox 返回的任务组身份不匹配');
  if (scope.sessionId !== undefined && payload.resource.sessionId !== scope.sessionId)
    throw new Error('Mailbox 返回的 Session 不匹配');
  return payload.resource;
}

// A tag records the intended Group, not completed collaboration membership.
export const dispatchGroupTag = groupId => `e2e-group:${createHash('sha256').update(groupId).digest('hex')}`;
export function intendedForGroup(task, groupId) {
  return task.tags?.includes(dispatchGroupTag(groupId)) === true;
}

