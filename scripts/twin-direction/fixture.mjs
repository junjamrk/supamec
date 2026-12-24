// 在现有会话演示内替换临时 CLI。读取产品实际交给子进程的材料，回放结构化答案。
import assert from 'node:assert/strict'
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { until, withDemo } from '../session-model/demo-driver.mjs'
import { install } from '../connect-reading/check-wait.mjs'
import { inject } from '../connect-reading/inject.mjs'
import { startAt } from '../connect-reading/traffic.mjs'

export const owner = 'session-demo-owner'

/** 脚本直接摆好线索之后，照感知层的做法把归属写进事项账本。 */
export async function placed(db) {
  const { ClueFrames } = await import('../../core/perception/clues/clue-frames.ts')
  new ClueFrames(db).refresh(owner, db.prepare('SELECT matter_id FROM matters WHERE owner=?').all(owner).map(row => row.matter_id))
}
export async function cli(root) {
  const write = value => console.log(JSON.stringify(value))
  if (process.argv.includes('--version')) return console.log('codex 2.5.0')
  if (process.argv[2] === 'login') return console.error('Logged in')
  assert.equal(process.argv[2], 'exec')
  const chunks = []
  for await (const chunk of process.stdin) chunks.push(chunk)
  const prompt = JSON.parse(Buffer.concat(chunks).toString())
  const { items, evidence } = prompt
  const config = JSON.parse(readFileSync(join(root, 'answers.json')))
  appendFileSync(join(root, 'calls.jsonl'), JSON.stringify(prompt) + '\n')
  if((config.hold && evidence?.text) || (config.holdJudge && items)) {
    const { setTimeout: pause } = await import('node:timers/promises')
    await until(async()=> { await pause(10); return existsSync(join(root,'release')) },'释放')
  }
  const answer = items ? { items: items.map(item => {
    const line = JSON.parse(item.evidence)
    const speak = /[？?]$/.test(line.text)
    const labels = {
      needs_owner: speak || line.text.startsWith('请'), worth_knowing: false, commitment: false,
      urgency: 'normal', progress:'unrelated', relation:'none', same_matter: line.A && speak ? 'A' : 'none', answered: false, should_speak: speak,
      ...config.labels,
    }
    return { id: item.id, answers: Object.fromEntries(Object.keys(prompt.questions).map(k => [k, labels[k]])) }
  }) } : evidence.text ? {
    summary: evidence.text.slice(0, 35), quote: evidence.text, dueAt: null,
    ...(prompt.instructions.includes('propose') && config.replyRisk !== null && (config.replyRisk || prompt.schema?.properties?.replyRisk)
      ? { replyRisk: config.replyRisk ?? 'clear' } : {}),
    replyText: prompt.instructions.includes('propose') ? config.reply ?? evidence.twin?.aboutYou.facts[0]?.value ?? '没找到' : null,
  } : { findings: (evidence.messages??[]).flatMap(m => m.text===config.digestTask ? [
    { id:m.id,kind:'task',summary:m.text,quote:m.text,related:null },
    { id:m.id,kind:'brief',summary:m.text,quote:m.text,related:null },
  ] : []) }
  write({type:'item.completed',item:{type:'agent_message', text:JSON.stringify(answer)}})
  write({type:'turn.completed',usage:{input_tokens: Math.ceil(JSON.stringify(prompt).length / 3),output_tokens: 36}})
}

export async function demo(run, extra = []) {
  await withDemo(['--verify-sources','--reading-lab','--live-reading','--programs','--at=' + startAt, ...extra], async ctx => {
    const { stateDir, api, rows, command } = ctx
    const bin = join(stateDir, '../bin/codex')
    assert.match(readFileSync(bin, 'utf8'), /connect-reading demo executable/)
    writeFileSync(bin, '#!' + process.execPath + '\nimport(' + JSON.stringify(import.meta.url) + ').then(m=>m.cli(' + JSON.stringify(stateDir) + '))\n')
    const calls = join(stateDir, 'calls.jsonl')
    const configure = config => writeFileSync(join(stateDir,'answers.json'), JSON.stringify(config))
    configure({})
    const history = () => existsSync(calls) ? readFileSync(calls,'utf8').trim().split('\n').map(line => JSON.parse(line)) : []
    const db = new DatabaseSync(join(stateDir,'super-agent.sqlite'), {timeout:2000})
    try {
      await install(ctx)
      await api('models/connections/uses','PUT',{purpose:'reading',selected:{kind:'program',id:'codex',model:'fixture-a'},subscriptionAcknowledged:true})
      const incoming = (text,room='dm',advance=2000) => inject(command,[{room,text}],advance)
      const path = async (kind='person') => 'sessions/' + encodeURIComponent((await until(async () =>
        (await api('sessions')).sessions.find(s=>s.kind===kind && s.source?.id==='slack' && s.canDeliver),'会话')).id)
      const deliveries = async () => (await api(await path()+'/deliveries')).items
      const work = () => rows('SELECT event,direct,judged_at,judge_wait,resolved_at,deep_at,deep_wait,draft,rules FROM reading_items ORDER BY received,event')
      const receipts = async () => { await command('receipts'); return JSON.parse(readFileSync(join(stateDir,'receipts.json'))) }
      try { await run({...ctx, configure, history, incoming, path, deliveries, work, receipts, db}) }
      catch (error) { console.error(work().slice(-4), history().slice(-1).map(t=>t.evidence??t.items?.slice(-1))); throw error }
    } finally { db.close() }
  })
}

export async function decide({api,path},card,decision,acknowledgedRedLines=false,status=200) {
  return api(await path()+'/deliveries/'+card.id+'/decision','POST',{version:card.version,decision,acknowledgedRedLines},status)
}

// 首次联系用本人确认的回环消息，等来源把本人发言写回历史。
export async function known(ctx) {
  const {api,path,receipts} = ctx
  const url = await path()
  const {replyRevision} = await api(url)
  const first = await api(url+'/deliveries','POST',{text:'苏晴好',requestId:crypto.randomUUID(),replyRevision})
  assert(first.redLines.includes('first_contact'))
  await decide(ctx,first,'approve',false,409)
  assert.equal((await decide(ctx,first,'approve',true)).state,'confirmed')
  await until(async()=> (await api(url)).messages.at(-1)?.isSelf,'回环本人历史')
  assert.equal((await receipts()).length,1)
  return url
}
