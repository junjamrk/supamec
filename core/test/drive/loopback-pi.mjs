// 旧验收只有回环提供方。在临时程序目录补上 Pi 协议替身，仍由原提供方计量并回答。
import assert from 'node:assert/strict'
import { readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createServer } from 'node:http'
import { once } from 'node:events'

// 原计量检查在当前进程的 fetch 上模拟超额和在途变更。临时 Pi 通过这一个入口回到该检查。
export async function meteredFixture() {
  const server = createServer(async (req,res)=>{
    if(req.method!=='POST'||req.url!=='/v1/chat/completions')return res.writeHead(404).end()
    try {
      const chunks=[]
      let size=0
      for await(const part of req){
        size+=part.length
        assert(size<=4*1024*1024)
        chunks.push(part)
      }
      const body=Buffer.concat(chunks).toString()
      const reply=await fetch('https://metered.invalid/v1/chat/completions',{
        method:'POST',headers:{'content-type':'application/json'},redirect:'error',body,
      })
      res.writeHead(reply.status,{'content-type':'application/json'})
      res.end(Buffer.from(await reply.arrayBuffer()))
    }catch{res.writeHead(502).end()}
  })
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  server.unref()
  return 'http://127.0.0.1:'+server.address().port+'/v1'
}

export function installLoopbackPi(bin,allow,metered) {
  const path = realpathSync(bin)
  assert.match(path, /^\/private\/tmp\/|^\/tmp\//u)
  const origins = allow.map(value => new URL(value).origin)
  const routes = JSON.stringify({ origins, metered })
  const body = '#!' + process.execPath + '\nimport(' + JSON.stringify(import.meta.url) + ').then(m=>m.run(' + routes + '))\n'
  writeFileSync(join(path,'pi'),body,{flag:'wx',mode:0o700})
}

export async function run({origins,metered}) {
  const args = process.argv.slice(2)
  if (args.join(' ')==='--version') return console.log('1.11.0')
  if (args.includes('--list-models')) return console.log('No models available')
  assert.match(realpathSync(process.env.HOME), /^\/private\/tmp\/|^\/tmp\//u)
  const get = key => args[args.indexOf(key)+1]
  const url = raw => {
    const prefix='https://metered.invalid/v1'
    const target = new URL(metered && raw.startsWith(prefix+'/') ? metered+raw.slice(prefix.length) : raw)
    assert(origins.includes(target.origin))
    assert.equal(target.hostname,'127.0.0.1')
    assert.equal(target.protocol,'http:')
    assert(Number(target.port)>0)
    return target
  }
  const key = process.env.SUPAMEC_PROVIDER_KEY
  const headers = {'Content-Type':'application/json',...(key && key!=='local' && {Authorization:'Bearer '+key})}
  if (args.includes('--extension') && process.env.SUPAMEC_CATALOG_URL) {
    process.env.SUPAMEC_CATALOG_URL=String(url(process.env.SUPAMEC_CATALOG_URL))
    const extension=await import('../../../core/runtime/programs/pi-catalog.mjs')
    return extension.default()
  }
  for (const flag of ['--no-session','--no-tools','--no-extensions','--offline','--print']) assert(args.includes(flag))
  const {baseUrl,api,models}=JSON.parse(readFileSync(join(process.env.PI_CODING_AGENT_DIR,'models.json'))).providers.supamec
  assert(['openai-completions','openai-responses','anthropic-messages'].includes(api))
  assert.equal(get('--model'),models[0].id)
  const input=[]
  for await(const chunk of process.stdin) input.push(chunk)
  const messages=[{role:'system',content:get('--system-prompt')},{role:'user',content:Buffer.concat(input).toString()}]
  const model=get('--model')
  const responses=api==='openai-responses'
  const anthropic=api==='anthropic-messages'
  const body=responses?{model,input:messages}:anthropic?{model,messages:messages.slice(1),system:messages[0].content}:{model,messages}
  const endpoint=responses?'/responses':anthropic?'/v1/messages':'/chat/completions'
  const response=await fetch(url(baseUrl+endpoint),{method:'POST',headers,redirect:'error',body:JSON.stringify(body)})
  assert(response.ok)
  const {choices,usage,stop_reason,content,status,output_text}=await response.json()
  let text
  if(responses){
    assert.equal(status,'completed')
    text=output_text
  }else if(anthropic){
    assert.equal(stop_reason,'end_turn')
    text=content[0].text
  }else{
    assert.equal(choices.length,1)
    assert.equal(choices[0].finish_reason,'stop')
    text=choices[0].message.content
  }
  const cache=usage?.prompt_tokens_details?.cached_tokens??usage?.input_tokens_details?.cached_tokens??0
  const message={role:'assistant',content:[{type:'text',text}],stopReason:'stop',
    ...(usage && {usage:{input:(usage.prompt_tokens??usage.input_tokens)-cache,output:usage.completion_tokens??usage.output_tokens,cacheRead:cache}})}
  console.log(JSON.stringify({type:'turn_start'}))
  if(args.includes('--extension')){
    const extension=await import('../../../core/runtime/programs/pi-usage.mjs')
    assert.equal(realpathSync(get('--extension')),realpathSync(new URL('../../../core/runtime/programs/pi-usage.mjs',import.meta.url)))
    extension.default({on(event,handler){
      assert.equal(event,'provider_stream_event')
      handler({provider:'supamec',api,data:{usage}})
    }})
  }
  for(const event of [{type:'message_end',message},{type:'turn_end',message,toolResults:[]},
    {type:'agent_end',messages:[message],willRetry:false}]) console.log(JSON.stringify(event))
}
