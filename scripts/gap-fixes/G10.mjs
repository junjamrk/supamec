import assert from 'node:assert/strict'
import childProcess from 'node:child_process'
import { mkdirSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { test } from 'node:test'

const demo = join(import.meta.dirname, '../session-model/demo.mjs')
const fixture = join(import.meta.dirname, '../session-model/agent.mjs')
const assigned = 'demo-researcher'
const current = 'demo-engineer'
const chosen = 'demo-analyst'
const prompt = '核对交付日期'
const answer = '核对结果为星期五，版本 42'
const awake = '前台收到后台结果，确认星期五交付'

async function peer() {
  assert.equal(process.cwd(), process.env.DEMO_WORKSPACE)
  const native = crypto.randomUUID()
  const send = body => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...body }) + '\n')
  const respond = (id, result = {}) => send({ id, result })
  let pending
  for await (const line of createInterface({ input: process.stdin })) {
    const { method, id, params } = JSON.parse(line)
    if (method === 'initialize') respond(id, { protocolVersion: 1, agentCapabilities: {} })
    else if (method === 'session/new') {
      assert.equal(params.cwd, process.cwd())
      respond(id, { sessionId: native })
    } else if (method === 'session/cancel') {
      if (pending != null) respond(pending, { stopReason: 'cancelled' })
      pending = undefined
    } else if (method === 'session/prompt') {
      const input = params.prompt.map(part => part.text).join('\n')
      if (input.includes('守候子任务')) { pending = id; continue }
      const text = input.includes('child_completed') && input.includes(answer)
        ? awake : input.includes(prompt) ? answer : '前台这一轮结束了'
      send({ method: 'session/update', params: { sessionId: native, update: {
        sessionUpdate: 'agent_message_chunk', content: { type: 'text', text },
      } } })
      respond(id, { stopReason: 'end_turn' })
    } else if (id != null) respond(id)
  }
}

async function webResult(url, tree, job, out) {
  const { openTab } = await import('../session-model/edge.mjs')
  mkdirSync(out, { recursive: true })
  const { page, browser, errors } = await openTab({ url, lang: 'zh' })
  try {
    page.setDefaultTimeout(10000)
    await page.locator('#mec-boot-splash').waitFor({ state: 'detached' })
    await page.locator('#sidebar-scroll [data-sx-session="' + tree.id + '"]').first().click()
    const back = page.locator('#btn-back-rt')
    await back.waitFor()
    assert((await back.getAttribute('title')).includes(tree.title))
    await back.click()
    await page.locator('[data-tree-dispatch]').waitFor()
    const row = page.locator('[data-sx-session="' + job.sessionId + '"]').first()
    await row.waitFor()
    console.log('页面上的工作树结果入口', await row.innerText())
    await page.locator('#stage-body [role="status"]').waitFor({ state: 'hidden' })
    await page.screenshot({ path: join(out, '工作树.png'), animations: 'disabled' })
    await row.click()
    await page.getByText(answer, { exact: false }).first().waitFor({ state: 'visible' })
    await page.locator('#stage-body [role="status"]').waitFor({ state: 'hidden' })
    await page.screenshot({ path: join(out, '后台回复.png'), animations: 'disabled' })
    assert.deepEqual(errors, [])
    console.log('从工作树打开已完成的后台会话，原答复可见')
  } catch (error) {
    console.log('页面错误', errors, (await page.locator('body').innerText()).slice(-750))
    await page.screenshot({ path: join(out, '异常.png') })
    throw error
  } finally { await browser.close() }
}

