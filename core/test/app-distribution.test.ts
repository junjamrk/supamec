import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash, sign } from 'node:crypto'
import { once } from 'node:events'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import type { IncomingMessage } from 'node:http'
import https from 'node:https'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import {
  catalogPublisher, generateAppKeys, packApp, publishApp, rollbackApp, syncApp, verifyAppRelease,
} from '../extensions/app-distribution.ts'
import { catalogScenarioSchema } from '../extensions/scenario-manifest.ts'
import { AppMarket } from '../extensions/app-market.ts'
import { checkAdapter, checkAppSandbox } from '../extensions/app-sandbox.ts'
import { EphemeralCaAuthority } from '../security/egress-broker/ephemeral-ca.ts'

const app = {
  protocol:'supamec.scenario.v1',trust:'data', id:'sample', name:'Sample', author:'Local', version:'1.0.0', description:'Example',
  sources:{reads:[],brings:[],observation:{protocol:'observation.v1',pollIntervalMs:30000}},
  sessions:[{kind:'app',unit:'per-installation',surface:'builtin:feed'}],
  tools:{mcp:[]},actions:[],automations:[],skills:[],
  assistants:[{id:'check',name:'Check',task:'Check the observation'}],
  memory:{recent:2}, acceptance:{agent:'check',field:'verified',equals:true},
}
function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(),'app-sign-'))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  const prefix = join(root,'publisher'), src = join(root,'app.json'), repo = join(root,'repo')
  const release = join(root,'release.json'), state = join(root,'state')
  const {publisher} = generateAppKeys(prefix)
  const key = prefix+'.key', pub = prefix+'.pub'
  const write = (overrides={})=>writeFileSync(src,JSON.stringify({...app,...overrides}))
  write()
  return {root,src,repo,release,state,key,pub,prefix,publisher,write}
}

test('local publication and explicit rollback only stage candidates, grants stay pinned until review',async t=>{
  const {repo,src,key,pub,state,publisher,write} = fixture(t)
  const latest = join(repo,'sample/latest.json')
  const first = publishApp(src,key,repo)
  assert.equal(first.publisher,publisher)
  assert.deepEqual(await verifyAppRelease(latest,pub),first)
  assert.deepEqual(await syncApp(state,latest,pub),first)
  const market = new AppMarket({stateDir:state,owner:'alice',onInvalid:()=>{}})
  const item = ()=>market.list().find(i=>i.id==='sample')!
  assert.equal(item().installed,false)
  assert.equal(item().publisher,publisher)
  assert.equal(first.digest,item().digest)
  market.change('sample','install',first.digest)
  const journal = item().journalPath
  write({version:'1.10.0',assistants:[...app.assistants,{id:'review',name:'Review',task:'Review',after:['check']}]})
  const next = publishApp(src,key,repo)
  assert.deepEqual(await syncApp(state,latest,pub,'sample'),next)
  assert.deepEqual(await syncApp(state,latest,pub,'sample'),next)
  assert.equal(item().updateAvailable,true)
  assert.equal(item().installedVersion,first.version)
  assert.equal(item().digest,next.digest)
  assert.throws(()=>market.change('sample','update',first.digest),/changed/)
  market.change('sample','update',next.digest)
  const old = join(repo,'sample/1.0.0.json')
  await assert.rejects(syncApp(state,old,pub),/Older version/)
  assert.deepEqual(rollbackApp(state,'sample','1.0.0',pub),first)
  assert.equal(item().installedVersion,next.version)
  assert.equal(item().digest,first.digest)
  assert.equal(item().updateAvailable,true)
  market.change('sample','update',first.digest)
  assert.equal(item().installedVersion,first.version)
  assert.equal(item().journalPath,journal)
  write({version:'1.2.0'})
  assert.throws(()=>publishApp(src,key,repo),/Older version/)
  const between = join(repo,'between.json')
  packApp(src,key,between)
  await assert.rejects(syncApp(state,between,pub),/Older version/)
  write({version:'1.10.0',description:'replace'})
  assert.throws(()=>publishApp(src,key,repo),/different digest/)
  assert.deepEqual(await syncApp(state,latest,pub),next)
})

