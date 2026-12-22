import assert from 'node:assert/strict'
import childProcess from 'node:child_process'
import { syncBuiltinESMExports } from 'node:module'
import { join } from 'node:path'
import { withDemo, until } from '../session-model/demo-driver.mjs'
import { browserCheck, overlay, fits, snapshot, ready } from './G6-browser.mjs'
import { withPrototype } from './G12-prototype.mjs'

const out=process.argv[2]
assert(out)
const form=page=>page.locator('[data-tree-dispatch]')
const input=page=>form(page).locator('input[name=prompt]')
const pick=page=>form(page).locator('select[name=assistantId]')
const submit=page=>form(page).locator('button[type=submit]')
const result=(page,id)=>page.locator('[data-tree-result="'+id+'"]')
const room=(page,id)=>page.locator('#sidebar-scroll [data-sx-session="'+id+'"]').first()
const note=page=>form(page).locator('[data-tree-target]')
async function visibleComposer(page) {
  const layout=await form(page).evaluate(el=>{
    const rect=node=>[node.x,node.y,node.width,node.height,node.bottom]
    const bounds=el.getBoundingClientRect()
    const button=el.querySelector('[type=submit]')
    const b=button.getBoundingClientRect()
    const points=[[.5,.5],[.25,.25],[.25,.75],[.75,.25],[.75,.75]]
    const hits=points.map(([x,y])=>button.contains(document.elementFromPoint(b.x+b.width*x,b.y+b.height*y)))
    const stage=document.querySelector('#stage-body').getBoundingClientRect()
    return {viewport:[innerWidth,innerHeight],stage:rect(stage),form:rect(bounds),button:rect(b),hits,
      clipped:bounds.bottom>Math.min(stage.bottom,innerHeight)+1||bounds.top<stage.top}
  })
  console.log('可见范围',JSON.stringify(layout))
  assert(layout.hits.every(Boolean)&&!layout.clipped,'整个表单和派工键必须在工作区里')
  await fits(form(page))
}
async function select(page,id){
  await form(page).waitFor()
  assert.equal(await pick(page).count(),1,'空闲或没有前台时也要列出已绑定的后台助手')
  const option=pick(page).locator('option[value="'+id+'"]')
  const options=await pick(page).locator('option').evaluateAll(list=>list.map(o=>[o.value,o.innerText,o.matches(':disabled')]))
  console.log('助手选项',options)
  assert.equal(await option.count(),1,id)
  assert.equal(await option.evaluate(o=>o.matches(':disabled')),false,'前台空闲仍可派后台')
  await pick(page).selectOption(id)
  assert.equal(await pick(page).inputValue(),id)
}

async function sample(url,lang,theme,width){
  const folder=join(out,lang)
  await browserCheck({url:url+'?session=settings',lang,theme,width,height:860},folder,async page=>{
    const posts=[]
    page.on('request',request=>{if(request.method()!=='GET') posts.push(request.url())})
    await room(page,'tree_release').click()
    await select(page,'local:opencode')
    assert.equal(await pick(page).locator('optgroup option[value="local:codex"]').count(),0)
    assert.equal(await pick(page).locator('option[value^="dev01:"]').count(),0)
    assert.match(await note(page).innerText(),/工作树|worktree/iu)
    await input(page).fill('   ')
    assert(await submit(page).isDisabled(),'仅有空格不派出')
    const question=lang==='zh'?'核对同一时间创建的会话顺序':'Check the order of sessions created at the same time.'
    await input(page).fill(question)
    await room(page,'tree_canvas').click()
    assert.equal(await input(page).inputValue(),'')
    await room(page,'tree_release').click()
    assert.equal(await input(page).inputValue(),question)
    assert.equal(await pick(page).inputValue(),'local:opencode')
    await visibleComposer(page)
    await snapshot(page,folder,'前台空闲')
    await input(page).press('Enter')
    const answers=page.locator('[data-tree-result]')
    await answers.filter({hasText:/稳定排序|stable sort/iu}).first().waitFor()
    assert.equal(await input(page).inputValue(),'')
    await snapshot(page,folder,'独立结果')
    await room(page,'tree_canvas').click()
    await select(page,'local:claude')
    assert.match(await note(page).innerText(),/唤醒|wake/iu)
    assert(!/稳定排序|stable sort/iu.test(await page.locator('#stage-body').innerText()))
    await input(page).fill(lang==='zh'?'检查缩放后的坐标换算':'Check coordinates after zooming.')
    await snapshot(page,folder,'前台运行中')
    await submit(page).click()
    await answers.filter({hasText:/坐标|coordinates/iu}).first().waitFor()
    await snapshot(page,folder,'子任务结果')
    await page.goto(url+'?session=tree_release')
    await ready(page)
    await form(page).waitFor()
    assert.deepEqual(posts,[])
    console.log('两棵树草稿与结果隔离。前台空闲与运行中均完成样例，真实写请求 0')
  })
}

