import assert from 'node:assert/strict'
import { mkdirSync,mkdtempSync,readFileSync,realpathSync } from 'node:fs'
import { join,resolve } from 'node:path'
import { openTab } from '../session-model/edge.mjs'
import { until } from '../session-model/demo-driver.mjs'

// 只读检查本人已经启动的原型。新建独立浏览器上下文，拒绝所有站外和写入请求。
assert.equal(process.env.MEC_NETWORK_DISABLED,'1')
assert.match(realpathSync(process.env.HOME),/^\/private\/tmp\//u)
const origin='http://127.0.0.1:5179'
const root=resolve('.audit/twin-direction/4.3/本人入口')
mkdirSync(root,{recursive:true})
const out=mkdtempSync(join(root,'画面.'))
console.log('本轮截图',out)
for(const asset of ['sessions.js','ai-label.js','agent-access.js','agent-preview.js','clue-board.js','clue-board.css']){
  const response=await fetch(origin+'/proto/'+asset,{redirect:'error',signal:AbortSignal.timeout(4000)})
  assert.equal(response.status,200)
  assert.deepEqual(Buffer.from(await response.arrayBuffer()),readFileSync(join('clients/supamec-web/prototype',asset)))
}
console.log('六个入口文件与工作区逐字节一致。')
for(const [screen,name] of [['tg_zhao','会话'],['settings&tab=models','接入'],['canvas','画布']]){
  const {browser,page,errors}=await openTab({url:'about:blank',width:1440,height:960})
  const blocks=[]
  try{
    page.setDefaultTimeout(7000)
    await page.route('**/*',route=>{
      const r=route.request()
      const u=new URL(r.url())
      if(u.origin===origin && r.method()==='GET')return route.continue()
      blocks.push([r.method(),u.origin])
      return route.abort()
    })
    const url=origin+'/?session='+screen
    await page.goto(url)
    await page.locator('#mec-boot-splash').waitFor({state:'detached'})
    if(name==='会话'){
      const toggle=page.getByRole('switch',{name:'显示 AI 分身标记'})
      await toggle.waitFor()
      assert.equal(await toggle.getAttribute('aria-checked'),'true')
      await toggle.press('Space')
      await until(async()=>await toggle.getAttribute('aria-checked')==='false','取消标记')
      await page.reload()
      await toggle.waitFor()
      assert.equal(await toggle.getAttribute('aria-checked'),'false')
    }else if(name==='接入'){
      const section=page.locator('[data-twin-agents]')
      await section.getByText(/仅演示.*demo/).waitFor()
      await section.getByRole('combobox',{name:'提供方',exact:true}).selectOption('deepseek')
      await section.locator('[data-key]').fill('demo')
      await section.getByRole('button',{name:'安装并连接'}).click()
      await section.getByText('示例已连接').waitFor()
      assert.equal(await section.locator('[data-key]').inputValue(),'')
      await section.getByRole('textbox',{name:'问幕僚'}).fill('你能看到问题吗？')
      await section.getByRole('button',{name:'发送给幕僚'}).click()
      await section.getByText(/现在使用的是示例数据/).waitFor()
    }else{
      const board=page.locator('[data-twin-canvas]')
      await board.locator('[data-frame]').first().waitFor()
      for(const name of ['项目','人物','状态'])await board.getByRole('combobox',{name,exact:true}).waitFor()
      assert((await board.locator('[data-task]').count())>=6)
      assert.equal(await board.locator('[data-frame]').first().evaluate(n=>getComputedStyle(n).borderTopStyle),'dashed')
      for(const title of ['签署蓝桥服务合同','更新嘉宾邀请函','敲定发布会时间'])assert((await board.innerText()).includes(title))
    }
    await page.screenshot({path:join(out,name+'.png'),animations:'disabled'})
    assert.deepEqual(blocks,[])
    assert.deepEqual(errors,[])
    console.log('可直接打开',url,name,'无站外或写入请求，无浏览器错误。')
  }catch(e){
    console.error(name,'站外及写入',blocks,'浏览器错误',errors)
    await page.screenshot({path:join(out,'核查-'+name+'.png'),animations:'disabled'})
    throw e
  }finally{await browser.close()}
}
