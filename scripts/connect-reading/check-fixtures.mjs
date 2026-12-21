// Exercise every wire format over a loopback socket or a fresh child process.
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { calibration, examples, rubric, toItem } from './corpus.mjs'
import { addressed, day } from './traffic.mjs'
import { startFixture } from './fixture-server.mjs'
import { installPrograms } from './fixture-program.mjs'

async function checkFixtures() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'connect-fixtures-')))
  const bin = join(root, 'bin')
  const cwd = join(root, 'workspace')
  const env = { HOME: join(root, 'home'), MEC_STATE_DIR: join(root, 'state'), DEMO_WORKSPACE: cwd, PATH: bin, TMPDIR: root }
  for (const dir of [env.HOME, env.MEC_STATE_DIR, cwd]) mkdirSync(dir)
  const programs = installPrograms(bin)
  const model = 'fixture-a'
  const keys = Object.keys(rubric.en)
  const alternatives = { same_matter: ['none', 'A', 'B'], urgency: ['low', 'normal', 'high'] }
  const names = ['decisions', 'systemone', 'chat/completions', 'codex', 'claude']

  function cli(name, args, input = '', status = 0) {
    assert(Object.hasOwn(programs.paths, name) && existsSync(programs.paths[name]))
    const p = spawnSync(name, args, { env, cwd, input, encoding: 'utf8', timeout: 10000, maxBuffer: 4 * 1024 * 1024 })
    assert.equal(p.status, status, name + ' command outcome')
    return p.stdout.trim()
  }

  async function acp(name) {
    const proc = spawn(name, name === 'opencode' ? ['acp'] : [], { env, cwd, stdio: ['pipe', 'pipe', 'pipe'], timeout: 8000 })
    const closed = once(proc, 'close')
    const out = createInterface({ input: proc.stdout })[Symbol.asyncIterator]()
    const send = (id, method, params) => proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, id, params }) + '\n')
    const next = async () => JSON.parse((await out.next()).value)
    try {
      send(1, 'initialize', { protocolVersion: 1, clientCapabilities: {} })
      assert.equal((await next()).result.protocolVersion, 1)
      send(2, 'session/new', { cwd, mcpServers: [] })
      const { sessionId } = (await next()).result
      send(3, 'session/prompt', { sessionId, prompt: [{ type: 'text', text: 'Check the sample' }] })
      assert.match((await next()).params.update.content.text, /Fixture completed: Check the sample/u)
      assert.equal((await next()).result.stopReason, 'end_turn')
    } finally {
      proc.stdin.end()
      assert.equal((await closed)[0], 0)
    }
  }

  const schema = JSON.stringify({ type: 'object', properties: { items: { type: 'array' } }, required: ['items'] })
  const schemaFile = join(root, 'output.json')
  writeFileSync(schemaFile, schema)
  function runProgram(name, prompt, report = true) {
    if (name === 'claude') {
      const output = JSON.parse(cli(name, ['-p', '--tools', '', '--output-format', 'json', '--no-session-persistence',
        '--json-schema', schema, '--model', model], prompt))
      assert.equal(output.is_error, false)
      assert.equal(Boolean(output.usage?.input_tokens), report)
      return output.structured_output
    }
    const lines = cli(name, ['exec', '--output-schema', schemaFile, '--json', '--ephemeral', '-m', model, '-'], prompt)
      .split('\n').map(line => JSON.parse(line))
    assert.equal(lines.at(-1).type, 'turn.completed')
    assert.equal(Boolean(lines.at(-1).usage?.input_tokens), report)
    return JSON.parse(lines.find(line => line.item?.type === 'agent_message').item.text)
  }

  function native(items, systemOne, score = false) {
    const pairs = items.flatMap((_, i) => keys.map(key => {
      const name = 'i' + i + '_' + key
      const instructions = rubric.en[key]
      const options = alternatives[key]
      if (score && key === 'urgency') return [name, systemOne
        ? { type: 'score', instructions, criteria: options }
        : { type: 'score', instructions, levels: options.map((description, i) => ({ label: String(i), description })) }]
      if (!options) return [name, { type: systemOne ? 'noul' : 'predicate', instructions }]
      return [name, systemOne
        ? { type: 'choice', instructions, criteria: Object.fromEntries(options.map(value => [value, value])) }
        : { type: 'choice', instructions, choices: options.map(value => ({ value, description: value })) }]
    }))
    return systemOne
      ? { model, state: { items }, questions: Object.fromEntries(pairs) }
      : { model, input: JSON.stringify({ items }), questions: pairs.map(([name, q]) => ({ name, ...q })) }
  }

  async function post(server, path, body, status = 200) {
    const res = await fetch(server.url + '/' + path, { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body), signal: AbortSignal.timeout(8000) })
    assert.equal(res.status, status, path)
    return res.json()
  }

  async function evaluate(server, path, rows) {
    // Reordering and renaming inputs must leave their answers unchanged.
    const items = rows.map((row, i) => ({ ...toItem(row), id: String(i) })).reverse()
    const prompt = JSON.stringify({ items, questions: rubric.en })
    let result
    if (path === 'codex' || path === 'claude') result = runProgram(path, prompt)
    else if (path === 'chat/completions') {
      const body = await post(server, path, { model, messages: [{ role: 'user', content: prompt }] })
      assert(body.usage.prompt_tokens > 0 && body.usage.completion_tokens > 0)
      result = JSON.parse(body.choices[0].message.content)
    } else {
      const systemOne = path === 'systemone'
      const { answers, usage } = await post(server, path, native(items, systemOne))
      assert(usage.input_tokens > 0 && usage.output_tokens > 0)
      assert.equal(Object.keys(answers).length, items.length * keys.length)
      return items.map(({ id }, i) => ({ row: rows[Number(id)], answers: Object.fromEntries(keys.map((key, n) => {
        const name = 'i' + i + '_' + key
        const a = answers[systemOne ? name : i * keys.length + n]
        if (!systemOne) assert.equal(a.name, name)
        if (!alternatives[key]) {
          assert.equal(a.type, systemOne ? 'noul' : 'predicate')
          return [key, (systemOne ? a.noul : a.probability) >= 0.5]
        }
        assert.equal(a.type, 'choice')
        const values = systemOne ? a.probabilities : Object.fromEntries(a.probabilities.map(p => [p.value, p.probability]))
        assert.deepEqual(Object.keys(values), alternatives[key])
        assert.equal(values[a.choice], 1)
        return [key, a.choice]
      })) }))
    }
    assert.deepEqual(result.items.map(item => item.id), items.map(item => item.id))
    return result.items.map(({ id, answers }) => ({ row: rows[Number(id)], answers }))
  }

  async function verify(server, path, accuracy) {
    const rows = accuracy === 1 ? examples : calibration
    const size = path === 'decisions' || path === 'systemone' ? 50 : rows.length
    const results = []
    for (let i = 0; i < rows.length; i += size) results.push(...await evaluate(server, path, rows.slice(i, i + size)))
    assert.equal(results.length, rows.length)
    if (accuracy === 1) {
      for (const { row, answers } of results) assert.deepEqual(answers, row.expected)
      console.log('PASS', path, rows.length, 'bilingual examples, all seven questions')
      return
    }
    for (const language of ['zh', 'en']) {
      const counts = []
      for (const expected of [true, false]) {
        const group = results.filter(({ row }) => row.language === language && row.expected.needs_owner === expected)
        assert.equal(group.length, 200)
        const correct = group.filter(({ answers }) => answers.needs_owner === expected).length
        assert.equal(correct, Math.round(200 * accuracy))
        counts.push(correct)
      }
      console.log('PASS', path, language, 'simulated', accuracy, 'TP', counts[0], 'TN', counts[1], 'of 200 each')
    }
  }

  for (const name of Object.keys(programs.paths)) assert.match(cli(name, ['--version']), /2\.5\.0/u)
  for (const signedIn of [false, true]) {
    programs.setSignedIn(signedIn)
    const exit = signedIn ? 0 : 1
    assert.deepEqual(JSON.parse(cli('claude', ['auth', 'status'], '', exit)), { loggedIn: signedIn })
    cli('codex', ['login', 'status'], '', exit)
  }
  programs.setAdapter(false)
  assert(!existsSync(programs.claudeAdapter) && !existsSync(programs.codexAdapter))
  assert(existsSync(programs.claude) && existsSync(programs.codex))
  programs.setAdapter(true)
  for (const name of ['opencode', 'codex-acp', 'claude-agent-acp']) await acp(name)
  console.log('PASS private PATH, versions, both login states, adapter removal, ACP v1 peers completed prompts')

  const server = await startFixture()
  try {
    const models = await (await fetch(server.url + '/models')).json()
    assert.equal(models.data[0].id, model)
    assert.equal(server.calls.length, 0)
    for (const accuracy of [1, 0.995, 0.95, 0.97]) {
      server.setAccuracy(accuracy)
      programs.setAccuracy(accuracy)
      for (const path of names) await verify(server, path, accuracy)
    }
    server.setAccuracy(1)
    programs.setAccuracy(1)
    const messages = day.flatMap(wave => wave.rows).map(({ text }, i) => ({
      id: String(i), evidence: JSON.stringify({ text }),
    }))
    const aliases = ['@Demo', '@UDEMO'].map(label => ({ evidence: addressed.replace('<@UDEMO>', label) }))
    for (const path of names) {
      const results = []
      for (let i = 0; i < messages.length; i += 50) results.push(...await evaluate(server, path, messages.slice(i, i + 50)))
      assert.equal(results.filter(x => x.answers.needs_owner).length, 3)
      assert.equal(results.filter(x => x.answers.worth_knowing).length, 3)
      assert.equal(results.filter(x => x.answers.should_speak).length, 2)
      const variants = await evaluate(server, path, aliases)
      assert(variants.every(x => x.answers.needs_owner && x.answers.should_speak))
      console.log('PASS', path, messages.length, 'day rows, JSON evidence and both normalized mentions')
    }
    for (const systemOne of [false, true]) {
      const query = native([toItem(examples[0])], systemOne, true)
      if (systemOne) query.state = JSON.stringify(query.state)
      const result = await post(server, systemOne ? 'systemone' : 'decisions', query)
      const score = systemOne ? result.answers.i0_urgency : result.answers.find(a => a.name === 'i0_urgency')
      assert.equal(score.score, alternatives.urgency.indexOf(examples[0].expected.urgency))
      assert.equal(Object.keys(score.probabilities).length, 3)
    }
    await post(server, 'decisions', native([examples[0]], false), 422)
    await post(server, 'systemone', native([{ id: '0', evidence: 'unknown' }], true), 422)
    assert(server.calls.every(call => call.input > 0 && call.output > 0 && call.reported))
    console.log('PASS native score, unknown evidence rejected, labels rejected, model list free, metered calls', server.calls.length)
  } finally {
    await server.close()
  }

  for (const report of [true, false]) {
    const copy = await startFixture({ report, respond: (body, req) => ({ text: body.model, path: req.url }) })
    try {
      for (const path of ['chat/completions', 'responses', 'messages']) {
        const response = await post(copy, path, { model, messages: [{ role: 'user', content: JSON.stringify('hello') }] })
        const call = copy.calls.at(-1)
        assert.equal(call.reported, report)
        assert.equal(Boolean(response.usage), report)
        if (report) {
          assert.equal(response.usage.prompt_tokens ?? response.usage.input_tokens, call.input)
          assert.equal(response.usage.completion_tokens ?? response.usage.output_tokens, call.output)
        }
        const text = response.choices?.[0].message.content ?? response.output_text ?? response.content[0].text
        assert.deepEqual(JSON.parse(text), { text: model, path: '/v1/' + path })
      }
      const response = await fetch(copy.url + '/chat/completions', {
        method: 'POST', body: JSON.stringify({ model, stream: true, messages: [{ role: 'user', content: 'sample' }] }),
      })
      assert.equal(response.status, 200)
      const chunks = (await response.text()).trim().split('\n\n')
      assert.equal(chunks.at(-1), 'data: [DONE]')
      const claims = chunks.slice(0, -1).map(line => JSON.parse(line.slice(6))).filter(frame => frame.usage)
      assert.equal(claims.length, Number(report))
      if (report) assert.equal(claims[0].usage.prompt_tokens, copy.calls.at(-1).input)
    } finally {
      await copy.close()
    }
  }
  installPrograms(bin, { report: false })
  for (const name of ['codex', 'claude']) runProgram(name,
    JSON.stringify({ items: [toItem(examples[0])], questions: rubric.en }), false)
  console.log('PASS callback and usage present/absent on three HTTP protocols, SSE and both one-shot formats')
}

if (import.meta.main) await checkFixtures()
