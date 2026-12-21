// Owner-initiated only. Use the existing local Web proxy. No credential input or file access.
import { parseArgs } from 'node:util'

export async function measure({ web, use, run, offset=0, progress }) {
  if (!/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/u.test(web) || Number(new URL(web).port)>65535) {
    throw Error('Expected the local Web address, for example http://127.0.0.1:5178')
  }
  if (!['reading','shadow'].includes(use)) throw Error('--reader must be reading or shadow')
  if (!Number.isSafeInteger(offset) || offset < 0 || (offset && !run)) throw Error('Check --run and --offset')
  let completed=offset
  for (;;) {
    const response=await fetch(web+'/core/api/models/reading/measure', {
      method:'POST', redirect:'error', headers:{'content-type':'application/json', origin:web},
      body:JSON.stringify({use,run,offset:completed}),signal:AbortSignal.timeout(45000),
    })
    if (!response.ok) throw Error('Measurement unavailable ('+response.status+'). Check the Web address and selected reader.')
    const result=await response.json()
    if (run && result.run!==run) throw Error('Measurement changed')
    progress?.(result)
    if (result.unavailable || result.completed===result.total) return result
    if (!Number.isSafeInteger(result.completed) || result.completed<=completed) throw Error('Measurement did not advance')
    completed=result.completed
    run=result.run
  }
}
if (import.meta.main) {
  const { values }=parseArgs({ options:{
    web:{type:'string',default:'http://127.0.0.1:5178'}, reader:{type:'string'},
    run:{type:'string'}, offset:{type:'string'}, help:{type:'boolean'},
  } })
  if (!values.reader || values.help) {
    console.log('node scripts/connect-reading/measure.mjs --reader reading|shadow [--web http://127.0.0.1:5178] [--run ID --offset N]')
    console.log('Runs 400 labelled fictional messages, 16 model calls. Uses your selected provider or CLI subscription and can cost tokens.')
  } else {
    const {web,reader:use,run}=values
    const result=await measure({web,use,run,offset:Number(values.offset??0),progress:({completed,total,run})=>{
      console.error(completed+'/'+total+'  --run '+run+' --offset '+completed)
    }})
    if (result.unavailable) {
      console.error('Waiting for '+result.unavailable+'. Resume with the latest --run and --offset.')
      process.exitCode=2
    } else {
      console.table(result.scores.map(({language,kind,positives,truePositives,falsePositives,recall,precision,accuracy,pass})=>
        ({language,kind,positives,truePositives,falsePositives,recall,precision,accuracy,pass})))
      console.log('This is a benchmark. Promotion separately requires paired results on actual traffic.')
    }
  }
}
