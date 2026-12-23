import assert from 'node:assert/strict'
import { mkdirSync,readFileSync } from 'node:fs'
import { join,resolve } from 'node:path'
import { withPrototype } from '../gap-fixes/G12-prototype.mjs'
import { openTab } from '../session-model/edge.mjs'
import { until } from '../session-model/demo-driver.mjs'
import { lab,base,tempSecret } from './key-lab.mjs'
import { answer } from './3.2.mjs'
import { install,seed,find } from './install-lab.mjs'
import { peer } from './pi-peer.mjs'

async function main(){
  const out=resolve(process.argv[4])
  mkdirSync(out,{recursive:true})
  await withPrototype(async url=>{
    const {page,errors,browser}=await openTab({url:url+'?session=settings&tab=models',width:1320,height:902})
    const screenshot=(name)=>page.screenshot({path:join(out,name+'.png'),animations:'disabled'})
    const button=name=>page.getByRole('button',{name,exact:true})
    const password=page.getByLabel('API 密钥',{exact:true})
    const requestLog=[]
    let core,service
    page.setDefaultTimeout(4200)
    try{
      await page.locator('#mec-boot-splash').waitFor({state:'detached'})
      await password.waitFor()
      await screenshot('接入')
      assert.equal(await password.getAttribute('type'),'password')
      await password.fill('demo')
      await button('安装并连接').click()
      await page.getByText('示例已连接',{exact:true}).waitFor()
      assert.equal(await password.inputValue(),'')
      await button('安装 Antigravity').click()
      await page.getByText('在 Antigravity 中登录',{exact:true}).waitFor()
      console.log('默认原型不连机器，演示接入和独立安装均可用。')
      service=await peer(answer)
      const bad=tempSecret()
      core=await lab([service],[bad])
      seed(core,'pi')
      await core.start()
      const allowed=[base,base+'/catalog',base+'/connect',base+'/uses',base+'/test','runtimes/programs',install,'chief/ask']
      await page.route(url+'core/api/**',async route=>{
        const req=route.request()
        const target=req.url().slice((url+'core/api/').length)
        assert(allowed.includes(target))
        const body=req.postDataJSON()
        if(target!==base+'/connect')core.scan.clean(JSON.stringify(body??{}))
        requestLog.push([target,req.method()])
        const status=body?.secret===bad?400:200
        const value=await core.api(target,req.method(),body,status)
        core.scan.clean(JSON.stringify(value))
        await route.fulfill({json:value,status})
      })
      await page.goto(url+'?session=settings&tab=models&bridge=local')
      await password.waitFor()
      await page.locator('#mec-boot-splash').waitFor({state:'detached'})
      const pick=page.getByLabel('提供方',{exact:true})
      console.log('提供方控件数',await pick.count(),'目录加自定义',await pick.locator('option').count())
      assert((await pick.locator('option').count())>43)
      await pick.selectOption('custom')
      await page.getByLabel('服务地址',{exact:true}).fill(service.baseUrl)
      await page.getByLabel('接口格式',{exact:true}).selectOption('chat')
      await screenshot('贴密钥之前')
      await password.fill(service.token)
      await button('安装并连接').click()
      assert.equal(await password.inputValue(),'')
      await page.getByText('试答通过',{exact:true}).waitFor({timeout:25000})
      assert.equal(requestLog.filter(([p])=>p===install).length,1)
      assert.equal(requestLog.filter(([p])=>p===base+'/connect').length,1)
      assert.equal(service.seen.length,1)
      assert.equal(service.queries.length,1)
      const saved=await core.api(base)
      assert.equal(saved.providers.length,1)
      assert.equal(saved.providers[0].agent,'pi')
      assert.equal(saved.reading,null)
      assert(find(await core.api('runtimes/programs')).version)
      await page.getByLabel('问幕僚',{exact:true}).fill('蓝桥今天能发版吗？')
      await button('发送给幕僚').click()
      await page.getByText('蓝桥可以进入下一步检查。',{exact:true}).waitFor({timeout:16000})
      assert.equal(service.seen.length,3)
      assert.equal((await core.api('models/usage')).items.length,3)
      await screenshot('首次问答')
      await page.reload()
      await page.locator('#mec-boot-splash').waitFor({state:'detached'})
      await password.waitFor()
      await page.getByText('supamec-check',{exact:true}).first().waitFor()
      assert.equal(await password.inputValue(),'')
      assert.equal(requestLog.filter(([path])=>path===install).length,1)
      await button('复测').click()
      await until(()=>service.seen.length===4,'复测使用已保存密钥')
      await page.getByText('复测通过',{exact:true}).waitFor()
      await page.setViewportSize({width:1000,height:780})
      await screenshot('窄窗口')
      assert(await page.locator('[data-twin-agents]').evaluate(x=>x.scrollWidth<=x.clientWidth+1))
      core.scan.clean(await page.evaluate(()=>JSON.stringify([localStorage,sessionStorage,document.body.innerHTML,location.href,window.name])))
      core.scan.clean(JSON.stringify(errors))
      core.clean()
      assert.deepEqual(errors,[])
      await pick.selectOption('custom')
      await page.getByLabel('服务地址',{exact:true}).fill(service.baseUrl)
      await password.fill(bad)
      await button('测试并连接').click()
      await page.getByText('密钥未通过，请检查提供方和密钥。',{exact:true}).waitFor({timeout:12000})
      assert.equal(await password.inputValue(),'')
      assert.deepEqual(await core.api(base),saved)
      assert.equal(service.seen.length,4)
      assert.equal(requestLog.filter(([path])=>path===install).length,1)
      await screenshot('试答拒绝')
      console.log('密钥错误时已清空，现有连接保留，没有重复安装。')
      core.scan.clean(await page.evaluate(()=>JSON.stringify([localStorage,sessionStorage,document.body.innerHTML,location.href,window.name])))
      core.scan.clean(JSON.stringify(errors))
      core.clean()
      const rejectedUrl=url+'core/api/'+base+'/connect'
      assert.deepEqual(errors,[
        {kind:'http',status:400,url:rejectedUrl},
        {kind:'console',at:rejectedUrl,text:'Failed to load resource: the server responded with a status of 400 (Bad Request)'},
      ])
      console.log('无 npm、无代理、无登录。通过 UI 贴一次，一次安装、一次试答、首次幕僚问答和刷新复测均过。')
      console.log('后端请求',requestLog)
      console.log('仅产品私有目录有安装',readFileSync(join(core.stateDir,'programs/pi/package.json'),'utf8').trim())
    }catch(error){
      await screenshot('异常')
      const message=String(error.stack)
      if(service)core?.scan.clean(message)
      console.log('异常原因',message.slice(0,510))
      console.log('错误数',errors.length,'请求',requestLog)
      throw error
    }finally{
      await browser.close()
      await core?.stop()
      service?.close()
    }
  })
}
await main()
