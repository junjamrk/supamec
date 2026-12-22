import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { join, resolve } from 'node:path'
import { ChiefAgent } from '../../core/chief/agent.ts'
import { VirtualClock } from '../../core/clock.ts'
import { durableToChatTurnMessages, estimateChatTurnTokens } from '../../core/harness/lcm.ts'
import { MemoryRouter } from '../../core/knowledge/memory-router.ts'
import { createModelRouter } from '../../core/model/router.ts'
import { usageCostUsd } from '../../core/model/router/pricing.ts'
import { estimateTokens } from '../../core/model/tokens.ts'
import { UsageLedger } from '../../core/model/usage.ts'
import { Store } from '../../core/storage/store.ts'

const pages = [
  ['inventory', '场馆清点', '逐个核对展柜、说明牌、借出记录与实物封签。编号照片与登记单须成对保存。临时借出的物件按交接单登记，未归还时保留原位置和预计归还日期。确认数量后再调整展柜清单。'],
  ['lighting', '展厅照明', '开馆前检查自然光、灯具位置和陈列面的反光。记录两次读数以及测量点位。读数差距过大就重新布置遮光板，再复核观众从入口经过展柜时是否能读清说明牌。'],
  ['visitor', '预约场次', '每个场次留出整理展厅的时间。团体参观与个人预约分开登记，在开场前确认实际到场人数。迟到的团体由接待人员协调下一场，不覆盖已有的个人预约。'],
  ['catalog', '目录校对', '核对作者署名、作品标题、年份和展柜号。外借作品必须逐条比对说明牌原稿与借展清单，保留更正原因。由另一人复核文字后才更新展厅目录，旧稿归入历史记录。'],
]
const prompts = ['哪些记录能确认进度', '有哪些细节需要复核', '怎样交接给下一班', '哪些情况应当暂缓确认', '怎样核对临时变更']
const digest = text => createHash('sha256').update(text).digest('hex')
const sum = values => values.reduce((a, b) => a + b, 0)
const price = (input, cached, rate) => usageCostUsd(
  { inputPerMillionUsd: 1, cachedInputPerMillionUsd: rate }, { input, cached, output: 0 })

function exchange(n) {
  const [, topic, excerpt] = pages[(n - 1) % pages.length]
  const focus = prompts[Math.floor((n - 1) / pages.length) % prompts.length]
  const id = String(n).padStart(4, '0')
  return {
    question: 'Tideway 潮汐展览第 ' + id + ' 号记录。请查工作资料，说明' + topic + '的要求，' + focus + '？',
    reply: '第 ' + id + ' 号记录涉及' + topic + '。手册的具体要求是，' + excerpt +
      '本次核对应同时保留当班记录和原始清单。先把已核实的项目与需要补充的项目分开，'
      + '每一项写清对应的记录编号、负责人、复核时间和下一次检查的内容。'
      + '如果当班登记和手册存在差异，先保留两份原始记录，等负责人确认差异原因后再归档。'
      + '这些是按手册整理的核对步骤，当前记录还不能单独证明现场已完成。',
  }
}

function counter(prefix) {
  const require = createRequire(resolve(prefix, 'package.json'))
  const encoder = require('js-tiktoken').getEncoding('o200k_base')
  const memo = new Map()
  const units = text => {
    if (!memo.has(text)) memo.set(text, encoder.encode(text).length)
    return memo.get(text)
  }
  let last = []
  let lastWire = []
  return (raw, body, n, summary, reply) => {
    const [system, ...history] = body.messages
    assert.equal(system.role, 'system')
    const pieces = [JSON.stringify(body.tools ?? []), ...body.messages.map(m => JSON.stringify(m))]
    const parts = pieces.map(units)
    const input = sum(parts)
    if (summary) return { input, cached: 0, output: units(reply) }
    let common = 0
    while (common < last.length && last[common] === pieces[common]) common++
    const cached = sum(parts.slice(0, common))
    last = pieces
    const water = estimateChatTurnTokens(system.content, history)
    const counts = { input, cached, water, output: units(reply) }
    if (n <= 20) {
      const tokens = encoder.encode(raw)
      let wireCached = 0
      while (wireCached < lastWire.length && lastWire[wireCached] === tokens[wireCached]) wireCached++
      lastWire = tokens
      let retained = 0
      for (let i = 0; i < n - 1; ++i) {
        const user = history[2 * i]
        const question = exchange(i + 1).question
        assert(user.content.endsWith(question))
        retained += units(JSON.stringify(user)) - units(JSON.stringify({ ...user, content: question }))
      }
      Object.assign(counts, { parts, wire: tokens.length, wireCached, retained,
        estimate: sum(pieces.map(estimateTokens)), toolTokens: parts[0], systemTokens: parts[1] })
    }
    return counts
  }
}

