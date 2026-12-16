import { execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { z } from 'zod'
import { approvalCLI } from '../../adapters/approval-cli.ts'
import { approvalEngine } from '../approvals.ts'

const [gallery,profile,report] = process.argv.slice(2)
if (!gallery || !profile || !report || process.argv.length!==5) {
  console.error('Usage: node core/tools/eval/supamec-account.ts GALLERY_EXECUTABLE PROFILE REPORT.json')
  process.exit(64)
}
const directory=mkdtempSync(join(tmpdir(),'supamec-read-check-'))
let engine:ReturnType<typeof approvalEngine>|undefined
try {
  const identity=z.object({appId:z.string().min(1),identities:z.object({user:z.object({available:z.literal(true),openId:z.string().min(1)})})})
    .parse(await approvalCLI(profile)({kind:'status'}))
  const token=randomBytes(32).toString('hex')
  engine=approvalEngine({profile,tenant:'account-evaluation',owner:'current',appId:identity.appId,openId:identity.identities.user.openId,
    port:0,stateDirectory:directory,accountChats:true,accountChatPageSize:1},token)
  const url=await engine.start()
  const {stdout}=await promisify(execFile)(resolve(gallery),[directory,'--account-contract',url],
    {env:{...process.env,SUPAMEC_FIXTURE_TOKEN:token},timeout:55_000,maxBuffer:16_384})
  if (!stdout.includes('PASS · pinned account, native room and nonempty authorized history')) throw Error('Unverified history')
  const result={passed:true,entry:'CoreHostWorkspace',source:'lark-cli user',configuredPageSize:1,
    nativeRoom:true,nonemptyHistory:true,realWindowDisplayed:false,realContentCaptured:false,externalWrites:0}
  writeFileSync(report,JSON.stringify(result,null,2)+'\n',{mode:0o600})
  console.log('PASS · native account read; report contains no chat IDs, titles or messages')
} catch {
  console.error('Account read check did not pass. Check the selected profile, chat read permissions and gallery executable.')
  process.exitCode=1
} finally {
  try { await engine?.stop() } finally { rmSync(directory,{recursive:true,force:true}) }
}