test('a signed UI is a proposal and every additional permission needs a newly approved digest',async t=>{
  const {src,key,pub,state,repo,write}=fixture(t)
  const latest=join(repo,'sample/latest.json')
  const first=publishApp(src,key,repo)
  await syncApp(state,latest,pub)
  const market=new AppMarket({owner:'alice',stateDir:state})
  market.change('sample','install',first.digest)
  market.mount('alice')
  const resource='ui://sample/index.html'
  const ui={version:'2.0.0',trust:'sandboxed-ui',ui:{resource,html:'<p>Summary</p>'},
    sessions:[{kind:'app',unit:'per-installation',surface:resource}]}
  const order={id:'submit',kind:'order',audience:'from-session',defaultLevel:'ask'}
  write({...ui,actions:[order]})
  assert.throws(()=>publishApp(src,key,repo),/delivery/)
  write({...ui,actions:[{...order,delivery:'source'}]})
  assert.throws(()=>publishApp(src,key,repo),/Catalog scenarios/)
  write({...ui,actions:[{...order,delivery:'simulation'}]})
  const next=publishApp(src,key,repo)
  assert.deepEqual(next.permissions,['observations:read','agents:trigger','history:subject',
    'ui:sandboxed','action:submit:order:simulation:ask'])
  assert.deepEqual(await syncApp(state,latest,pub),next)
  assert.deepEqual(market.list()[0]?.permissions,next.permissions)
  assert.equal(market.activeGrants()[0]?.manifest.trust,'data')
  assert.throws(()=>market.change('sample','update',first.digest),/changed/)
  assert.equal(new AppMarket({owner:'alice',stateDir:state}).mount('alice')[0]?.manifest?.trust,'data')
  market.change('sample','update',next.digest)
  assert.deepEqual(market.activeGrants(),[])
  assert.equal(market.mount('alice')[0]?.manifest?.trust,'sandboxed-ui')
})

test('a retired signed version still pins its publisher and version but cannot be staged or rolled back',async t=>{
  const {src,key,pub,state,repo,write}=fixture(t)
  const dir=join(state,'apps/releases/sample')
  const catalog=join(state,'apps/catalog')
  mkdirSync(dir,{recursive:true})
  mkdirSync(catalog)
  const payload=JSON.stringify({protocol:'retired',id:'sample',version:'1.0.0'})
  const body=Buffer.from(payload).toString('base64url')
  const signature=sign(null,Buffer.from('supamec.release.v1\napp\n'+body),readFileSync(key)).toString('base64url')
  const old=join(dir,'1.0.0.json')
  writeFileSync(old,JSON.stringify({protocol:'supamec.release.v1',kind:'app',body,signature}))
  writeFileSync(join(dir,'publisher.pub'),readFileSync(pub))
  writeFileSync(join(catalog,'sample.json'),payload)
  const market=new AppMarket({owner:'alice',stateDir:state,onInvalid:()=>{}})
  assert.deepEqual(market.list(),[])
  await assert.rejects(syncApp(state,old,pub))
  const latest=join(repo,'sample/latest.json')
  publishApp(src,key,repo)
  await assert.rejects(syncApp(state,latest,pub),/different digest/)
  write({version:'2.0.0'})
  const next=publishApp(src,key,repo)
  assert.deepEqual(await syncApp(state,latest,pub),next)
  assert.throws(()=>rollbackApp(state,'sample','1.0.0',pub))
  assert.equal(market.list()[0]?.digest,next.digest)
  assert.deepEqual(market.mount('alice'),[])
})