function send(res, body, content, usage) {
  const message = { role: 'assistant', content }
  const frame = (choices, extra = {}) => ({ id: 'loop', model: body.model, choices, ...extra })
  if (!body.stream) {
    res.writeHead(200, { 'content-type': 'application/json' })
    return res.end(JSON.stringify(frame([{ index: 0, message, finish_reason: 'stop' }], { usage })))
  }
  res.writeHead(200, { 'content-type': 'text/event-stream' })
  for (const part of [frame([{ index: 0, delta: message, finish_reason: null }]),
    frame([{ index: 0, delta: {}, finish_reason: 'stop' }]), frame([], { usage })]) {
    res.write('data: ' + JSON.stringify(part) + '\n\n')
  }
  res.end('data: [DONE]\n\n')
}

async function main(dir, prefix, unreported) {
  const { MEC_STATE_DIR: stateDir, TMPDIR, MEC_NETWORK_DISABLED } = process.env
  assert.equal(MEC_NETWORK_DISABLED, '1')
  assert.equal(stateDir, join(TMPDIR, '..', 'state'))
  mkdirSync(dir)
  const count = counter(prefix)
  const store = new Store(join(stateDir, 'trace.sqlite'))
  const clock = new VirtualClock('2026-12-10T01:02:03.000Z')
  const now = () => clock.now().getTime()
  const owner = 'owner'
  const sessionId = 'G19'
  const ledger = new UsageLedger({ db: store.rawDb, owner, now })
  const memoryRouter = new MemoryRouter({ store, nowMs: now, dualBrainOptions: { baseDir: join(stateDir, 'brains') } })
  let row
  let failure
  const lastThree = []
  const server = createServer(async (req, res) => {
    try {
      assert.equal(req.url, '/v1/chat/completions')
      const chunks = []
      for await (const chunk of req) chunks.push(chunk)
      const raw = Buffer.concat(chunks).toString()
      const body = JSON.parse(raw)
      const summary = body.messages[0].content.startsWith('Summarize this Level-')
      const reply = summary ? '已依次核对 Tideway 的场馆清点、展厅照明、预约场次和目录校对。' : row.reply
      const counts = count(raw, body, row.n, summary, reply)
      const output = counts.output
      if (summary) {
        assert(!raw.includes('潮汐样本'))
        assert(raw.includes('第 0001 号记录'))
        row.summary++
        row.summaryInput = counts.input
        writeFileSync(join(dir, '摘要请求.json'), raw)
      } else {
        row.calls++
        const tail = body.messages.at(-1).content
        assert(tail.endsWith(row.question))
        assert(raw.includes('潮汐样本'))
        if (row.n <= 20) appendFileSync(join(dir, '前20轮.jsonl'), raw + '\n')
        lastThree.push(raw)
        if (lastThree.length > 3) lastThree.shift()
        Object.assign(row, counts, { output, hash: digest(raw), price: price(counts.input, counts.cached, 0.1),
          full: price(counts.input, counts.cached, 1) })
      }
      send(res, body, reply, { prompt_tokens: counts.input, completion_tokens: output,
        total_tokens: counts.input + output,
        ...(!unreported ? { prompt_tokens_details: { cached_tokens: counts.cached } } : {}) })
    } catch (err) {
      failure = err
      res.writeHead(400).end()
    }
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  try {
    await memoryRouter.init(owner)
    for (const [slug, topic, text] of pages) {
      await memoryRouter.dualBrain.writePage({ owner, brain: 'work', slug: 'tideway/' + slug,
        title: 'Tideway 潮汐展览 ' + topic, compiledTruth: '潮汐样本 ' + topic + '。' + text,
        trustTag: 'owner_verified', sensitivity: 'normal', nowMs: now() })
    }
    const assemble = memoryRouter.assemblePromptContext.bind(memoryRouter)
    memoryRouter.assemblePromptContext = async input => {
      const result = await assemble(input)
      assert.equal(input.query, row.question)
      assert(result.promptText.includes('潮汐样本'))
      row.hits = result.retrieval.sections.map(s => s.slug)
      row.retrieved = digest(result.promptText.replace(/memory_ctx_[0-9a-f]{12}/gu, 'memory_ctx'))
      return result
    }
    const provider = { id: 'wire', baseUrl: 'http://127.0.0.1:' + server.address().port + '/v1',
      kind: 'openai-compatible', wireApi: 'chat', defaultModel: 'fixture' }
    const model = createModelRouter({ role: 'chief', getUsage: () => ledger, stateDir, now, providerId: 'wire',
      customProviders: [provider], model: 'fixture',
      transport(url, options) {
        assert.equal(String(url), provider.baseUrl + '/chat/completions')
        return fetch(url, { ...options, redirect: 'error' })
      },
    })
    const chief = new ChiefAgent(model, undefined, now)
    const receipts = store.rawDb.prepare('SELECT purpose, session, input, cached, output, measurement, outcome FROM model_usage WHERE seq > ? ORDER BY seq')
    let first
    let seen = 0
    for (let n = 1; ; ++n) {
      await clock.advanceBy(2000)
      row = { n, ...exchange(n), time: clock.now().toISOString(), calls: 0, summary: 0 }
      const result = await chief.ask({ question: row.question, sessionId, sensitivity: 'normal',
        ...(n > 20 ? { limits: { maxTotalTokens: 200000 } } : {}) },
        { store, clock, owner, origin: 'owner_local', maxSensitivity: 'normal', memoryRouter })
      if (failure) throw failure
      assert.equal(result.stoppedReason, 'completed', JSON.stringify(result).slice(0, 650))
      assert.equal(result.answer, row.reply)
      assert.equal(result.sessionId, sessionId)
      assert.equal(row.calls, 1)
      assert(row.hits.length > 0)
      const usage = receipts.all(seen)
      seen += usage.length
      assert.equal(usage.length, 1 + row.summary)
      assert(usage.every(u => u.measurement === 'measured' && u.outcome === 'ok'))
      const primary = usage.find(u => u.session === sessionId)
      assert.equal(primary?.purpose, 'chief')
      if (row.summary) {
        const secondary = usage.filter(u => u.session === null)
        assert.equal(secondary.length, 1)
        assert.equal(secondary[0].input, row.summaryInput)
        console.log('压缩轮两笔收据', usage)
        writeFileSync(join(dir, '压缩轮收据.json'), JSON.stringify(usage, null, 2))
      }
      row.usage = [primary.input, primary.cached, primary.output]
      assert.deepEqual(row.usage, [row.input, unreported ? 0 : row.cached, row.output])
      assert.equal(result.meter.inputTokens, row.input)
      row.outcome = result.stoppedReason
      const nodes = store.harness.listSummaryNodes(sessionId)
      if (nodes.length && !first) {
        assert.equal(nodes.length, 1)
        assert.equal(row.summary, 1)
        assert(nodes[0].summaryText.includes('Tideway'))
        first = n
        row.node = nodes[0].nodeId
        writeFileSync(join(dir, '摘要节点.json'), JSON.stringify(nodes[0], null, 2))
      }
      if (row.water >= 89600) {
        const visible = store.harness.loadTranscript(sessionId).slice(0, -1)
        const system = JSON.parse(lastThree.at(-1)).messages[0].content
        row.withoutContext = estimateChatTurnTokens(system, durableToChatTurnMessages(visible))
        console.log('第', n, '轮，组装后', row.water, '普通历史加系统指令', row.withoutContext, '摘要节点', nodes.length)
        assert(!JSON.stringify(visible).includes('潮汐样本'))
      }
      appendFileSync(join(dir, '轮次.jsonl'), JSON.stringify(row) + '\n')
      if (row.water >= 89600 && !first) {
        writeFileSync(join(dir, '缺摘要.json'), lastThree.at(-1))
        console.log('未压缩', row.n, '实际输入', row.input, '已组装水位', row.water, '收据', row.usage, '节点数', nodes.length)
      }
      assert(row.water < 89600 || first, '已达到 70% 水位却没有压缩记录')
      if (n <= 20 || n % 25 === 0 || first) console.log('轮', n, '输入', row.input, '前缀', row.cached,
        '水位', row.water, '实检', row.hits.length, '本轮摘要', row.summary)
      if (first && n === first + 1) {
        assert(lastThree.at(-1).includes(nodes[0].nodeId))
        writeFileSync(join(dir, '水位前后.jsonl'), lastThree.join('\n') + '\n')
        break
      }
    }
    assert.equal(store.rawDb.prepare('SELECT count(*) n FROM outbound_intents').get().n, 0)
    console.log('首次摘要轮次', first, '回环请求', seen, '零外发')
  } finally {
    server.close()
    await memoryRouter.dualBrain.close()
    store.close()
  }
}

await main(process.argv[2], process.argv[3], process.argv.includes('--unreported'))
