import assert from 'node:assert/strict'
import { join } from 'node:path'
import { withDemo, until } from '../session-model/demo-driver.mjs'
import { browserCheck, overlay, fits, snapshot, ready } from './G6-browser.mjs'
import { withPrototype } from './G12-prototype.mjs'

const out=process.argv[2]
assert(out)
const saved=['60','210000','125.007']
const defaults=['','','']
const fields=['maxTurns','maxTokens','timeoutMs']
const form=page=>page.locator('.sx-setup form[data-turn-limits]')
const field=(page,i)=>form(page).locator('input[name="'+fields[i]+'"]')
const submit=page=>form(page).locator('[type="submit"]')
const read=page=>Promise.all(fields.map((_,i)=>field(page,i).inputValue()))
const close=page=>page.locator('.sx-setup [data-sx-setup-close]').click()
async function fill(page,values) {
  for(const [index,value] of values.entries())await field(page,index).fill(value)
}
async function sheet(page,values,lang='zh') {
  await page.locator('.sx-setup').waitFor()
  assert.equal(await form(page).count(),1,'必须有一份可编辑的回合上限')
  assert.deepEqual(await read(page),values)
  for (const name of lang==='en'?['Steps','Tokens','Seconds']:['步数','Token','时间（秒）']) {
    assert.equal(await form(page).getByLabel(name,{exact:true}).count(),1,name)
  }
  assert.match(await form(page).innerText(),lang==='en'?/Turn limits/u:/回合上限/u)
  await form(page).scrollIntoViewIfNeeded()
  await fits(form(page))
}
async function save(page) {
  await submit(page).click()
  await form(page).locator('[role="status"]').filter({hasText:/已保存|Saved/u}).waitFor()
  assert(await submit(page).isDisabled())
}
async function fixture(url,lang,theme,width,height) {
  const dir=join(out,lang)
  await browserCheck({url:url+'?session=settings',lang,theme,width,height},dir,async page=>{
    const open=async (id,values)=>{
      await page.locator('#stage-body [data-sx-setup="'+id+'"]').click()
      await sheet(page,values,lang)
    }
    const viaSettings=async()=>{
      await page.locator('#stage-header [data-sx-settings-tab="assistants"]').click()
      await open('mec',defaults)
    }
    await viaSettings()
    await snapshot(page,dir,'默认上限')
    for(const [i,bad] of [[0,'0'],[0,'1.1'],[0,'9007199254740992'],[1,'0'],[1,'-1'],[1,'1.5'],[2,'0'],[2,'2147483.648'],[2,'0.0001']]){
      await field(page,i).fill(bad)
      assert(!await field(page,i).evaluate(e=>e.checkValidity()),fields[i]+' 不应接受 '+bad)
      await field(page,i).fill('')
    }
    await fill(page,saved)
    await field(page,2).press('Enter')
    await form(page).locator('[role="status"]').filter({hasText:/已保存|Saved/u}).waitFor()
    await sheet(page,saved,lang)
    await snapshot(page,dir,'幕僚设定')
    await close(page)
    for(const id of ['codex','claude','opencode']){
      await open(id,defaults)
      const own=[String(15+id.length),'18000','91']
      await fill(page,own)
      await save(page)
      await close(page)
      await open(id,own)
      if(id==='codex')await snapshot(page,dir,'助手设定')
      await close(page)
    }
    await page.goto(url+'?session=settings&setup=mec')
    await ready(page)
    await sheet(page,saved,lang)
    await field(page,0).fill('')
    await save(page)
    await page.reload()
    await ready(page)
    await sheet(page,['',...saved.slice(1)],lang)
    await form(page).getByRole('button',{name:lang==='en'?'Restore defaults':'恢复默认'}).click()
    assert.deepEqual(await read(page),defaults)
    await save(page)
    await page.reload()
    await ready(page)
    await sheet(page,defaults,lang)
    await close(page)
    await open('codex',['20','18000','91'])
    console.log('幕僚及三位助手分别保存，重载、九个越界输入（含 Token 为 0）、单项清空、恢复默认通过')
  })
}