test('signed and local proposals cannot replace each other, bundled IDs, publisher pins or cached versions',async t=>{
  const {root,src,key,pub,release,state,write,publisher} = fixture(t)
  const market = new AppMarket({stateDir:root,owner:'alice',onInvalid:()=>{}})
  const file = join(market.catalogDir,'sample.json')
  writeFileSync(file,JSON.stringify(app))
  packApp(src,key,release)
  await assert.rejects(syncApp(root,release,pub),/unmanaged/)
  await assert.rejects(syncApp(state,release,pub,'wrong'),/identity/)
  await syncApp(state,release,pub)
  const dir = join(state,'apps/catalog')
  const parsed = catalogScenarioSchema.parse(app)
  assert.equal(catalogPublisher(dir,parsed),publisher)
  assert.throws(()=>catalogPublisher(dir,{...parsed,name:'modified'}),/Modified/)
  const signed = new AppMarket({owner:'bob',stateDir:state,onInvalid:()=>{}})
  const proposal = join(dir,'sample.json')
  const reviewed = signed.list()[0]!
  writeFileSync(proposal,JSON.stringify({...parsed,name:'modified'}))
  assert.equal(signed.list().length,0)
  assert.throws(()=>signed.change('sample','install',reviewed.digest),/changed/)
  writeFileSync(proposal,JSON.stringify(parsed))
  signed.change('sample','install',reviewed.digest)
  const other = join(root,'other')
  generateAppKeys(other)
  write({version:'2.0.0'})
  packApp(src,other+'.key',other+'.json')
  await assert.rejects(syncApp(state,other+'.json',other+'.pub'),/Publisher mismatch/)
  const conflict = join(root,'conflict.json')
  write({description:'replace'})
  packApp(src,key,conflict)
  await assert.rejects(syncApp(state,conflict,pub),/different digest/)
  write({id:'build-watch'})
  packApp(src,key,join(root,'bundled.json'))
  await assert.rejects(syncApp(state,join(root,'bundled.json'),pub),/reserved/)
  const v = join(state,'apps/releases/sample/1.0.0.json')
  writeFileSync(v,'{}')
  assert.throws(()=>catalogPublisher(dir,parsed))
  await assert.rejects(syncApp(state,release,pub))
  assert.equal(signed.list()[0]!.publisher,undefined)
  assert.equal(signed.mount('bob')[0]?.version,app.version)
})

test('rollback requires the original publisher and intact, previously synchronized history',async t=>{
  const {root,src,key,pub,state,repo,write} = fixture(t)
  const latest = join(repo,'sample/latest.json')
  publishApp(src,key,repo)
  await syncApp(state,latest,pub)
  write({version:'2.0.0'})
  const second = publishApp(src,key,repo)
  await syncApp(state,latest,pub)
  generateAppKeys(join(root,'other'))
  assert.throws(()=>rollbackApp(state,'sample','1.0.0',join(root,'other.pub')),/Publisher/)
  assert.throws(()=>rollbackApp(state,'sample','1.0.5',pub))
  assert.throws(()=>rollbackApp(state,'sample','2.0.0',pub),/previous/)
  const old = join(state,'apps/releases/sample/1.0.0.json')
  writeFileSync(old,readFileSync(latest))
  assert.throws(()=>rollbackApp(state,'sample','1.0.0',pub),/identity/)
  assert.equal(new AppMarket({owner:'local',stateDir:state}).list()[0]!.digest,second.digest)
})

