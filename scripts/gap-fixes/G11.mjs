import assert from 'node:assert/strict'
import {test} from 'node:test'
import {Client} from '@modelcontextprotocol/sdk/client/index.js'
import {StreamableHTTPClientTransport} from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import {createApi} from '../../core/api/router.ts'
import {Capabilities} from '../../core/capabilities.ts'
import {signSessionToken} from '../../core/security/session-token.ts'
import {InMemoryTransport} from '@modelcontextprotocol/sdk/inMemory.js'
import {createChiefTools, registerChiefToolsInRegistry} from '../../core/chief/tools.ts'
import {HarnessEngine} from '../../core/harness/engine.ts'
import {createCoreMcpServer} from '../../core/mcp/server.ts'
import {UnifiedPolicyGate} from '../../core/policy/gate.ts'
import {UnifiedToolPlane} from '../../core/tools/registry.ts'
import {ChiefAgent} from '../../core/chief/agent.ts'
import {VirtualClock} from '../../core/clock.ts'
import {formatRef} from '../../core/domain.ts'
import {undisclosableSources} from '../../core/outbound/audience-grants.ts'
import {OutboundGate} from '../../core/outbound/gate.ts'
import {Store} from '../../core/storage/store.ts'

assert.equal(process.env.MEC_NETWORK_DISABLED, '1')
const owner = 'owner'
const ref = (kind, nativeId) => formatRef({platform:'local', tenant:'g11', kind, nativeId})
const me = ref('participant', 'me')
const a = ref('participant', 'first')
const b = ref('participant', 'second')
const room = name => ref('conversation', name)
const msg = name => ref('message', name)
const read = name => ['get_thread', {stream:room(name), anchor:msg(name)}]
const search = ['search_events', {query:'资料', stream:room('A')}]
const write = text => ['create_draft', {
  target:room('B'), targetKind:'group', sourceRef:msg('B'), audience:[me,b],
  replyTo:msg('B'), ownerHasPostedInTarget:true, text,
}]

function setup(t) {
  const store = new Store(':memory:')
  const clock = new VirtualClock('2026-12-17T08:00:00.000Z')
  const now = clock.now().toISOString()
  const sends = []
  const gate = new OutboundGate({
    store: store.outbound, breaker: store.breaker, clock,
    contextRevProvider: (who, key) => store.funnel.getContextRev(who,key),
    connector: {
      async write() { sends.push('不允许写出'); throw Error('禁止发送') },
      async reconcile() { throw Error('禁止同步') },
    },
  })
  t.after(() => { store.close(); assert.deepEqual(sends, []) })
  for (const [name, members] of [['A',[me,a]], ['B',[me,b]], ['C',[me,a,b]], ['D',[]]]) {
    const stream = room(name)
    store.directory(stream, {ref:stream, kind:'group', title:name+' 群', members}, now)
    const author = name === 'B' ? b : a
    for (const id of name === 'A' ? ['A','A2'] : [name]) {
      const text = name === 'B' ? '请本人回复日期' : name+' 群资料'+id+'，周五交付'
      assert(store.ingest('fixture', {
        id:msg(id), kind:'message.created', conversationKind:'group', stream, author, authorKind:'human', isSelf:false,
        occurredAt: now, content:{blocks:[{type:'text',spans:[{type:'text',text}]}]},
      }, stream, false, now, me))
    }
  }
  return {store, clock, gate, sends}
}

