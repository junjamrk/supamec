import assert from 'node:assert/strict'
import { z } from 'zod'
import { base,lab,realPi } from './key-lab.mjs'
import { peer,model } from './pi-peer.mjs'
import { withEvaluationModel } from '../../core/tools/eval/usage.ts'

async function main(){
  const local=await peer('{"ready":true}','local')
  const core=await lab([local])
  try{
    realPi(core.bin,process.argv[2])
    await core.start()
    const {id}=await core.api(base,'POST',{baseUrl:local.baseUrl,name:'无密钥的本地评估',wireApi:'chat',models:[model]})
    await core.api(base+'/uses','PUT',{purpose:'thinking',selected:{kind:'provider',id,model}})
    await core.stop()
    const result=await withEvaluationModel({stateDir:core.stateDir,role:'chief'},async port=>port.generate({
      purpose:'classify',promptVersion:'1',sensitivity:'normal',instructions:'按结构返回结果。',context:'检查本地模型',
      schemaName:'status',output:z.object({ready:z.boolean()}).strict(),
    }))
    assert.deepEqual(result,{ready:true})
    assert.equal(local.seen.length,1)
    const calls=core.rows('SELECT program,sourceKind,outcome FROM model_usage WHERE purpose=?','evaluation')
    assert.deepEqual(calls.map(row=>[row.program,row.sourceKind,row.outcome]),[['pi','local','ok']])
    console.log('独立评估与常驻服务一样经由 Pi，并且只记一条本地评估回执。')
  }finally{await core.stop();local.close()}
}
await main()