async function runReal(env,mode){
  const {api,workspace,rows}=env
  const folder=join(out,mode)
  const {run}=await api('harness/runs','POST',{title:'交付检查'})
  await api('harness/runs/'+run.runId+'/agents','POST',{specId:'demo-engineer',cwd:workspace,autoStart:false})
  const tree=(await api('sessions')).sessions.find(r=>r.kind==='worktree'&&r.runIds.includes(run.runId))
  const path='sessions/'+encodeURIComponent(tree.id)
  const target='demo-researcher'
  const foreground='demo-analyst'
  const active=mode==='active'
  const vacant=mode==='vacant'
  const question='核对交付日期'
  const answer='核对结果为星期五，版本 42'
  const get=id=>rows('select session_id,run_id,agent_spec_id,parent_session_id,depth,cwd,kind,state,summary,has_live_exec from sessions where session_id=?',id)[0]
  if(vacant){
    await api('harness/specs/demo-engineer','PATCH',{enabled:false})
    assert.equal((await api(path)).session.foregroundSpecId,undefined)
  }else await api(path,'PATCH',{foregroundSpecId:foreground})
  if(mode==='guard')await api('harness/specs/demo-engineer','PATCH',{runtimeId:'internal',model:''})
  const lead=active?await api(path+'/dispatch','POST',{prompt:'守候子任务',requestId:'开启前台'}):null
  if(active)await until(()=>get(lead.sessionId)?.has_live_exec,'前台执行中')
  console.log('工作树',tree.id,mode,lead)
  await browserCheck({url:env.web+'/',lang:'zh',theme:'light',width:1400,height:898},folder,async page=>{
    await overlay(page,{'/worktree-ui.js':'tree-dispatch.js','/proto/tree-dispatch.css':'tree-dispatch.css'})
    const requests=[]
    const isDispatch=url=>decodeURIComponent(new URL(url).pathname)==='/core/api/sessions/'+tree.id+'/dispatch'
    page.on('request',r=>{if(isDispatch(r.url()))requests.push(r.postDataJSON())})
    async function enter(){
      await room(page,tree.id).click()
      const back=page.locator('#btn-back-rt')
      await back.waitFor()
      await back.click()
      await form(page).waitFor()
    }
    await enter()
    await select(page,target)
    assert.match(await note(page).innerText(),active?/唤醒/u:/工作树/u)
    await input(page).fill(question)
    await visibleComposer(page)
    await snapshot(page,folder,'派工前')
    if(mode==='guard'){
      const unbound=await pick(page).locator('option[value="demo-engineer"]:enabled').count()
      const change=page.locator('[data-tree-foreground]')
      await change.selectOption(target)
      await until(async()=> (await api(path)).session.foregroundSpecId===target,'切换前台')
      await until(async()=>await form(page).isVisible()&&await change.isEnabled()&&
          !await pick(page).locator('option[value="'+target+'"]').count(),'前台已变，重新渲染')
      const stale=await submit(page).isEnabled()
      console.log('未绑定选项数',unbound,'原目标变成前台后仍可提交',stale,'当前选择',await pick(page).inputValue())
      assert.equal(await input(page).inputValue(),question)
      assert.equal(requests.length,0)
      assert.deepEqual([unbound,stale],[0,false])
      await snapshot(page,folder,'请重新选择')
      await pick(page).selectOption('')
      const replied=page.waitForResponse(res=>isDispatch(res.url()))
      await form(page).evaluate(el=>{el.requestSubmit();el.requestSubmit()})
      const response=await replied
      assert.equal(response.status(),200)
      const {sessionId}=await response.json()
      await until(()=>get(sessionId)?.summary===answer,'改派后的前台答复')
      assert.equal(get(sessionId).agent_spec_id,target)
      assert.notEqual(get(sessionId).kind,'helper')
      assert.equal(requests.length,1)
      assert.deepEqual(Object.keys(requests[0]).sort(),['prompt','requestId'])
      await page.getByText(answer,{exact:true}).waitFor()
      assert.equal(await page.locator('#btn-back-rt').count(),1)
      await page.locator('#btn-back-rt').click()
      await form(page).waitFor()
      assert.equal(requests.length,1)
      assert.equal(await input(page).inputValue(),'')
      assert.equal(rows('SELECT count(*) AS n FROM outbound_intents')[0].n,0)
      console.log('重新选定前台后派工，双提交只发一条，未携带后台意图')
      return
    }
    const reply=page.waitForResponse(res=>isDispatch(res.url()))
    await submit(page).click()
    const response=await reply
    const data=await response.json()
    console.log('派工请求',requests,'回执',response.status(),data)
    assert.equal(response.status(),200)
    assert.equal(requests.length,1)
    assert.match(requests[0].requestId,/^[a-z0-9-]{15,}$/iu)
    assert.deepEqual(requests[0],{assistantId:target,prompt:question,background:true,requestId:requests[0].requestId})
    const job=await until(()=>{
      const job=get(data.sessionId)
      return job?.state==='waiting'&&job.summary===answer&&job
    },'后台实际写回')
    assert.equal(job.agent_spec_id,target)
    assert.equal(job.cwd,workspace)
    assert.equal(job.parent_session_id,lead?.sessionId??null)
    assert.equal(job.depth,Number(active))
    if(active){
      assert.equal(job.run_id,lead.runId)
      const parent=await until(()=>get(lead.sessionId).summary==='前台收到后台结果，确认星期五交付'&&get(lead.sessionId),'前台读到答复')
      console.log('已唤醒前台',parent)
    }else{
      assert.notEqual(job.run_id,run.runId)
      assert.equal(job.kind,'helper')
      assert.equal((await api('harness/runs/'+job.run_id)).run.originRef,tree.id)
    }
    const wakes=rows('select target_session_id,kind,delivered_at from wakeup_queue where source_session_id=?',job.session_id)
    assert.equal(wakes.length,Number(active))
    if(active)assert(wakes[0].delivered_at&&wakes[0].target_session_id===lead.sessionId)
    console.log('真实助手答复',job,'已唤醒',wakes.length)
    const visible=result(page,job.session_id)
    await visible.getByText(answer,{exact:true}).waitFor()
    await fits(visible)
    await snapshot(page,folder,'工作树结果')
    const link=visible.locator('[data-sx-session="'+job.session_id+'"]')
    await link.click()
    await page.getByText(answer,{exact:false}).first().waitFor()
    await page.locator('#btn-back-rt').click()
    await visible.getByText(answer,{exact:true}).waitFor()
    assert.equal((await api(path)).session.foregroundSpecId,vacant?undefined:foreground)
    assert.equal(rows('SELECT count(*) AS n FROM outbound_intents')[0].n,0)
    assert.equal(requests.length,1)
    console.log('留在原工作树，打开原会话并返回后答复可见，前台不变，外发 0')
  })
}

async function real(){
  const spawn=childProcess.spawn
  const demo=join(import.meta.dirname,'../session-model/demo.mjs')
  childProcess.spawn=(file,args,options)=>{
    if(args[0]!==demo)return spawn(file,args,options)
    assert.equal(file,process.execPath)
    assert.deepEqual(args,[demo,'--verify-sources'])
    return spawn(file,['--import',new URL('./G10.mjs',import.meta.url).href,...args],options)
  }
  syncBuiltinESMExports()
  const modes=process.argv.slice(4)
  for(const mode of modes.length?modes:['idle','active','vacant','guard']){
    assert(['idle','active','vacant','guard'].includes(mode))
    await withDemo(['--verify-sources'],env=>runReal(env,mode))
  }
}

if(process.argv.includes('--real'))await real()
else if(process.argv.includes('--existing'))await sample('http://127.0.0.1:5179/','zh','light',1280)
else await withPrototype(async url=>{
  await sample(url,'zh','light',1440)
  await sample(url,'en','dark',940)
})
