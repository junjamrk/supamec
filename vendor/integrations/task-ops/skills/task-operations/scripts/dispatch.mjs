#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { readFileSync, realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs, isDeepStrictEqual } from 'node:util';
import { cliRunner, readGroup, readTask, dispatchGroupTag, intendedForGroup } from './task-cli.mjs';
import { renderTaskDescription } from './task-description.mjs';
import { validateTaskDefinition } from './e2e-plan.mjs';
import { inputResources, validateInputs } from './business-inputs.mjs';
export { cliRunner } from './task-cli.mjs';

const presets = JSON.parse(readFileSync(new URL('../references/execution-presets.json', import.meta.url), 'utf8'));
const actions = ['create', 'create-only', 'start', 'retry'];
const terminal = new Set(['completed', 'cancelled']);
const active = new Set(['picked', 'claimed', 'running', 'sleeping']);

function fields(value, names, name) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${name} 必须是对象`);
  const unknown = Object.keys(value).find(key => !names.includes(key));
  if (unknown) throw new Error(`${name}.${unknown} 不是支持的字段`);
}
function text(value, name) {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`${name} 必须是非空字符串`);
  return value;
}
function strings(value, name, nonempty = false) {
  if (!Array.isArray(value) || (nonempty && !value.length)) throw new Error(`${name} 必须是${nonempty ? '非空' : ''}数组`);
  value.forEach((item, index) => text(item, `${name}[${index}]`));
}
function ref(value, name) {
  text(value?.resourceId, `${name}.resourceId`);
  if (!Number.isSafeInteger(value.version) || value.version < 1) throw new Error(`${name}.version 必须是正整数`);
}
function stable(value) {
  if (Array.isArray(value)) return value.map(stable);
  if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map(key => [key, stable(value[key])]));
  return value;
}
const hash = value => createHash('sha256').update(JSON.stringify(stable(value))).digest('hex');

export function validateRequest(input) {
  fields(input, ['scope', 'requestId', 'task', 'execution', 'resources', 'taskContext', 'expectedConsumerIds', 'notify'], 'input');
  if (input.notify !== undefined) {
    fields(input.notify, ['chatId'], 'notify');
    if (!/^oc_[A-Za-z0-9]+$/.test(text(input.notify.chatId, 'notify.chatId'))) throw new Error('notify.chatId 必须是 oc_ 开头的飞书群 ID');
  }
  if (input.taskContext !== undefined) {
    fields(input.taskContext, ['reportToMemberConsumerId', 'codeCheckpoint'], 'taskContext');
    text(input.taskContext.reportToMemberConsumerId, 'taskContext.reportToMemberConsumerId');
    if (typeof input.taskContext.codeCheckpoint !== 'boolean') throw new Error('taskContext.codeCheckpoint 必须是布尔值');
  }
  if (input.execution !== undefined) {
    fields(input.execution, ['llmModel'], 'execution');
    text(input.execution.llmModel, 'execution.llmModel');
  }
  fields(input.scope, ['groupId', 'taskKey', 'action', 'taskId', 'consumerId'], 'scope');
  text(input?.requestId, 'requestId');
  text(input.scope?.groupId, 'scope.groupId');
  text(input.scope?.taskKey, 'scope.taskKey');
  if (!actions.includes(input.scope.action)) throw new Error('scope.action 必须是 create/create-only/start/retry');
  if (input.scope.taskId !== undefined) text(input.scope.taskId, 'scope.taskId');
  if (input.scope.action === 'retry') {
    text(input.scope.consumerId, 'scope.consumerId');
    if (input.expectedConsumerIds !== undefined) throw new Error('retry 使用 scope.consumerId，不接受 expectedConsumerIds');
  } else if (input.scope.consumerId !== undefined) throw new Error('scope.consumerId 仅用于 retry');
  if (['create', 'create-only'].includes(input.scope.action) && input.scope.taskId !== undefined)
    throw new Error('创建操作不能指定已有 taskId');
  if (input.resources !== undefined) {
    if (!Array.isArray(input.resources)) throw new Error('resources 必须是数组');
    input.resources.forEach((item, index) => {
      fields(item, ['role', 'resourceId', 'version'], `resources[${index}]`);
      ref(item, `resources[${index}]`); text(item.role, `resources[${index}].role`);
    });
  }
  if (input.expectedConsumerIds !== undefined) {
    strings(input.expectedConsumerIds, 'expectedConsumerIds');
    if (new Set(input.expectedConsumerIds).size !== input.expectedConsumerIds.length) throw new Error('expectedConsumerIds 不能重复');
  }
  const task = input.task;
  validateTaskDefinition(task, { requireAssignees: true });
  if (task.inputs !== undefined) validateInputs(task.inputs, { resolved: true });
  if (input.scope.action !== 'create-only' || task?.preset !== undefined) text(task?.preset, 'task.preset');
  strings(task?.assignees, 'task.assignees', true);
  if (task.assignees.some(name => name.includes(','))) throw new Error('负责人不能包含 CSV 分隔符');
  if (task.project !== undefined) text(task.project, 'task.project');
  if (['start', 'retry'].includes(input.scope.action)) {
    text(input.scope.taskId, 'scope.taskId');
    if (input.scope.action === 'start') strings(input.expectedConsumerIds, 'expectedConsumerIds');
  }
}

export function prepare(input, projectConfig = {}) {
  validateRequest(input);
  const resources = [...(input.resources ?? []), ...inputResources(input.task.inputs)];
  // 独立创建只保存任务，不要求尚未选择的执行环境；启动配置在 start 时确定。
  const createOnly = input.scope.action === 'create-only';
  const knownPreset = Object.hasOwn(presets.presets, input.task.preset) ? presets.presets[input.task.preset] : undefined;
  const preset = createOnly ? (knownPreset ?? {}) : knownPreset;
  if (!preset) throw new Error(`未知执行预设：${input.task.preset}`);
  const manual = preset.executionMode === 'manual';
  if (manual && !createOnly) throw new Error(`${input.task.preset} 仅支持 create-only：创建 SupaMec 手动任务，由本地 Codex 手动领取，不自动启动或重试 Aiden`);
  let project = {};
  if (!createOnly && input.task.project !== undefined) {
    project = projectConfig.projects?.[input.task.project]?.[input.task.preset];
    if (!project) throw new Error(`缺少项目 ${input.task.project} 的 ${input.task.preset} 执行配置`);
    fields(project, ['spaceId', 'teamId', 'agentTeamId', 'aidenType', 'llmModel', 'projects'], '项目配置');
  }
  // 预设说明供调用方选择，不进入启动配置。
  const { description: presetDescription, inputs: presetInputs, outputs: presetOutputs, ...executionPreset } = preset;
  const execution = createOnly ? {} : { ...presets.defaults, ...executionPreset, ...project, ...input.execution };
  if (!createOnly) for (const key of ['spaceId', 'teamId']) text(execution[key], `执行配置.${key}`);
  for (const key of ['agentTeamId', 'aidenType', 'llmModel']) if (execution[key] !== undefined) text(execution[key], `执行配置.${key}`);
  // 项目配置只解析已确认的启动仓库，不从业务任务目标推断仓库或开发分支。
  if (preset.requiresProjects && (!Array.isArray(execution.projects) || !execution.projects.length))
    throw new Error('代码任务缺少项目仓库和检出分支配置');
  if (execution.projects !== undefined) {
    if (!Array.isArray(execution.projects) || execution.projects.length > 20) throw new Error('执行仓库必须是最多 20 项的数组');
    execution.projects.forEach((item, index) => {
      fields(item, ['projectId', 'branch', 'targetSubmodulePath'], `执行仓库[${index}]`);
      text(item.projectId, `执行仓库[${index}].projectId`); text(item.branch, `执行仓库[${index}].branch`);
      if (item.targetSubmodulePath !== undefined) text(item.targetSubmodulePath, `执行仓库[${index}].targetSubmodulePath`);
    });
  }
  const tags = [
    `e2e-work:${hash(input.scope.taskKey)}`,
    `e2e-request:${hash(input.requestId)}`,
    dispatchGroupTag(input.scope.groupId),
  ];
  if (createOnly) tags.push('e2e-create-only:v1');
  if (manual) tags.push('e2e-manual:v1');
  const description = renderTaskDescription(input);
  // 群 ID 同时写进任务的飞书上下文（taskSource.feishuExtra），任务才记得自己来自哪个群；只传 --chat-id 不会落库。
  const createArgs = ['task-center', 'create', '--type', 'manual', '--source', 'api',
    '--title', input.task.title, '--description', description, '--assignee', input.task.assignees.join(','),
    '--tags', tags.join(','), '--group-id', input.scope.groupId,
    ...(input.notify ? ['--feishu-context', JSON.stringify({ chatId: input.notify.chatId, chatType: 'group' })] : [])];
  const claimArgs = taskId => {
    if (createOnly) throw new Error('create-only 不生成自动领取命令');
    const args = ['task-center', 'claim', taskId, '--source', 'aiden', '--space-id', execution.spaceId, '--team-id', execution.teamId];
    if (execution.agentTeamId) args.push('--agent-team-id', execution.agentTeamId);
    if (execution.aidenType) args.push('--aiden-type', execution.aidenType);
    if (execution.llmModel) args.push('--llm-model', execution.llmModel);
    if (execution.projects?.length) args.push('--project-list', JSON.stringify(execution.projects));
    return args;
  };
  // 群里只需知道新任务、执行人和去哪里看；身份与状态仍以 SupaMec 为准。
  const notifyArgs = taskId => {
    const heading = { 'create-only': '新任务待领取', create: '新任务已启动', start: '任务已启动', retry: '任务已重新启动' }[input.scope.action];
    const people = input.task.assignees.map(name => `<at email=${name.includes('@') ? name : `${name}@bytedance.com`}></at>`).join(' ');
    const mode = input.scope.action === 'create-only'
      ? (manual ? '在 SupaMec 工作台领取后，用本地 Codex 执行' : '已创建，等待启动')
      : '已在 Aiden 自动执行';
    const content = [`**执行人**：${people}（${input.task.assignees.join('、')}）`, `**执行方式**：${mode}`, `**任务 ID**：${taskId}`].join('\n');
    const link = `https://incentive.bytedance.net/supamec/workbench/taskgroup?group_id=${encodeURIComponent(input.scope.groupId)}`;
    return ['notify', 'send-webhook', '--chat-id', input.notify.chatId, '--title', `${heading}：${input.task.title}`,
      '--content', content, '--template', 'blue', '--button-json', JSON.stringify({ text: '在 SupaMec 工作台查看', url: link })];
  };
  return { execution, tags, resources, createArgs, claimArgs, notifyArgs };
}

