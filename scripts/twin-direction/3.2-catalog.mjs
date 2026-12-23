import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { randomUUID } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { isolated } from './pi-peer.mjs'

async function main(){
  isolated()
  const key=randomUUID()
  const dir=process.env.HOME
  const url='/v1/models'
  const srv=createServer((req,res)=>{
    if(req.headers.authorization!=='Bearer '+key || req.url!==url || req.method!=='GET'){
      res.writeHead(403)
      res.end()
      return
    }
    res.end(JSON.stringify({data:[{id:'supamec-check'}]}))
  })
  srv.listen(0,'127.0.0.1')
  await once(srv,'listening')
  const [cli]=process.argv.slice(2)
  const path=join(dir,'probe.mjs')
  writeFileSync(path,`import { writeSync } from 'node:fs'
  export default async function inspect(pi){
    const response=await fetch(process.env.SUPAMEC_ENDPOINT,{headers:{authorization:'Bearer '+process.env.SUPAMEC_KEY},redirect:'error'})
    writeSync(1,JSON.stringify(await response.json())+'\\n')
    process.exit(0)
  }`)
  try{
    const proc=spawn(cli,['--offline','--no-approve','--no-session','--no-tools','--no-extensions','--no-mcp','--no-context-files','--no-skills','--no-prompt-templates','--no-themes','--extension',path,'--mode','rpc'],{
      cwd:dir,env:{...process.env,PI_OFFLINE:'1',PI_SKIP_VERSION_CHECK:'1',SUPAMEC_KEY:key,SUPAMEC_ENDPOINT:'http://127.0.0.1:'+srv.address().port+url},timeout:9000,stdio:'pipe'})
    let stdout='',err=''
    proc.stdout.on('data',d=>{stdout+=d})
    proc.stderr.on('data',d=>{err+=d})
    const [code,signal]=await once(proc,'close')
    assert(!stdout.includes(key)&&!err.includes(key))
    console.log('结束',code,signal,'标准输出',stdout.slice(0,260),'诊断',err.slice(0,250))
    assert.equal(code,0)
    assert.equal(JSON.parse(stdout).data[0].id,'supamec-check')
  }finally{srv.closeAllConnections();srv.close()}
}
await main()
