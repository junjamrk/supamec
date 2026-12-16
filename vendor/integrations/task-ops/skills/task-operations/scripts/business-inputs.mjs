// Open business inputs are data. Only explicit source references have special semantics.
import { fields, text } from './task-cli.mjs';

export const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
export const isResource = value => isObject(value) && (value.kind === 'resource' || Object.hasOwn(value, 'resourceId') && Object.keys(value).every(key => ['resourceId', 'version', 'role'].includes(key)));
export const isTaskOutput = value => isObject(value) && value.kind === 'task-output';

export function visitInputs(value, visit, path = 'inputs', ancestors = new Set()) {
  if (value === null || ['string', 'boolean'].includes(typeof value)) return;
  if (typeof value === 'number' && Number.isFinite(value)) return;
  if (typeof value !== 'object' || ancestors.has(value)) throw new Error(`${path} 必须是可序列化的 JSON 数据`);
  ancestors.add(value);
  try {
    if (path !== 'inputs') visit(value, path);
    for (const [key, child] of Object.entries(value)) visitInputs(child, visit, `${path}.${key}`, ancestors);
  } finally { ancestors.delete(value); }
}

export function validateInputs(inputs, { resolved = false } = {}) {
  if (!isObject(inputs)) throw new Error('inputs 必须是业务键值对象');
  visitInputs(inputs, (value, path) => {
    if (isResource(value)) {
      text(value.resourceId, `${path}.resourceId`);
      if (!Number.isSafeInteger(value.version) || value.version < 1) throw new Error(`${path}.version 必须是固定的正整数版本`);
    }
    if (isTaskOutput(value)) {
      text(value.taskKey, `${path}.taskKey`); text(value.output, `${path}.output`);
      if (resolved) throw new Error(`${path} 仍引用未解析的前置任务成果，未派发`);
    }
  });
}

export function inputResources(inputs = {}) {
  validateInputs(inputs);
  const refs = new Map();
  visitInputs(inputs, (value, path) => {
    if (isResource(value)) refs.set(`${value.resourceId}:${value.version}`, {
      role: path, resourceId: value.resourceId, version: value.version,
    });
  });
  return [...refs.values()];
}

export function resolveInputs(inputs, dependencies = {}) {
  validateInputs(inputs);
  const resolve = value => {
    if (isTaskOutput(value)) {
      const result = dependencies[value.taskKey];
      if (!isObject(result?.outputs) || !Object.hasOwn(result.outputs, value.output))
        throw new Error(`前置任务 ${value.taskKey} 没有已核验的 ${value.output} 成果`);
      return structuredClone(result.outputs[value.output]);
    }
    if (Array.isArray(value)) return value.map(resolve);
    if (isObject(value)) return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, resolve(child)]));
    return value;
  };
  const result = Object.fromEntries(Object.entries(inputs).map(([key, value]) => [key, resolve(value)]));
  validateInputs(result, { resolved: true });
  return result;
}

export function verifiedDependencies(keys, dependencies) {
  if (!isObject(dependencies)) throw new Error('dependencies 必须为本次已核验的业务成果映射');
  for (const key of keys) {
    const result = dependencies[key];
    fields(result, ['evidence', 'outputs'], `dependencies.${key}`);
    text(result.evidence, `dependencies.${key}.evidence`);
    if (!isObject(result.outputs)) throw new Error(`dependencies.${key}.outputs 缺失`);
  }
  // Evidence comes from the caller's real queries; this check cannot attest business completion.
}
