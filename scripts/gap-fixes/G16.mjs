import assert from 'node:assert/strict'
import { readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join,resolve } from 'node:path'
import { test } from 'node:test'
import { catalogScenarioSchema, scenarioManifestSchema } from '../../core/extensions/scenario-manifest.ts'
import { offerDigest } from '../../core/extensions/installed-scenario.ts'
import { ScenarioPackRegistry } from '../../core/pack-ports.ts'
import { isolate } from '../connect-reading/core.mjs'

const supported=[
  ['superagent','singleton','chief'],['brain','singleton','brain'],
  ['assistant','per-assistant','assistant'],['person','per-counterpart-per-source','conversation'],
  ['group','per-stream','conversation'],['connection','per-connection','review'],
  ['worktree','per-worktree','worktree'],['app','per-installation','feed','review'],
]
const missing=['board','canvas','table','page']
const bundled=readFileSync(new URL('../../apps/catalog/build-watch.json',import.meta.url),'utf8')
const sample=catalogScenarioSchema.parse({...JSON.parse(bundled),id:'test-ui',name:'界面验证',assistants:[]})
function app(id,surface){
  return {...sample,id,sessions:[{kind:'app',unit:'per-installation',surface}]}
}
function reject(schema,input,surface,index=0) {
  const result=schema.safeParse(input)
  assert.equal(result.success,false,'错误放行 '+surface)
  const issue=result.error.issues.find(i=>i.path.join('.')==='sessions.'+index+'.surface' && i.message.includes(surface))
  assert(issue,'应当指出清单的位置与名字 '+surface+' '+result.error.message)
  return issue.message
}

test('G16 缺少渲染器时，通用和市场清单都指出原值及位置',async t=>{
  for(const name of missing) await t.test(name,()=>{
    const surface='builtin:'+name
    const manifest=app('no-'+name,surface)
    const why=reject(scenarioManifestSchema,manifest,surface)
    assert.equal(reject(catalogScenarioSchema,manifest,surface),why)
    for(const trust of ['declarative','trusted-worker','sandboxed-ui']){
      const resource='ui://'+manifest.id+'/index.html'
      const input={...manifest,trust}
      if(trust==='trusted-worker')input.worker={kind:'pack',entrypoint:'entry.mjs',permissions:[]}
      if(trust==='sandboxed-ui')input.ui={resource,html:'<p>示例</p>'}
      input.sessions=[{kind:'app',unit:'per-installation',surface:trust==='sandboxed-ui'?resource:'builtin:feed'},
        {kind:'group',unit:'per-stream',surface}]
      reject(scenarioManifestSchema,input,surface,1)
    }
    console.log('拒绝',surface,why)
  })
})

test('G16 会话和界面必须能由两个客户端显示',()=>{
  const names=[...new Set(supported.flatMap(([, ,...names])=>names)),...missing,'unknown']
  const issues=[],rejected=[]
  let ok=0,denied=0
  for(const [kind,unit,...allowed] of supported)for(const name of names){
    const surface='builtin:'+name
    const input={...sample,sessions:[{kind,unit,surface}]}
    const expected=allowed.includes(name)
    const parsed=scenarioManifestSchema.safeParse(input)
    if(parsed.success)ok++
    else denied++
    if(expected!==parsed.success)issues.push(kind+' '+surface+' 误'+(parsed.success?'通过':'拒绝'))
    else if(!expected)rejected.push([input,surface])
  }
  console.log('会话与界面组合','通过',ok,'拒绝',denied,'误判',issues.length)
  assert.deepEqual(issues,[])
  for(const [input,surface] of rejected)reject(scenarioManifestSchema,input,surface)
  assert.equal(ok,9)
  for (const name of ['feed','review']) assert(catalogScenarioSchema.safeParse(app('ok-'+name,'builtin:'+name)).success)
})

test('G16 不支持的替换不会覆盖已经注册的包',()=>{
  const registry=new ScenarioPackRegistry()
  const pack={id:sample.id,displayName:sample.name,version:sample.version,manifest:sample}
  registry.register(pack)
  for(const name of missing){
    const surface='builtin:'+name
    assert.throws(()=>registry.register({...pack,manifest:app(pack.id,surface)},{replace:true}),error=>error.message.includes(surface))
    assert.equal(registry.get(pack.id),pack)
    assert.deepEqual(registry.manifest(pack.id),sample)
  }
})