function check(env, key, sources, hidden) {
  const {store, gate, sends} = env
  const draft = gate.getIntent(owner, key)
  assert(draft)
  const conversations = draft.provenance.filter(p => p.kind === 'conversation')
  const refs = conversations.map(p => p.ref)
  const denied = undisclosableSources(store.rawDb, draft.target, draft.audience, draft.provenance)
  const observed = draft.redLines.filter(line => line.code === 'sensitive_disclosure').flatMap(line => line.refs)
  console.log('来源', refs, '不可披露', denied, '闸门红线', observed, '状态', draft.state, '外发', sends.length)
  assert.equal(draft.state, 'draft')
  assert.equal(draft.approvedAt, null)
  assert.equal(draft.submittedAt, null)
  assert.equal(draft.target, room('B'))
  assert.deepEqual(draft.audience.toSorted(), [me,b].sort())
  assert.deepEqual(denied.toSorted(), hidden.map(room).sort(), '不可披露来源必须来自本轮实际读取')
  assert.deepEqual(observed.toSorted(), hidden.map(room).sort(), '实际草稿上的红线引用')
  assert.deepEqual(refs.toSorted(), ['B',...sources].map(room).sort(), '去重且包含可披露的已读来源')
  assert.ok(conversations.every(item => item.sensitivity === 'normal'))
}

function loop(env, beforeBatch) {
  let turns
  let seq = 0
  const {store,clock,gate} = env
  const model = {
    model:'fixture', firstParty:true,
    async turn() {
      const batch = turns.shift() ?? []
      beforeBatch?.(batch)
      return {
        text:batch.length ? '' : '已准备给乙的草稿，等待批准。', model:'fixture', latencyMs:1,
        usage:{inputTokens:100,cachedInputTokens:0,outputTokens:24,totalTokens:124},
        toolCalls:batch.map(([name, args]) => ({ callId:'tool_'+(++seq), name, argumentsJson:JSON.stringify(args) })),
      }
    },
  }
  const chief = new ChiefAgent(model, undefined, () => clock.now().getTime())
  return async (plan, overrides={}) => {
    turns = [...plan]
    const result = await chief.ask(
      {question:'查记录并起草给乙的回复', ...overrides},
      {owner, store, clock, origin:'owner_local', outboundGate:gate, streamSensitivity:() => 'normal'},
    )
    console.log('本轮',result.toolCalls.map(r => [r.name,r.ok]),'引用',result.citations)
    assert.equal(result.stoppedReason,'completed')
    assert.deepEqual(result.toolCalls.map(c=>[c.name,c.ok]),plan.flat().map(([name])=>[name,true]))
    return result
  }
}

test('同一会话两轮分开，不能把上一轮的 A 记成新一轮读过', async t => {
  const env = setup(t)
  const ask = loop(env)
  const sessionId = 'two-turns'
  const first = await ask([[read('A')]], {sessionId})
  assert(first.citations.includes(msg('A')))
  await env.clock.advanceBy(2000)
  const next = await ask([[read('B')],[write('日期是周五。')]], {sessionId,question:'只看这次 B 的问题，另起一份回复'})
  check(env, next.draftKeys[0], [], [])
})

async function exercise(t, plan, sources, hidden, citations) {
  const env = setup(t)
  const result = await loop(env)(plan)
  for (const id of citations) assert(result.citations.includes(msg(id)), id)
  assert.equal(result.draftKeys.length, 1)
  check(env, result.draftKeys[0], sources, hidden)
}

test('本人和甲的 A 群，先读 A 再向本人和乙的 B 群起草', t =>
  exercise(t, [[read('A')],[write('周五交付。')]], ['A'], ['A'], ['A','A2']))
test('只读 B，没有额外来源或额外红线', t =>
  exercise(t, [[read('B')],[write('周五交付。')]], [], [], ['B']))
test('同一步检索再起草，重复的会话只算一次', t =>
  exercise(t, [[search,read('A'),write('周五交付。')]], ['A'], ['A'], ['A','A2']))
test('可见的 C 仍是来源，多群参与者分别判定', t =>
  exercise(t, [[read('A'),read('C')],[read('D'),read('B')],[write('周五交付。')]],
    ['A','C','D'], ['A','D'], ['A','B','C','D']))