test('release validation fails closed for tampering, authority fields, unsafe inputs and key permissions',async t=>{
  const {root,src,key,pub,release,state,prefix,write} = fixture(t)
  assert.equal(statSync(key).mode&0o777,0o600)
  assert.throws(()=>generateAppKeys(prefix))
  chmodSync(key,0o644)
  assert.throws(()=>packApp(src,key,release),/owner-only/)
  chmodSync(key,0o600)
  const first = packApp(src,key,release)
  assert.throws(()=>packApp(src,key,release))
  await assert.rejects(verifyAppRelease(release,key),/public key/)
  const alias = join(root,'link')
  symlinkSync(release,alias)
  await assert.rejects(verifyAppRelease(alias,pub))
  const envelope = JSON.parse(readFileSync(release,'utf8'))
  for (const change of [{body:envelope.body+'A'},{kind:'mcp-check'},{install:true},{protocol:'unknown'}]) {
    writeFileSync(release,JSON.stringify({...envelope,...change}))
    await assert.rejects(syncApp(state,release,pub))
  }
  assert.equal(existsSync(state),false)
  writeFileSync(release,Buffer.alloc(100_000))
  await assert.rejects(verifyAppRelease(release,pub),/size/)
  for (const change of [{entrypoint:'exec'}, {permissions:['network']}, {version:'01.0.1'}, {id:'../etc'},
    {trust:'trusted-worker',worker:{kind:'pack',entrypoint:'index.js',permissions:[]}},
    {trust:'declarative',tools:{mcp:[{command:'node',permissions:[]}]}},
    {trust:'declarative',sources:{...app.sources,reads:['im.*']}}]) {
    write(change)
    assert.throws(()=>packApp(src,key,join(root,'unsafe.json')))
  }
  write()
  assert.equal(packApp(src,key,join(root,'same.json')).digest,first.digest)
})

