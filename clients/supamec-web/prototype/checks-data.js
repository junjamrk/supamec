// 命令结果来自 scripts/gap-fixes/G15-host.mjs 的两次宿主执行。其余进度和回执为原型样例。
export function exampleRun(runId, en = false) {
  const prior = runId === 'prior_order'
  const zoom = runId === 'run_tree_canvas'
  if (!prior && !zoom && runId !== 'run_tree_release') return { tasks: [], events: [], messages: [] }
  const L = (zh, english) => en ? english : zh
  const key = runId.replace(/^run_/, '')
  const sessionId = 'lead_' + key
  const verifierSessionId = 'review_' + key
  const observedAt = prior ? 1797909251711 : zoom ? 1797912851782 : 1797912851711
  const verifiedAt = observedAt + 1000
  const command = zoom ? 'node --test test/zoom.test.mjs' : 'node --test test/order.test.mjs'
  const evidence = {
    kind: 'test_run', subject: 'harness:' + runId + '/' + sessionId, observedAt, source: 'test:' + command,
    command, exitCode: zoom ? 1 : 0, rerunByHost: true,
  }
  const events = prior ? [] : [{
    seq: 1, runId, sessionId, kind: 'evidence.recorded', taintTags: [], artifactSha256: null, createdAt: observedAt,
    payload: {
      chain: { runId, sessionId }, tier: 'machine', evidence,
      evidenceId: zoom ? '364de7200aea2ae5e76929ab03f87800' : '2bed5c09faee5dcc9527146180042637',
    },
  }]
  const title = prior ? L('语法检查', 'Syntax check') : zoom
    ? L('缩放原点', 'Zoom origin') : L('同一时间的会话顺序', 'Session order for ties')
  const tasks = [{
    taskId: 'task_' + key, runId, title, description: '', requiredRole: null, dependsOn: [],
    status: zoom ? 'claimed' : 'done', claimedBySessionId: sessionId, version: 2, resultSummary: null,
    createdAt: observedAt - 8000, updatedAt: verifiedAt, requiresVerification: true,
    ...(!zoom && { verificationBadge: 'verifier_independent' }),
    verificationReceipt: {
      receiptId: prior ? 'ver_syntax' : zoom ? 'ver_zoom' : 'ver_order', verifierSessionId, verifierRole: 'verifier',
      passed: !zoom, groundingScore: zoom ? 0 : 1, verifiedAt,
      evidenceRefs: [...events.map(event => event.payload.evidence.source), 'verifier:' + verifierSessionId],
      ...(prior && { commandOutputs: [{ command: 'node --check order.mjs', exitCode: 0 }] }),
      reason: prior ? L('助手报告语法检查通过。', 'The assistant reported no syntax errors.') : zoom
        ? L('缩放后光标落在 16，预期为 24。', 'The pointer landed at 16. Expected 24.')
        : L('排序得到 ABC，B 和 C 创建时间相同，顺序保持不变。', 'Result ABC. B and C have the same timestamp and kept their order.'),
    },
  }]
  const progress = [
    prior ? L('已写好排序函数', 'Wrote the sort function') : zoom
      ? L('正在修正缩放前的偏移量', 'Adjusting the offset before zooming')
      : L('已按创建时间稳定排序', 'Added a stable sort by creation time'),
    prior ? L('已检查语法，尚未测试相同时间的会话', 'Checked syntax. Ties still need a test.') : zoom
      ? L('已复现偏移，交回修正', 'Reproduced the drift and sent it back')
      : L('已核对时间相同的两条会话', 'Checked two sessions with matching times'),
  ]
  const messages = progress.map((body, i) => ({
    msgId: key + '_' + i, runId, fromSessionId: i ? verifierSessionId : sessionId, toSessionId: null,
    topic: 'progress', body, trustTag: 'agent_dreamed', taintTags: [], deliveredAt: null, ackedAt: null,
    createdAt: zoom && !i ? verifiedAt + 1000 : i ? verifiedAt : observedAt - 1000,
  }))
  return { tasks, events, messages }
}

export function commandRows(task, events) {
  const { verificationReceipt: receipt, claimedBySessionId: id, runId } = task
  if (!receipt) return []
  const rows = new Map()
  function put(command, exitCode, byHost) {
    rows.set(JSON.stringify([command, exitCode]), { command, exitCode, byHost })
  }
  for (const { command, exitCode } of receipt.commandOutputs ?? []) put(command, exitCode, false)
  for (const event of events) {
    const { tier, chain, evidence } = event.payload ?? {}
    if (!id || event.runId !== runId || event.sessionId !== id || event.kind !== 'evidence.recorded' ||
        chain?.runId !== runId || chain.sessionId !== id || evidence?.subject !== 'harness:' + runId + '/' + id ||
        tier !== 'machine' || evidence.kind !== 'test_run' || evidence.rerunByHost !== true ||
        !receipt.evidenceRefs.includes(evidence.source) || !Number.isInteger(evidence.exitCode) ||
        !(task.createdAt <= evidence.observedAt && evidence.observedAt <= receipt.verifiedAt)) continue
    put(evidence.command, evidence.exitCode, true)
  }
  return [...rows.values()]
}