test('没有读到的消息不算，草稿参数也不能冒充读取', t => {
  const [tool,args] = write('周五交付。')
  return exercise(t, [[['get_thread',{stream:room('A'),anchor:msg('B')}]],
    [[tool,{...args,sourceRef:msg('A')}]]], [], [], [])
})
test('同轮先后两份草稿各自只带起草前读到的来源', async t => {
  const env = setup(t)
  const result = await loop(env)([[read('B')],[write('日期正在核实。')],[read('A')],[write('日期是周五。')]])
  assert.equal(result.draftKeys.length, 2)
  check(env, result.draftKeys[0], [], [])
  check(env, result.draftKeys[1], ['A'], ['A'])
})

test('读完 A 再撤回消息，仍记得读过的会话，不重读正文', async t => {
  const env = setup(t)
  const {store,clock} = env
  const ask = loop(env,batch => {
    if (batch[0]?.[0] !== 'create_draft') return
    const now = clock.now().toISOString()
    store.ingest('fixture',{id:msg('withdraw'),kind:'message.recalled',target:msg('A'),
      author:a,authorKind:'human',isSelf:false,stream:room('A'),occurredAt:now},room('A'),false,now,me)
    assert.equal(store.archive.event(msg('A')),null)
  })
  const result = await ask([[['get_thread',{stream:room('A'),anchor:msg('A'),radius:0}]],[write('请再次确认日期。')]])
  assert.deepEqual(result.citations,[msg('A')])
  check(env,result.draftKeys[0],['A'],['A'])
})

test('同一会话通过别名读取只计一次', async t => {
  const env = setup(t)
  const {store,clock} = env
  store.directory(room('beta'),{ref:room('B'),kind:'group',title:'B 群',members:[me,b]},clock.now().toISOString())
  const result = await loop(env)([[['get_thread',{stream:room('beta'),anchor:msg('B')}]], [write('收到。')]])
  assert(result.citations.includes(msg('B')))
  check(env,result.draftKeys[0],[],[])
})

async function viaMcp(t, projected, reconnect = false) {
  const env = setup(t)
  const {store,clock,gate} = env
  const allowedTools = ['get_thread','search_events','create_draft']
  const policyGate = new UnifiedPolicyGate(store.rawDb)
  const harness = new HarnessEngine({store:store.harness,policyGate,runCanaryProbeOnSpawn:false})
  for (const targetPattern of allowedTools) policyGate.upsertToolRule({
    owner,scopeLevel:'tool',targetPattern,effect:'always_allow',priority:100,
  })
  const specId = 'bound'
  store.harness.upsertAgentSpec({
    specId,owner,role:'custom',name:'前台助手',model:'fixture',runtimeId:'acp:fixture',
    tools:allowedTools,sandboxTier:'seatbelt_rw',workspacePermission:'ask',
  })
  const {rootSession:{runId,sessionId}} = harness.startRun({
    owner,title:'隔离读取',rootSession:{agentSpecId:specId,cwd:process.env.HOME,role:'coordinator'},
  })
  const ctx = {
    owner,store,clock,harness,policyGate,outboundGate:gate,origin:'agent_inferred',
    streamSensitivity:() => 'normal', maxSensitivity:'normal',
  }
  const toolPlane = new UnifiedToolPlane()
  registerChiefToolsInRegistry(toolPlane, createChiefTools(), () => ctx)
  if (reconnect) {
    const authToken = crypto.randomUUID()
    const sessionTokenSecret = crypto.randomUUID()
    const issue = () => signSessionToken({sessionId,runId,owner,allowedTools,maxSensitivity:'normal',
      nowSeconds: Math.floor(clock.now().getTime()/1000)},sessionTokenSecret)
    const api = createApi(store, [], new Capabilities([],clock,store,()=>{}), clock, {owner,token:authToken,canView:()=>true},
      undefined,undefined,undefined, {owner,authToken,sessionTokenSecret,harness,policyGate,outboundGate:gate,toolRegistry:toolPlane})
    const url = new URL(await api.listen(0) + '/mcp')
    async function once(token,[name,args]) {
      const client = new Client({name:'loopback',version:'1'})
      const transport = new StreamableHTTPClientTransport(url,{requestInit:{headers:{authorization:'Bearer '+token}}})
      try {
        await client.connect(transport)
        const reply = await client.callTool({name,arguments:args})
        const body = reply.structuredContent ?? JSON.parse(reply.content[0].text)
        assert(!reply.isError,JSON.stringify(body))
        return body
      } finally { await client.close() }
    }
    try {
      const turn = issue()
      assert.equal((await once(turn, read('A'))).items.length,2)
      const fresh = await once(issue(),write('另一轮仅询问进度。'))
      check(env,fresh.idempotencyKey,[],[])
      const draft = await once(turn,write('已核对，周五。'))
      check(env,draft.idempotencyKey,['A'],['A'])
    } finally {
      await api.close()
      await harness.shutdownActiveExecutions()
    }
    return
  }
  const server = createCoreMcpServer({...ctx,binding:{runId,sessionId},allowedTools,...(projected ? {toolPlane}:{})})
  const client = new Client({name:'local',version:'1'})
  const [left,right] = InMemoryTransport.createLinkedPair()
  async function call([name,args]) {
    const reply = await client.callTool({name,arguments:args})
    const body = reply.structuredContent ?? JSON.parse(reply.content[0].text)
    assert(!reply.isError, JSON.stringify(body))
    return body
  }
  try {
    await server.connect(left)
    await client.connect(right)
    const result = await call(read('A'))
    assert.equal(result.items.length,2)
    const draft = await call(write('记录是周五。'))
    assert(draft.ok && draft.requiresApproval && !draft.sent, JSON.stringify(draft))
    check(env,draft.idempotencyKey,['A'],['A'])
  } finally {
    await client.close()
    await server.close()
    await harness.shutdownActiveExecutions()
  }
}
test('同一次 ACP 运行断开重连仍带来源，不串到新一轮', t => viaMcp(t,true,true))
test('绑定的程序从 MCP 静态工具读 A 后往 B 起草', t => viaMcp(t,false))
test('绑定的程序从 MCP 注册表读 A 后往 B 起草', t => viaMcp(t,true))