test('remote sync uses bounded HTTPS, verified host and explicit application identity',async t=>{
  const {src,key,pub,release,state} = fixture(t)
  const first = packApp(src,key,release)
  const ca = new EphemeralCaAuthority()
  const {keyPem,certPem} = ca.getLeafMaterial('market.test')
  const server = https.createServer({key:keyPem,cert:certPem},(req,res)=>{
    if (req.url==='/redirect') res.writeHead(302,{location:'https://market.test/app'})
    if (req.url==='/large') res.write(Buffer.alloc(100_000))
    res.end(readFileSync(release))
  })
  server.listen(0,'127.0.0.1')
  t.after(()=>{server.close()})
  try { await once(server,'listening') } catch (e) {
    if (['EACCES','EPERM'].includes((e as NodeJS.ErrnoException).code ?? '')) return t.skip('No test sockets')
    throw e
  }
  const addr = server.address()
  assert.ok(addr && typeof addr !== 'string')
  // Substitute the test destination and CA at the socket boundary, never in production.
  const get = https.get
  let resolveHost: https.RequestOptions['lookup']
  t.mock.method(https,'get',(url:URL, opts:https.RequestOptions, cb:(r:IncomingMessage)=>void)=>{
    assert.ok(url.hostname==='market.test' || url.hostname==='wrong.test')
    assert.equal(opts.rejectUnauthorized,true)
    assert.equal(opts.agent,false)
    assert.ok(opts.lookup)
    resolveHost = opts.lookup
    return get(url,{...opts,hostname:'127.0.0.1',port:addr.port,servername:url.hostname,ca:ca.caCertPem},cb)
  })
  const url = 'https://market.test/app'
  for (const unsafe of ['http://market.test','https://127.0.0.1','https://[::1]','https://foo.local',
    'https://name:password@market.test','https://market.test:8000']) {
    await assert.rejects(verifyAppRelease(unsafe,pub),/public HTTPS/)
  }
  await assert.rejects(syncApp(state,url,pub),/requires an application id/)
  if (process.env.MEC_NETWORK_DISABLED==='1') {
    await assert.rejects(syncApp(state,url,pub,'sample'),/Network disabled/)
    assert.equal(resolveHost,undefined)
  }
  // 仅在同步创建上面固定到 127.0.0.1 的请求时切换。异步收包前已恢复禁网。
  const loopback = <T>(start:()=>Promise<T>) => {
    if (process.env.MEC_NETWORK_DISABLED!=='1') return start()
    process.env.MEC_NETWORK_DISABLED='0'
    try { return start() } finally { process.env.MEC_NETWORK_DISABLED='1' }
  }
  await assert.rejects(loopback(()=>syncApp(state,url,pub,'wrong')),/identity/)
  await assert.rejects(loopback(()=>verifyAppRelease('https://wrong.test/app',pub)),/certificate|cert's altnames/i)
  await assert.rejects(loopback(()=>verifyAppRelease('https://market.test/redirect',pub)),/response/)
  await assert.rejects(loopback(()=>verifyAppRelease('https://market.test/large',pub)),/limit/)
  assert.deepEqual(await loopback(()=>syncApp(state,url,pub,'sample')),first)
  await assert.rejects(new Promise<void>((resolve,reject)=>{
    resolveHost!('127.0.0.1',{all:true},err=>err ? reject(err) : resolve())
  }),/host not allowed/)
})

const hasSandbox = process.platform === 'darwin' ? existsSync('/usr/bin/sandbox-exec') :
  process.platform === 'linux' && (existsSync('/usr/bin/bwrap') || existsSync('/bin/bwrap'))
test('real MCP canary permits an allowed read and blocks private data, workspace writes and loopback', {skip:!hasSandbox},async ()=>{
  const {allowedRead,privateReadDenied,workspaceWriteDenied,networkDenied} = await checkAppSandbox()
  assert.deepEqual([allowedRead,privateReadDenied,workspaceWriteDenied,networkDenied],[true,true,true,true])
})

test('adapter inspection requires a pinned local digest, never enters the catalog or invokes tools',async t=>{
  const {root,key,pub,release,state} = fixture(t)
  const file = join(root,'adapter.mjs')
  const source = `
    import {createInterface} from 'node:readline'
    if (process.permission.has('child') || process.permission.has('fs.write') || process.env.HTTPS_PROXY) process.exit(2)
    for await (const line of createInterface({input:process.stdin})) {
      const {id,method,params} = JSON.parse(line)
      if (method==='notifications/initialized') continue
      const result = method==='initialize'
        ? {protocolVersion:params.protocolVersion,capabilities:{tools:{}},serverInfo:{name:'sample',version:'1'}}
        : method==='tools/list' ? {tools:[{name:'read',inputSchema:{type:'object'}}]} : process.exit(3)
      console.log(JSON.stringify({jsonrpc:'2.0',id,result}))
    }
  `
  writeFileSync(file,source)
  const {digest} = packApp(file,key,release,'mcp-check')
  assert.equal(digest,createHash('sha256').update(source).digest('hex'))
  await assert.rejects(syncApp(state,release,pub),/identity/)
  await assert.rejects(checkAdapter(release,pub,'0'.repeat(64)),/approved adapter/)
  if (!hasSandbox) {
    await assert.rejects(checkAdapter(release,pub,digest))
    return
  }
  assert.deepEqual((await checkAdapter(release,pub,digest)).tools,['read'])
  writeFileSync(file,"process.stderr.write('x'.repeat(100000)); setInterval(()=>{},1000)")
  const over = join(root,'over.json')
  const second = packApp(file,key,over,'mcp-check')
  await assert.rejects(checkAdapter(over,pub,second.digest),/budget/)
})

test('developer CLI stages a local signed app with no daemon or network',t=>{
  const {src,key,pub,release,state} = fixture(t)
  const run = (...args:string[])=>{
    const cmd = spawnSync(process.execPath,[join(import.meta.dirname,'../../scripts/app-distribution.mjs'),...args],
      {encoding:'utf8',timeout:10000})
    assert.equal(cmd.status,0,cmd.stderr)
    return JSON.parse(cmd.stdout)
  }
  const first = run('pack',src,key,release)
  assert.deepEqual(run('verify',release,pub),first)
  assert.deepEqual(run('sync',state,release,pub),first)
  assert.equal(new AppMarket({owner:'alice',stateDir:state}).list()[0]?.installed,false)
})
