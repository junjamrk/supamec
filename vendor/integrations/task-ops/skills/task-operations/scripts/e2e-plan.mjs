#!/usr/bin/env node
// Business schema checks and a read-only single-task handoff. No approval, scheduler or writes.
import { readFileSync, realpathSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { fields, text } from './task-cli.mjs';
import { validateInputs, visitInputs, isTaskOutput, resolveInputs, verifiedDependencies } from './business-inputs.mjs';

const definition = JSON.parse(readFileSync(new URL('../../../schemas/task-definition.schema.json', import.meta.url), 'utf8'));
const schema = JSON.parse(readFileSync(new URL('../../../schemas/e2e-plan.schema.json', import.meta.url), 'utf8'));
const presets = JSON.parse(readFileSync(new URL('../references/execution-presets.json', import.meta.url), 'utf8')).presets;
const businessFields = Object.keys(definition.properties);
const strings = (value, name, nonempty = false) => {
  if (!Array.isArray(value) || nonempty && !value.length) throw new Error(`${name} 必须是${nonempty ? '非空' : ''}数组`);
  value.forEach((v, i) => text(v, `${name}[${i}]`));
};

export function validateTaskDefinition(task, { requireAssignees = false, extraFields = [] } = {}) {
  fields(task, [...businessFields, ...extraFields], 'task');
  for (const key of definition.required) text(task[key], `task.${key}`);
  for (const key of ['preset', 'project']) if (task[key] !== undefined) text(task[key], `task.${key}`);
  if (requireAssignees || task.assignees !== undefined) strings(task.assignees, 'task.assignees', true);
  if (task.inputs !== undefined) validateInputs(task.inputs);
}

export function validateE2ePlan(plan) {
  fields(plan, Object.keys(schema.properties), 'E2E Plan');
  if (plan.schemaVersion !== 1 || !Number.isSafeInteger(plan.version) || plan.version < 1)
    throw new Error('Expected E2E Plan v1 JSON with a positive business version; not a Harness Plan');
  for (const key of ['planId', 'title', 'summary', 'groupId']) text(plan[key], key);
  if (plan.revisionOf !== undefined) {
    fields(plan.revisionOf, ['planPath', 'planDigest'], 'revisionOf');
    if (typeof plan.revisionOf.planPath !== 'string' || !plan.revisionOf.planPath.startsWith('/') ||
        typeof plan.revisionOf.planDigest !== 'string' || !/^[a-f0-9]{64}$/.test(plan.revisionOf.planDigest) || plan.version < 2)
      throw new Error('修订须引用原计划的绝对路径与确切摘要，version 至少为 2');
  }
  if (!Array.isArray(plan.tasks) || !plan.tasks.length) throw new Error('E2E Plan v1 必须包含业务任务');
  const tasks = new Map();
  for (const task of plan.tasks) {
    fields(task, Object.keys(schema.properties.tasks.items.properties), 'planned task');
    validateTaskDefinition(task, { extraFields: ['taskKey', 'schedule', 'dependsOn', 'reason', 'execution'] });
    text(task.taskKey, 'taskKey');
    if (tasks.has(task.taskKey)) throw new Error(`taskKey 重复：${task.taskKey}`);
    tasks.set(task.taskKey, task);
    if (!['now', 'later', 'skip'].includes(task.schedule)) throw new Error('schedule 必须是 now/later/skip');
    strings(task.dependsOn, 'dependsOn');
    if (new Set(task.dependsOn).size !== task.dependsOn.length) throw new Error('dependsOn 不允许重复');
    validateInputs(task.inputs);
    if (task.schedule === 'now') {
      strings(task.assignees, 'task.assignees', true); text(task.preset, 'task.preset');
    } else text(task.reason, 'task.reason');
    if (task.reason !== undefined) text(task.reason, 'task.reason');
    if (task.preset !== undefined && !Object.hasOwn(presets, task.preset)) throw new Error(`未知业务能力预设：${task.preset}`);
    if (task.execution !== undefined) {
      fields(task.execution, ['llmModel'], 'execution'); text(task.execution.llmModel, 'execution.llmModel');
      if (presets[task.preset]?.executionMode === 'manual') throw new Error('手动任务不配置云端执行模型');
    }
  }
  if (!plan.tasks.some(task => task.schedule === 'now') &&
      (!plan.revisionOf || !plan.tasks.some(task => task.schedule === 'skip')))
    throw new Error('没有本轮业务安排；纯取消须引用原计划并由修订比较核验');
  const visiting = new Set(), visited = new Set();
  const check = key => {
    if (visiting.has(key)) throw new Error('业务任务依赖存在循环');
    if (visited.has(key)) return;
    const task = tasks.get(key);
    if (!task) throw new Error(`依赖引用不存在的 taskKey：${key}`);
    visiting.add(key);
    for (const dependency of task.dependsOn) {
      check(dependency);
      if (task.schedule === 'now' && tasks.get(dependency).schedule !== 'now')
        throw new Error('本轮任务不能依赖后续或跳过的工作');
    }
    visitInputs(task.inputs, value => {
      if (isTaskOutput(value) && !task.dependsOn.includes(value.taskKey))
        throw new Error('前置成果引用必须对应 dependsOn 中的业务任务');
    });
    visiting.delete(key); visited.add(key);
  };
  plan.tasks.forEach(task => check(task.taskKey));
  return plan;
}

// Compare business intent only. This is neither approval nor a remote task-state check.
// The caller supplies one exact predecessor; do not recursively load plan history.
export function validatePlanRevision(plan, previous) {
  validateE2ePlan(plan); validateE2ePlan(previous);
  if (!plan.revisionOf || plan.planId !== previous.planId || plan.groupId !== previous.groupId || plan.version <= previous.version)
    throw new Error('修订须沿同一 planId/groupId 且版本高于原已确认计划');
  const old = new Map(previous.tasks.map(task => [task.taskKey, task]));
  const current = new Map(plan.tasks.map(task => [task.taskKey, task]));
  if (previous.tasks.some(task => !current.has(task.taskKey)))
    throw new Error('不得删除原任务历史；不再执行的工作保留 taskKey 并明确 skip 原因');
  const changed = plan.tasks.filter(task => !isDeepStrictEqual(task, old.get(task.taskKey)));
  if (!changed.length) throw new Error('没有实际任务修订，不生成空候选或重复确认');
  if (!plan.tasks.some(task => task.schedule === 'now') &&
      (!changed.some(task => old.has(task.taskKey) && old.get(task.taskKey).schedule !== 'skip' && task.schedule === 'skip') ||
       changed.some(task => !old.has(task.taskKey) || task.schedule !== 'skip')))
    throw new Error('无本轮工作时只接受原任务的实际取消，不以等待或新占位任务送审');
  return plan;
}

export function dispatchInputForTask(plan, taskKey, context) {
  validateE2ePlan(plan);
  const task = plan.tasks.find(task => task.taskKey === taskKey);
  if (!task || task.schedule !== 'now') throw new Error('只能承接本轮安排的确切业务任务');
  fields(context, ['scope', 'requestId', 'execution', 'taskContext', 'notify', 'expectedConsumerIds', 'dependencies'], 'execution context');
  if (context.scope?.groupId !== plan.groupId || context.scope?.taskKey !== taskKey)
    throw new Error('执行上下文与获批计划的小组或工作标识不一致');
  text(context.requestId, 'requestId');
  if (!Object.hasOwn(context, 'notify')) throw new Error('执行上下文必须显式提供 notify：有触发群写 {"chatId":"oc_..."}，确认没有才写 null');
  verifiedDependencies(task.dependsOn, context.dependencies ?? {});
  if (task.execution && context.execution && JSON.stringify(task.execution) !== JSON.stringify(context.execution))
    throw new Error('不能覆盖获批的执行模型选择');
  const business = Object.fromEntries(businessFields.filter(key => task[key] !== undefined).map(key => [key, structuredClone(task[key])]));
  business.inputs = resolveInputs(task.inputs, context.dependencies);
  const input = { scope: structuredClone(context.scope), requestId: context.requestId, task: business };
  for (const key of ['taskContext', 'expectedConsumerIds']) if (context[key] !== undefined) input[key] = structuredClone(context[key]);
  if (context.notify !== null) input.notify = structuredClone(context.notify);
  const execution = task.execution ?? context.execution;
  if (execution !== undefined) input.execution = structuredClone(execution);
  return input;
}

function main(args) {
  const options = {};
  for (let i = 0; i < args.length; i++) {
    const key = { '--plan': 'plan', '--plan-digest': 'digest', '--task-key': 'taskKey', '--context': 'context' }[args[i]];
    if (!key || key in options || !args[i + 1] || args[i + 1].startsWith('--')) throw new Error('Unknown, duplicate or missing argument');
    options[key] = args[++i];
  }
  if (!options.plan) throw new Error('Use --plan <E2E JSON>; task handoff additionally requires --plan-digest --task-key --context');
  const bytes = readFileSync(options.plan);
  const plan = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  validateE2ePlan(plan);
  if (plan.revisionOf) {
    const previousBytes = readFileSync(plan.revisionOf.planPath);
    if (createHash('sha256').update(previousBytes).digest('hex') !== plan.revisionOf.planDigest)
      throw new Error('原计划字节与 revisionOf.planDigest 不一致');
    validatePlanRevision(plan, JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(previousBytes)));
  }
  if (Object.keys(options).length === 1) return { valid: true, planId: plan.planId, version: plan.version };
  const digest = createHash('sha256').update(bytes).digest('hex');
  if (options.digest !== digest || !options.taskKey || !options.context) throw new Error('Exact frozen plan digest, task key and execution context are required');
  const context = JSON.parse(readFileSync(options.context, 'utf8'));
  return { source: { planId: plan.planId, version: plan.version, planDigest: digest, taskKey: options.taskKey },
    input: dispatchInputForTask(plan, options.taskKey, context) };
}
if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  try { process.stdout.write(JSON.stringify(main(process.argv.slice(2))) + '\n'); }
  catch (error) { process.stderr.write(JSON.stringify({ error: error.message }) + '\n'); process.exitCode = 1; }
}
