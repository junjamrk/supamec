import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdirSync, writeFileSync, realpathSync } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { once } from 'node:events'

export const model='supamec-check'
export const provider='loopback'
export function isolated(){
  assert.equal(process.env.MEC_NETWORK_DISABLED,'1')
  assert.match(realpathSync(process.env.HOME),/^\/private\/tmp\//)
}
export function configurePi(dir,baseUrl,key='$SUPAMEC_CHECK'){
  mkdirSync(dir,{recursive:true,mode:0o700})
  writeFileSync(join(dir,'models.json'),JSON.stringify({providers:{[provider]:{
    baseUrl, api:'openai-completions', apiKey:key, models:[{id:model,contextWindow:100000,maxTokens:8192}]
  }}}),{mode:0o600})
  writeFileSync(join(dir,'settings.json'),JSON.stringify({defaultProvider:provider,defaultModel:model,quietStartup:true}),{mode:0o600})
}
export async function peer(reply='回环已收到。',token='fixture-'+randomUUID(),{report=true}={}){
  isolated()
  const seen=[],queries=[]
  const server=createServer(async (req,res)=>{
    try{
      assert.equal(req.socket.remoteAddress,'127.0.0.1')
      if(req.headers.authorization!=='Bearer '+token){res.writeHead(401);res.end('拒绝');return}
      if(req.method==='GET' && req.url==='/v1/models'){
        queries.push(req.url)
        res.writeHead(200,{'Content-Type':'application/json'})
        res.end(JSON.stringify({data:[{id:'text-embedding-demo'},{id:'test-mini'},{id:model}]}))
        return
      }
      assert.equal(req.method,'POST')
      assert.equal(req.url,'/v1/chat/completions')
      const chunks=[]
      for await (const chunk of req)chunks.push(chunk)
      const body=JSON.parse(Buffer.concat(chunks))
      assert.equal(body.model,model)
      const text=typeof reply==='function'?await reply(body):reply
      seen.push(body)
      assert.equal(body.stream,true)
      res.writeHead(200,{'Content-Type':'text/event-stream'})
      const id='request-'+seen.length
      const send=(choices,usage)=>res.write('data: '+JSON.stringify({object:'chat.completion.chunk',id,model,created:1700000000,choices,usage})+'\n\n')
      send([{index:0,delta:{role:'assistant',content:text},finish_reason:null}])
      send([{index:0,delta:{},finish_reason:'stop'}])
      if(report)send([],typeof report==='function'?report(body):{prompt_tokens:47,completion_tokens:9,total_tokens:56})
      res.end('data: [DONE]\n\n')
    }catch(error){console.error('回环输入不符',error.message.replaceAll(token,'…'));res.writeHead(400);res.end()}
  })
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  return {baseUrl:'http://127.0.0.1:'+server.address().port+'/v1',token,seen,queries,close(){server.closeAllConnections();server.close()}}
}