async function resume(t, prior, current) {
  const env = setup(t)
  const {store,clock,gate} = env
  const sessionId = 'restart'
  if (prior) {
    await loop(env)([[read(prior)]],{sessionId,question:'仅查上一次的记录'})
    await clock.advanceBy(1000)
  }
  const ctx = {owner,store,clock,origin:'owner_local',outboundGate:gate,streamSensitivity:()=> 'normal'}
  const input = {sessionId,question:'核对日期后给乙起草'}
  async function run(name, plan) {
    const model = {model:'fixture', firstParty:true, async turn() {
      const step = plan.shift()
      if (step === '断线') throw new Error('模拟工具返回后连接中断')
      return {model:'fixture',text:step ? '' : '已起草。', latencyMs:1,
        usage:{inputTokens:100,cachedInputTokens:0,outputTokens:24,totalTokens:124},
        toolCalls:step ? [{callId:name, name:step[0],argumentsJson:JSON.stringify(step[1])}] : []}
    }}
    return new ChiefAgent(model,undefined,() => clock.now().getTime()).ask(input,ctx)
  }
  const partial = await run('read_before_break',[read(current),'断线'])
  assert.notEqual(partial.stoppedReason,'completed')
  assert(partial.citations.includes(msg(current)))
  assert(store.harness.hasIncompleteTranscript(sessionId))
  await clock.advanceBy(1000)
  const result = await run('draft_after_resume',[write('确认日期。')])
  console.log('上次',prior,'中断前已读',current,'恢复后引用',result.citations,'草稿数',result.draftKeys.length)
  assert.equal(result.stoppedReason,'completed')
  assert.equal(result.draftKeys.length,1)
  const expected = current === 'A' ? ['A'] : []
  check(env,result.draftKeys[0],expected,expected)
}
test('中断前本轮读 A，恢复后起草必须标出 A', t => resume(t,null,'A'))
test('上一轮读 A，本轮只读 B 后中断，恢复后不带 A', t => resume(t,'A','B'))