async function actual({api,web,rows}){
  const chief=(await api('sessions')).sessions.find(s=>s.kind==='superagent').specId
  assert.notEqual(chief,'mec')
  await api('harness/specs','POST',{specId:'mec',role:'custom',runtimeId:'internal',name:'核验员',memoryScope:'work'})
  const other={maxTurns:5,maxTokens:5500,timeoutMs:7000}
  const caps={maxCostUsd:3.25,maximumCalls:7}
  const expected={...caps,maxTurns:60,maxTokens:210000,timeoutMs:125007}
  const path=id=>'harness/specs/'+encodeURIComponent(id)
  const budget=async id=>(await api('harness/specs')).specs.find(s=>s.specId===id).budget
  await api(path('mec'),'PATCH',{budget:other})
  await api(path(chief),'PATCH',{budget:caps})
  await browserCheck({url:web+'/',lang:'zh',theme:'light',width:1280,height:860},out,async page=>{
    await overlay(page,{'/assistant-ui.js':'turn-limits.js','/proto/turn-limits.css':'turn-limits.css'})
    const open=async values=>{
      await page.locator('#stage-header [data-sx-setup="'+chief+'"]').click()
      await sheet(page,values)
    }
    const requests=[]
    page.on('request',r=>{if(r.method()==='PATCH')requests.push([new URL(r.url()).pathname,r.postDataJSON()])})
    await open(defaults)
    await fill(page,saved)
    await save(page)
    await until(async()=> (await budget(chief))?.timeoutMs===125007,'保存到实际名册')
    assert.deepEqual(await budget(chief),expected)
    assert.deepEqual(await budget('mec'),other)
    await page.reload()
    await ready(page)
    await open(saved)
    await snapshot(page,out,'真实名册')
    const {meter}=await api('chief/ask','POST',{question:'核对上限',mainConversation:true,requestId:crypto.randomUUID()})
    console.log('真实幕僚',chief,'实际回合',meter)
    assert.deepEqual([meter.maxTurns,meter.maxTotalTokens,meter.timeoutMs],[60,210000,125007])
    await form(page).getByRole('button',{name:'恢复默认'}).click()
    await save(page)
    assert.deepEqual(await budget(chief),caps)
    assert.deepEqual(await budget('mec'),other)
    assert.equal(requests.length,2)
    assert(requests.every(([target])=>target.endsWith('/'+path(chief))))
    assert.deepEqual(requests.map(([,body])=>body),[{budget:expected},{budget:caps}])
    console.log('两次 PATCH',JSON.stringify(requests))
    await close(page)
    await page.locator('#btn-app-settings').click()
    await page.locator('#stage-header [data-sx-settings-tab="assistants"]').click()
    await page.locator('#stage-body [data-sx-setup="mec"]').click()
    await sheet(page,['5','5500','7'])
    await fill(page,['61','31000','0.001'])
    await save(page)
    assert.deepEqual(await budget('mec'),{maxTurns:61,maxTokens:31000,timeoutMs:1})
    assert.deepEqual(await budget(chief),caps)
    await snapshot(page,out,'真实助手')
    await form(page).getByRole('button',{name:'恢复默认'}).click()
    await save(page)
    assert.equal((await budget('mec'))??null,null)
    assert.deepEqual(await budget(chief),caps)
    assert.deepEqual(requests.slice(2).map(([,body])=>body),[{budget:{maxTurns:61,maxTokens:31000,timeoutMs:1}},{budget:null}])
    console.log('名为 mec 的另一位助手单独生效，1 毫秒与空白值通过')
    assert.equal(rows('select count(*) as n from outbound_intents')[0].n,0)
  })
}

async function keyboard(url) {
  await browserCheck({url:url+'?session=settings&setup=codex',lang:'zh',theme:'light',width:368,height:780},out,async page=>{
    await sheet(page,defaults)
    await fill(page,saved)
    await snapshot(page,out,'小窗')
    await field(page,2).press('Escape')
    assert.equal(await form(page).count(),0,'Esc 应当关闭原型设定页')
    await page.reload()
    await ready(page)
    await sheet(page,defaults)
    assert.equal(await page.getByRole('dialog',{name:/设定/u}).count(),1)
    await fill(page,['1','1','2147483.647'])
    await save(page)
    await page.reload()
    await ready(page)
    await sheet(page,['1','1','2147483.647'])
    await snapshot(page,out,'小窗已保存')
    console.log('窄窗、键盘退出、丢弃未保存值、正数与毫秒上界通过')
  })
}

if(process.argv.includes('--keys'))await withPrototype(keyboard)
else if(process.argv.includes('--real'))await withDemo([],actual)
else if(process.argv.includes('--existing'))await fixture('http://127.0.0.1:5179/','zh','light',1280,840)
else await withPrototype(async url=>{
  await fixture(url,'zh','light',1440,960)
  await fixture(url,'en','dark',740,690)
})