test('G16 沙箱资源、安装能力和现有四个目录项的边界不变',()=>{
  const resource='ui://test-ui/index.html'
  const sandbox={...app('test-ui',resource),trust:'sandboxed-ui',ui:{resource,html:'<p>示例</p>'}}
  assert(catalogScenarioSchema.safeParse(sandbox).success)
  assert(!catalogScenarioSchema.safeParse({...sandbox,ui:{...sandbox.ui,resource:'ui://other/index.html'}}).success)
  assert(!catalogScenarioSchema.safeParse(app('test-ui',resource)).success)
  assert(!scenarioManifestSchema.safeParse({...sandbox,sessions:[{kind:'brain',unit:'singleton',surface:resource}]}).success)
  for (const invalid of [
    {sources:{...sample.sources,reads:['im.*']}},{sources:{...sample.sources,brings:['demo']}},
    {skills:['guides']},{tools:{mcp:[{command:'echo',permissions:[]}]}},
    {actions:[{id:'reply',audience:'from-session',kind:'reply',delivery:'source',defaultLevel:'ask'}]},
  ]) assert(!catalogScenarioSchema.safeParse({...sample,trust:'declarative',...invalid}).success)
  const catalog=new URL('../../apps/catalog/',import.meta.url)
  const files=readdirSync(catalog).filter(name=>name.endsWith('.json'))
  assert(files.length>=4)
  for (const file of files){
    const manifest=catalogScenarioSchema.parse(JSON.parse(readFileSync(new URL(file,catalog),'utf8')))
    console.log('有效目录项',file,manifest.sessions[0].surface)
  }
})

test('G16 从真实的应用目录与安装接口复核错误和持久化',async t=>{
  assert.equal(process.env.MEC_NETWORK_DISABLED,'1')
  const core=await isolate()
  try{
    await core.start()
    const {api}=core
    const {catalogDir}=await api('apps')
    assert.equal(resolve(catalogDir),join(core.stateDir,'apps','catalog'))
    const offer=manifest=>writeFileSync(join(catalogDir,manifest.id+'.json'),JSON.stringify(manifest))
    const list=async id=>(await api('apps')).items.find(a=>a.id===id)
    const sessions=async id=>(await api('sessions')).sessions.filter(s=>s.packId===id)
    for(const name of missing)await t.test('拒绝新装 '+name,async()=>{
      const id='hidden-'+name
      const surface='builtin:'+name
      const manifest=app(id,surface)
      offer(manifest)
      const row=await list(id)
      console.log('安装前',surface,'目录可见',Boolean(row))
      const result=await api('apps/'+id+'/install','POST',{digest:offerDigest(manifest)},409)
      console.log('安装错误',result.error)
      assert(result.error.includes(surface),result.error)
      assert(!row)
      assert.equal(await list(id),undefined)
      assert.equal((await sessions(id)).length,0)
    })
    await t.test('已有授权保留，更新仍应拒绝并点名不支持的界面',async()=>{
      const id='active-feed'
      offer(app(id,'builtin:feed'))
      const prior=await list(id)
      assert(prior && !prior.installed)
      await api('apps/'+id+'/install','POST',{digest:prior.digest})
      assert.deepEqual((await sessions(id)).map(row=>row.surface),['builtin:feed'])
      const next={...app(id,'builtin:board'),version:'2.0.0'}
      offer(next)
      const error=await api('apps/'+id+'/update','POST',{digest:offerDigest(next)},409)
      assert(error.error.includes('builtin:board'),error.error)
      const current=await list(id)
      assert(current.installed && current.active)
      assert.equal(current.installedDigest,prior.digest)
      assert.deepEqual((await sessions(id)).map(row=>row.surface),['builtin:feed'])
      console.log('更新被拒，保留原授权',current.active,current.installedDigest===prior.digest)
    })
    await t.test('审阅和沙箱界面仍可装入会话目录',async()=>{
      for(const id of ['review','sandbox']){
        const resource='ui://sandbox/index.html'
        const manifest=id==='review'?app(id,'builtin:review'):
          {...app(id,resource),trust:'sandboxed-ui',ui:{resource,html:'<p>预览</p>'}}
        offer(manifest)
        const entry=await list(id)
        await api('apps/'+id+'/install','POST',{digest:entry.digest})
        assert.deepEqual((await sessions(id)).map(row=>row.surface),[manifest.sessions[0].surface])
      }
    })
    await core.stop()
    await core.start()
    assert.deepEqual((await sessions('active-feed')).map(item=>item.surface),['builtin:feed'])
    assert(!(await api('sessions')).sessions.some(item=>item.packId?.startsWith('hidden-')))
    assert.equal(core.rows('SELECT count(*) n FROM outbound_intents')[0].n,0)
    console.log('独立重启后仍保持原界面，未激活无渲染器的场景。外发 0。')
  }finally{await core.stop()}
})
