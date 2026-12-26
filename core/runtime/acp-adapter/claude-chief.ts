/**
 * How a read-only chief runs on Claude Code. Plan mode, the read-only mode other sessions use, tells the model to
 * call no tool that changes anything and to write a plan instead, so the chief could not draft, dispatch or build.
 * Here the tools that change files or start work outside the turn are gone, with the ones that only serve them, and
 * every shell command asks, even when the owner's own Claude settings allow it. Core answers from the session's
 * permission. Each tool left here is read again at every step: the second line below alone was 3,500 tokens.
 */
const REMOVED = [
  'Edit', 'Write', 'NotebookEdit', 'Monitor', 'EnterWorktree', 'EnterPlanMode', 'CronCreate', 'ScheduleWakeup',
  'Workflow', 'ReportFindings', 'ListAgents', 'CronDelete', 'CronList', 'ExitPlanMode', 'ExitWorktree',
] as const

export function claudeChiefSession(agentName: string | undefined) {
  if (agentName !== '@agentclientprotocol/claude-agent-acp') return undefined
  return {
    mode: 'default',
    meta: { claudeCode: { options: {
      disallowedTools: [...REMOVED],
      settings: { permissions: { defaultMode: 'default', ask: ['Bash'] } },
    } } },
  }
}
