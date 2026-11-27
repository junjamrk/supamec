import { readFileSync } from 'node:fs';

// Generated handoff text contains operation names and confirmed business IDs,
// not executable environment/bootstrap scripts or the dispatcher's identity.
export function renderTaskDescription(input) {
  const template = readFileSync(new URL('../assets/task-description.md', import.meta.url), 'utf8');
  const resources = input.resources ?? [];
  const context = input.taskContext;
  const businessInputs = input.task.inputs;
  const inputJson = businessInputs === undefined ? '' : JSON.stringify(businessInputs, null, 2);
  const fence = '`'.repeat(Math.max(3, ...[...inputJson.matchAll(/`+/g)].map(match => match[0].length + 1)));
  const values = {
    TASK_TITLE: input.task.title,
    TASK_GOAL: input.task.goal,
    GROUP_ID: input.scope.groupId,
    TASK_KEY: input.scope.taskKey,
    CURRENT_TASK_ID: input.scope.taskId,
    CHAT_ID: input.notify?.chatId,
    REPORT_TO_TEXT: context?.reportToMemberConsumerId,
    TASK_INPUTS: `${fence}json\n${inputJson}\n${fence}`,
    RESOURCE_LIST: resources.map(item => `- ${item.role}：Resource \`${item.resourceId}\`，版本 ${item.version}。`).join('\n'),
  };
  const enabled = { inputs: businessInputs !== undefined && Object.keys(businessInputs).length > 0, currentTask: !!input.scope.taskId, resources: resources.length > 0, chat: !!input.notify, collaboration: !!context, codeCheckpoint: !!context?.codeCheckpoint, backendTrdReady: input.task.preset === 'backend-development' };
  // Expand inner handoff sections before their containing collaboration section.
  let output = template;
  for (const section of ['codeCheckpoint', 'backendTrdReady', 'currentTask', 'inputs', 'resources', 'chat', 'collaboration']) {
    output = output.replace(new RegExp(`\\{\\{#${section}\\}\\}([\\s\\S]*?)\\{\\{/${section}\\}\\}`, 'g'),
      (_, body) => enabled[section] ? body : '');
  }
  if (/\{\{[#/]/.test(output)) throw new Error('任务描述模板存在未知条件段');
  output = output.replace(/\{\{([A-Z_]+)\}\}/g, (_, key) => {
    if (!Object.hasOwn(values, key) || values[key] === undefined) throw new Error(`模板参数 ${key} 缺失`);
    return values[key];
  });
  return output.trim();
}
