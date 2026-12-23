// 独立的协议替身。只记合成题目的指纹和本轮用量，进程内按收到次数计数。
import { createInterface } from 'node:readline'
import { createHash } from 'node:crypto'
import { appendFileSync } from 'node:fs'

async function main() {
  const [log, variant, channel] = process.argv.slice(2)
  const now = () => Number(process.hrtime.bigint()) / 1e6
  const boot = now()
  const send = data => console.log(JSON.stringify(data))
  const rpc = obj => send({jsonrpc:'2.0',...obj})
  // 英文词、连续数字、其余每个非空白码点各计一个。没有模型和真实计费。
  const count = text => text.match(/[a-zA-Z_]+|\d+|[^\s]/gu).length
  let turn = 0
  function judge(text) {
    const at = now()
    const { items:[{id,evidence}], questions } = JSON.parse(text)
    const asking = JSON.parse(evidence).text.endsWith('？')
    const answers = { needs_owner:asking, worth_knowing:!asking, commitment:!asking, urgency:'normal',
      same_matter:'A', answered:false, should_speak:asking }
    if (Object.keys(questions).some(name=>!Object.hasOwn(answers,name))) throw new Error('未识别的题目')
    const answer = JSON.stringify({items:[{id:variant==='wrong'?'旧条目':id,answers}]})
    const checksum = createHash('sha256').update(text).digest('hex')
    const input = count(text), output = count(answer)
    appendFileSync(log, JSON.stringify({id,checksum,pid:process.pid,turn:++turn,input,output,
      ...(variant==='profile'?{boot,at,ready:now()}:{})})+'\n')
    return {answer,input,output}
  }
  if(channel==='exec') {
    let text=''
    for await (const chunk of process.stdin.setEncoding('utf8')) text+=chunk
    const {answer,input,output}=judge(text)
    send({type:'item.completed',item:{type:'agent_message',text:answer}})
    send({type:'turn.completed',usage:variant==='missing'?undefined:{input_tokens:input,output_tokens:output,cached_input_tokens:0}})
  } else {
    const sessionId='isolated'
    for await (const line of createInterface({input:process.stdin})) {
      const {id,method,params}=JSON.parse(line)
      if(method==='initialize') rpc({id,result:{protocolVersion:1,agentCapabilities:{}}})
      if(method==='session/new') rpc({id,result:{sessionId}})
      if(method!=='session/prompt') continue
      const {answer,input,output}=judge(params.prompt[0].text)
      const event = update => rpc({method:'session/update',params:{sessionId,update}})
      if(variant==='missing') event({sessionUpdate:'usage_update',used:9999,size:50000})
      event({sessionUpdate:'agent_message_chunk',content:{type:'text',text:answer}})
      rpc({id,result:{stopReason:'end_turn',usage:variant==='missing'?undefined:{inputTokens:input,outputTokens:output,cachedReadTokens:0}}})
    }
  }
}

await main()