async function verify(env, mode, out) {
  const { api, workspace, rows, command } = env
  const { until } = await import('../session-model/demo-driver.mjs')
  const { run } = await api('harness/runs', 'POST', { title: '交付检查' })
  const root = await api('harness/runs/' + run.runId + '/agents', 'POST', { specId: current, cwd: workspace, autoStart: false })
  const tree = (await api('sessions')).sessions.find(row => row.kind === 'worktree' && row.runIds.includes(run.runId))
  assert.equal(tree.foregroundSpecId, current)
  const path = 'sessions/' + encodeURIComponent(tree.id)
  const dispatch = (args, status) => api(path + '/dispatch', 'POST', args, status)
  const get = id => rows('SELECT run_id,agent_spec_id,parent_session_id,depth,kind,state,has_live_exec,summary,cwd,turns FROM sessions WHERE session_id=?', id)[0]
  const busy = mode === 'active' || mode === 'legacy'
  const switched = busy || mode === 'missing' || mode === 'intent'
  const foreground = mode === 'vacant' ? undefined : switched ? chosen : current
  if (mode === 'vacant') {
    await api('harness/specs/' + current, 'PATCH', { enabled: false })
    assert.equal((await api(path)).session.foregroundSpecId, undefined)
  }
  if (mode === 'unbound') {
    await api('harness/specs/' + assigned, 'PATCH', { runtimeId: 'internal', model: '' })
    const count = () => rows('SELECT count(*) AS n FROM runs')[0].n
    const initial = count()
    await dispatch({ prompt, assistantId: assigned, background: true }, 400)
    assert.equal(count(), initial)
    console.log('无模型绑定，派出零，新增运行零')
    return
  }
  if (switched) await api(path, 'PATCH', { foregroundSpecId: chosen })
  if (mode === 'stopped') await api('harness/runs/' + run.runId + '/stop', 'POST', { reason: '前台结束' })
  if (mode === 'intent') {
    const count = () => rows('SELECT count(*) AS n FROM sessions')[0].n
    const initial = count()
    await dispatch({ prompt, assistantId: assigned }, 409)
    await dispatch({ prompt, background: true }, 400)
    await dispatch({ prompt, background: true, assistantId: '未登记' }, 400)
    await dispatch({ prompt, background: true, assistantId: chosen }, 409)
    assert.equal(count(), initial)
    console.log('旧表单与前台冲突 409，漏选或无效 400，已切为前台的目标 409')
    return
  }
  let parent = root.session.sessionId
  if (busy || mode === 'finished') {
    const lead = await dispatch({ prompt: busy ? '守候子任务' : '先完成独立任务', requestId: '先发给前台' })
    parent = lead.sessionId
    await until(() => busy ? get(parent).has_live_exec : get(parent).summary === '前台这一轮结束了', '前台到达检查点')
  }
  const before = get(parent)
  console.log('工作树', tree.id, '所选前台', foreground, '原根会话', before)
  const request = { prompt, assistantId: assigned, requestId: '日期一次', ...(mode !== 'legacy' && { background: true }) }
  const beforeRuns = rows('SELECT count(*) AS n FROM runs')[0].n
  const [job, second] = await Promise.all([dispatch(request), dispatch(request)])
  assert.deepEqual(job, second)
  const done = await until(() => {
    const record = get(job.sessionId)
    return record?.state === 'waiting' && record.summary === answer && record
  }, '后台真实程序在工作树完成')
  console.log('结果', done)
  assert.equal(done.agent_spec_id, assigned)
  assert.equal(done.parent_session_id, busy ? parent : null)
  assert.equal(done.depth, Number(busy))
  assert.equal(done.turns, 1)
  assert.equal(done.cwd, workspace)
  assert.equal(rows('SELECT count(*) AS n FROM sessions WHERE agent_spec_id=?', assigned)[0].n, 1)
  const spawned = rows("SELECT json_extract(payload_json,'$.productSessionId') AS tree FROM harness_events WHERE kind='session.spawned' AND session_id=?", job.sessionId)
  assert.equal(spawned[0]?.tree, tree.id)
  assert.equal(rows('SELECT count(*) AS n FROM runs')[0].n, beforeRuns + Number(!busy))
  if (!busy) {
    assert.equal(done.kind, 'helper')
    assert.equal((await api('harness/runs/' + job.runId)).run.originRef, tree.id)
    assert.notEqual(job.runId, before.run_id)
  }
  const board = rows("SELECT body FROM board_messages WHERE topic='result' AND from_session_id=? AND run_id=?", job.sessionId, job.runId)
  assert.equal(board.length, 1)
  assert.equal(board[0].body, answer)
  const wakes = () => rows('SELECT target_session_id,kind,delivered_at FROM wakeup_queue WHERE source_session_id=?', job.sessionId)
  if (busy) {
    assert.equal(job.runId, before.run_id)
    await until(() => get(parent).summary === awake, '前台程序实际收到子会话结论')
    console.log('前台答复', get(parent).summary, '唤醒', wakes())
    assert.equal(wakes().length, 1)
    assert.equal(wakes()[0].kind, 'child_completed')
    assert.equal(wakes()[0].target_session_id, parent)
    assert(wakes()[0].delivered_at)
  } else {
    assert.equal(wakes().length, 0)
    assert.deepEqual(get(parent), before)
  }
  async function visible() {
    const detail = await api(path)
    assert.equal(detail.session.foregroundSpecId, foreground)
    assert(detail.session.runIds.includes(job.runId))
    const { sessions } = await api('harness/runs/' + job.runId)
    const item = sessions.find(s => s.sessionId === job.sessionId)
    assert.equal(item.summary, answer)
    const { transcript } = await api('harness/sessions/' + job.sessionId + '/transcript')
    assert.equal(transcript.filter(m => m.role === 'assistant' && m.content === answer).length, 1)
    console.log('工作树可读', detail.session.foregroundSpecId, item.sessionId, item.summary)
  }
  await visible()
  assert.deepEqual(await dispatch(request), job)
  assert.equal(rows('SELECT count(*) AS n FROM runs')[0].n, beforeRuns + Number(!busy))
  assert.equal(rows('SELECT count(*) AS n FROM sessions WHERE agent_spec_id=?', assigned)[0].n, 1)
  if (mode === 'missing' || mode === 'stopped') {
    await command('restart')
    await visible()
    const runs = () => rows('SELECT count(*) AS n FROM runs')[0].n
    const count = runs()
    assert.deepEqual(await dispatch(request), job)
    assert.equal(runs(), count)
    if (out && mode === 'missing') await webResult(env.web, tree, job, out)
  }
  assert.equal(rows('SELECT count(*) AS n FROM outbound_intents')[0].n, 0)
}

async function main() {
  const spawn = childProcess.spawn
  if (process.argv[1] === demo) {
    childProcess.spawn = (file, args, options) => {
      assert.equal(file, process.execPath)
      assert.deepEqual(args, [fixture])
      assert.equal(options.cwd, options.env.DEMO_WORKSPACE)
      return spawn(file, [import.meta.filename, '--peer'], options)
    }
  } else if (process.argv[2] === '--peer') {
    await peer()
  } else {
    assert.equal(process.env.MEC_NETWORK_DISABLED, '1')
    childProcess.spawn = (file, args, options) => {
      if (args[0] !== demo) return spawn(file, args, options)
      assert.equal(file, process.execPath)
      assert.deepEqual(args, [demo, '--verify-sources'])
      return spawn(file, ['--import', import.meta.url, ...args], options)
    }
    syncBuiltinESMExports()
    const { withDemo } = await import('../session-model/demo-driver.mjs')
    const [selection = 'all', out] = process.argv.slice(2)
    for (const mode of ['legacy', 'missing', 'idle', 'finished', 'active', 'stopped', 'intent', 'vacant', 'unbound']) {
      if (selection === 'all' || selection === mode) await test(mode, () => withDemo(['--verify-sources'], env => verify(env, mode, out)))
    }
  }
}
await main()