function identities(taskId, consumers = []) {
  const result = taskId ? { taskId } : {};
  // 多执行不能随意挑最新一条作为唯一身份；完整列表由 facts 返回。
  if (consumers.length === 1) {
    const item = consumers[0];
    for (const [key, source] of [['consumerId', 'consumerId'], ['sessionId', 'clientSessionId'], ['aidenRunId', 'aidenRunId']])
      if (typeof item[source] === 'string' && item[source]) result[key] = item[source];
  }
  return result;
}

export function dispatch(input, { run, projectConfig = {}, apply = false, preview = false } = {}) {
  let prepared;
  try { prepared = prepare(input, projectConfig); }
  // 输入尚未通过校验时不能把非法 scope 原样放进公开输出合同。
  catch (error) { return { outcome: 'blocked', summary: error.message }; }
  const requestEvidence = { sha256: hash(input), preset: input.task.preset === undefined
    ? { state: 'omitted' } : { state: 'provided', value: input.task.preset } };
  const result = (outcome, summary, extra = {}) => ({ outcome, summary, scope: input.scope,
    requestId: input.requestId, requestEvidence, ...extra });
  if (preview) return result('preview', '仅解析输入和配置，未查询或修改 SupaMec', {
    commands: [
      ...(['create', 'create-only'].includes(input.scope.action)
        ? [prepared.createArgs, ...(input.scope.action === 'create' ? [prepared.claimArgs('<created-task-id>')] : [])]
        : [prepared.claimArgs(input.scope.taskId)]),
      ...(input.notify ? [prepared.notifyArgs(input.scope.taskId ?? '<created-task-id>')] : []),
    ],
  });
  if (typeof run !== 'function') return result('blocked', '需要提供 SupaMec CLI 调用器');
  // 任务已真实创建或启动；群卡片只是通知，失败不改变派发结果，也不自动重发。
  const announce = output => {
    if (!input.notify) return output;
    const notification = { chatId: input.notify.chatId };
    try {
      // notify 命令回显后端 {code,data}，没有 result 包装。
      const sent = run(prepared.notifyArgs(output.identities.taskId));
      const messageId = sent?.data?.messageId ?? sent?.result?.messageId;
      return { ...output, notification: { ...notification, status: 'sent', ...(messageId ? { messageId } : {}) } };
    } catch (error) {
      return { ...output, notification: { ...notification, status: 'failed', error: error.cliError ?? { message: error.message } } };
    }
  };
  const queryTask = taskId => readTask(run, taskId);
  // 回读任务自带的飞书上下文，确认群已记在任务上；缺失只记事实，不回滚创建。
  const chatBinding = detail => input.notify
    ? { chatBinding: detail.task.taskSource?.feishuExtra?.chatId === input.notify.chatId ? 'confirmed' : 'not_confirmed' } : {};
  let taskId = input.scope.taskId;
  let writeStage, createdBinding = {};
  try {
    let groupResult = readGroup(run, input.scope.groupId);
    if (![1, 'active'].includes(groupResult.detail.group?.status))
      return result('blocked', '目标小组不是已确认的 active 小组，未创建或启动');
    const creating = ['create', 'create-only'].includes(input.scope.action);
    if (input.scope.action !== 'create-only') {
      const model = prepared.execution.llmModel;
      if (!model) return result('blocked', '缺少执行模型；调用者查询可用模型并通过 execution.llmModel 提供选择，未创建或启动');
      const models = run(['task-center', 'aiden', 'models']).result;
      if (!Array.isArray(models?.items) || !Number.isSafeInteger(models.count) || models.count !== models.items.length ||
          models.items.some(item => typeof item?.value !== 'string' || !item.value.trim()) ||
          new Set(models.items.map(item => item.value)).size !== models.items.length)
        return result('blocked', '可用模型列表不完整或身份不明确，未创建或启动');
      if (!models.items.some(item => item.value === model))
        return result('blocked', '所选执行模型当前不可用，未创建或启动', { facts: { selectedModel: model, availableModels: models.items } });
    }
    const tasks = groupResult.detail.tasks;
    if (!creating) {
      const detail = queryTask(taskId);
      const tags = detail.task.tags, workTag = prepared.tags[0];
      if (!Array.isArray(tags) || tags.some(tag => typeof tag !== 'string'))
        return result('needs_decision', '目标任务标签不可核验', { facts: detail });
      // Untagged tasks require real group membership. Keep the older, not-yet-
      // joined dispatch path only when both work and intended-group tags match.
      if (!tasks.some(task => task.taskId === taskId) &&
          !(tags.includes(workTag) && intendedForGroup(detail.task, input.scope.groupId)))
        return result('needs_decision', '目标任务未确认属于指定小组，且不满足原派发关联', { facts: detail });
      if (tags.some(tag => tag.startsWith('e2e-work:') && tag !== workTag))
        return result('needs_decision', '目标任务工作标识冲突；不操作其他工作', { facts: detail });
      if (detail.task.taskKind !== 'standard' || detail.task.archived === true)
        return result('needs_decision', '仅启动或重试未归档的普通业务任务', { facts: detail });
      if (tags.includes('e2e-manual:v1'))
        return result('needs_decision', '目标是本地手动领取任务，不能通过更换预设自动启动或重试 Aiden', { facts: detail });
      const retrying = input.scope.action === 'retry';
      if (retrying) {
        const targets = detail.consumers.filter(item => item.consumerId === input.scope.consumerId);
        if (targets.length !== 1 || targets[0].status !== 'failed')
          return result('needs_decision', '指定 Consumer 不属于目标任务、身份不唯一或并非已确认失败，未重试', { facts: detail });
      } else {
        if (hash(detail.consumers.map(item => item.consumerId).sort()) !== hash([...input.expectedConsumerIds].sort()))
          return result('needs_decision', '执行记录与 expectedConsumerIds 不一致，未启动', { facts: detail });
        if (terminal.has(detail.task.status) || detail.consumers.some(item => active.has(item.status) || terminal.has(item.status)))
          return result('needs_decision', '目标已有活动执行、已完成执行或终态任务，未重复启动', { facts: detail });
        if (!['unclaimed', 'pending'].includes(detail.task.status))
          return result('needs_decision', '任务自身状态不支持当前启动操作或状态未知，未启动', { facts: detail });
        if (detail.consumers.length)
          return result('needs_decision', 'start 不适用于已有执行历史的任务，未启动', { facts: detail });
      }
    }
    // 固定输入版本；currentVersion 是最新版本，不是本次 resolve 选中的版本。
    for (const item of prepared.resources) {
      const resource = run(['task-center', 'resource', 'resolve', '--resource-id', item.resourceId, '--resource-version', String(item.version)]).result?.resource;
      if (resource?.resourceId !== item.resourceId || resource.selectedVersion?.version !== item.version)
        return result('blocked', `资料 ${item.role} 无法通过当前 CLI 读取指定版本 ${item.version}`, {
          identities: identities(taskId), facts: { required: item, actual: resource },
        });
    }
    if (!apply) return result('ready', '派发检查通过，尚未创建或启动任务', { identities: identities(taskId) });
    if (creating) {
      writeStage = 'create';
      const created = run(prepared.createArgs).result;
      if (typeof created?.taskId !== 'string' || !created.taskId) throw new Error('创建请求未返回真实 taskId');
      taskId = created.taskId;
      // 创建时写入 Task→Group；执行 Session 尚未启动，仍由执行方注册到原 Consumer。
      // 回读真实组关系，不把派发标签或创建成功当作已经入组。
      const detail = queryTask(taskId);
      const expectedDescription = prepared.createArgs[prepared.createArgs.indexOf('--description') + 1];
      if (detail.task.title !== input.task.title || detail.task.description !== expectedDescription ||
          !Array.isArray(detail.task.assignees) || !isDeepStrictEqual([...detail.task.assignees].sort(), [...input.task.assignees].sort()))
        return result('uncertain', '任务已创建，但标题、描述或执行人与本次请求不符或不可核验；保留原任务身份，不启动、通知或重复创建', {
          identities: identities(taskId), facts: detail,
        });
      if (detail.consumers.length || !['unclaimed', 'pending'].includes(detail.task.status) || !prepared.tags.every(tag => detail.task.tags?.includes(tag)))
        return result('needs_decision', '创建后的任务标识或执行情况已变化，未启动', { identities: identities(taskId), facts: detail });
      groupResult = readGroup(run, input.scope.groupId);
      if (![1, 'active'].includes(groupResult.detail.group?.status) || !groupResult.detail.tasks.some(task => task.taskId === taskId))
        return result('uncertain', '任务已创建，但未确认仍归属目标 active 小组；保留原任务身份，未启动，不重复创建', {
          identities: identities(taskId), facts: { ...detail, group: groupResult.detail, groupMembership: 'not_confirmed' },
        });
      if (input.scope.action === 'create-only') return announce(result('created', '任务已创建并加入协作小组，未启动；Session 注册由执行方开工后完成', {
        identities: identities(taskId), facts: { ...detail, groupMembership: 'confirmed', sessionRegistration: 'not_confirmed', ...chatBinding(detail) },
      }));
      createdBinding = chatBinding(detail);
    }
    writeStage = 'claim';
    const claimed = run(prepared.claimArgs(taskId)).result;
    if (typeof claimed?.consumerId !== 'string' || !claimed.consumerId || typeof claimed.aiden?.runId !== 'string' || !claimed.aiden.runId)
      throw new Error('启动请求未返回真实 Consumer/Aiden Run 身份');
    return announce(result('started', 'Aiden 执行已创建；尚未确认 Session 注册或通信就绪', {
      identities: { taskId, consumerId: claimed.consumerId, aidenRunId: claimed.aiden.runId },
      facts: { aiden: claimed.aiden, groupMembership: groupResult.detail.tasks.some(task => task.taskId === taskId) ? 'confirmed' : 'not_confirmed', sessionRegistration: 'not_confirmed', ...createdBinding },
    }));
  } catch (error) {
    let facts;
    if (writeStage && taskId) {
      try { facts = queryTask(taskId); } catch { /* 保留原失败与已知身份，不重发写入。 */ }
    }
    return result(writeStage ? 'uncertain' : 'blocked', error.message, {
      identities: identities(taskId), facts,
      error: { stage: writeStage ?? 'check', ...(error.cliError ?? {}) },
    });
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const { values } = parseArgs({ options: {
      input: { type: 'string' }, 'project-config': { type: 'string' }, workspace: { type: 'string' },
      apply: { type: 'boolean' }, check: { type: 'boolean' },
    } });
    if (!values.input) throw new Error('需要 --input <JSON文件>；默认仅预览，--check 只查询，--apply 才执行写入');
    if (values.apply && values.check) throw new Error('--apply 与 --check 互斥');
    const input = JSON.parse(readFileSync(resolve(values.input), 'utf8'));
    const config = values['project-config'] ? JSON.parse(readFileSync(resolve(values['project-config']), 'utf8')) : {};
    const output = dispatch(input, {
      projectConfig: config, run: cliRunner(resolve(values.workspace ?? process.cwd())),
      apply: values.apply === true, preview: !values.apply && !values.check,
    });
    console.log(JSON.stringify(output, null, 2));
    if (['blocked', 'uncertain'].includes(output.outcome)) process.exitCode = 1;
  } catch (error) {
    console.log(JSON.stringify({ outcome: 'blocked', summary: error.message }));
    process.exitCode = 1;
  }
}
