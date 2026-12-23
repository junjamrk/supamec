import { randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { isolated,model } from './pi-peer.mjs'

export async function wireLab(wire,{onRequest,respond}={}){
  isolated()
  const token='sk-check-'+randomUUID()
  const requests=[]
  const unexpected=[]
  const server=createServer(async(req,res)=>{
    try{
      const parts=[]
      for await(const part of req) parts.push(part)
      const u=new URL(req.url,'http://127.0.0.1')
      const authorized=wire==='responses' ? req.headers.authorization==='Bearer '+token : req.headers['x-api-key']===token
      if(!authorized||u.pathname!=='/v1/'+(wire==='responses'?'responses':'messages')||req.method!=='POST'){
        unexpected.push({authorized,method:req.method,path:u.pathname.replaceAll(token,'…')})
        res.writeHead(403);res.end();return
      }
      const body=JSON.parse(Buffer.concat(parts))
      const prompt=JSON.stringify(body.input??body.messages??[])
      const label=prompt.includes('fast_path')&&prompt.includes('parallel_readonly_swarm')?'mode':prompt.includes('周三可以发稿吗')?'chat':'test'
      const text=respond?.(body,label)??(label==='mode'?JSON.stringify({items:[{id:'request',answers:{mode:'fast_path'}}]}):
        label==='chat'?'周三可以先看排版。':'OK')
      const request={model:body.model,wire,stream:body.stream,label,tools:(body.tools??[]).map(t=>t.name??t.type)}
      requests.push(request)
      await onRequest?.(body)
      res.writeHead(200,{'Content-Type':body.stream?'text/event-stream':'application/json','request-id':randomUUID()})
      let sequence_number=0
      const send=(type,rest={})=>{
        const data={type,...rest}
        if(wire==='responses')data.sequence_number=sequence_number++
        res.write('event: '+type+'\ndata: '+JSON.stringify(data)+'\n\n')
      }
      const id='resp_'+requests.length
      if(wire==='anthropic'){
        const stub={id,type:'message',role:'assistant',model:body.model,content:[],stop_reason:null,stop_sequence:null,
          usage:{input_tokens:47,cache_creation_input_tokens:0,cache_read_input_tokens:0,output_tokens:0}}
        if(!body.stream){
          res.end(JSON.stringify({...stub,content:[{type:'text',text}],stop_reason:'end_turn',usage:{input_tokens:47,output_tokens:9}}));return
        }
        send('message_start',{message:stub})
        send('content_block_start',{index:0,content_block:{type:'text',text:''}})
        send('content_block_delta',{index:0,delta:{type:'text_delta',text}})
        send('content_block_stop',{index:0})
        send('message_delta',{delta:{stop_reason:'end_turn',stop_sequence:null},usage:{output_tokens:9}})
        send('message_stop')
      }else{
        const item_id='msg_'+requests.length
        const stub={id,object:'response',created_at:1700000000,status:'in_progress',model:body.model,error:null,incomplete_details:null,output:[]}
        if(typeof text==='object' && text.call){
          const call={id:'fc_'+requests.length,call_id:'local_only',type:'function_call',name:text.call,
            arguments:JSON.stringify({questions:[{id:'timing',header:'测试',question:'回环自检',options:[{label:'甲',description:'仅测试'},{label:'乙',description:'仅测试'}]}]}),status:'completed'}
          send('response.created',{response:stub})
          send('response.output_item.added',{output_index:0,item:{...call,status:'in_progress',arguments:''}})
          send('response.function_call_arguments.delta',{output_index:0,item_id:call.id,delta:call.arguments})
          send('response.function_call_arguments.done',{output_index:0,item_id:call.id,arguments:call.arguments})
          send('response.output_item.done',{output_index:0,item:call})
          send('response.completed',{response:{...stub,status:'completed',output:[call],usage:{input_tokens:13,output_tokens:3,total_tokens:16}}})
          res.end()
          return
        }
        const item={id:item_id,type:'message',status:'in_progress',role:'assistant',content:[]}
        const meta={output_index:0,content_index:0,item_id}
        const part={type:'output_text',text,annotations:[],logprobs:[]}
        const complete={...item,status:'completed',content:[part]}
        const final={...stub,status:'completed',output:[complete],usage:{input_tokens:47,input_tokens_details:{cached_tokens:0},
          output_tokens:9,output_tokens_details:{reasoning_tokens:0},total_tokens:56}}
        if(!body.stream){res.end(JSON.stringify(final));return}
        send('response.created',{response:stub})
        send('response.in_progress',{response:stub})
        send('response.output_item.added',{output_index:0,item})
        send('response.content_part.added',{...meta,part:{...part,text:''}})
        send('response.output_text.delta',{...meta,delta:text,logprobs:[]})
        send('response.output_text.done',{...meta,text,logprobs:[]})
        send('response.content_part.done',{...meta,part})
        send('response.output_item.done',{output_index:0,item:complete})
        send('response.completed',{response:final})
      }
      res.end()
    }catch(error){unexpected.push({error:error.name});res.writeHead(500);res.end()}
  })
  let contacts=0
  server.on('connection',()=>contacts++)
  server.on('clientError',(error,socket)=>{unexpected.push({error:error.code});socket.destroy()})
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  const port=server.address().port
  return {contacts:()=>contacts,baseUrl:'http://127.0.0.1:'+port+'/v1',port,wireApi:wire,model,token,requests,unexpected,
    close(){server.closeAllConnections();server.close()}}
}
