import { spawn, spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ReadBuffer, serializeMessage } from '@modelcontextprotocol/sdk/shared/stdio.js'
import {
  InitializeResultSchema, isJSONRPCResultResponse, LATEST_PROTOCOL_VERSION, ListToolsResultSchema,
} from '@modelcontextprotocol/sdk/types.js'
import { buildMcpStdioSpawnSpec, type McpStdioSpawnSpec } from '../mcp/client-hub/sandbox-spawn.ts'
import { approvedAdapter } from './app-distribution.ts'

const maxOutput = 32 * 1024
const timeout = 4_000

// This is a detached developer check. No inherited proxy, vault, token, workspace,
// or tool authority, even for a signed adapter. Never fall back to an unwrapped launch.
async function isolated<T>(prepare: (cwd: string) => string[], run: (spec: McpStdioSpawnSpec) => Promise<T>) {
  if (!['darwin','linux'].includes(process.platform)) throw new Error('Unsupported MCP sandbox')
  const dir = realpathSync(mkdtempSync(join(tmpdir(),'app-check-')))
  const cwd = join(dir,'work')
  let spec: McpStdioSpawnSpec | undefined
  try {
    mkdirSync(cwd,{mode:0o700})
    spec = buildMcpStdioSpawnSpec({
      id:'app-check', transport:'stdio', command:process.execPath, args:prepare(cwd), cwd, env:{},
      sandbox:'seatbelt', readOnly:true, allowNetwork:false, allowedDomains:[], enabled:true,
      sensitivityCeiling:'normal', replay:'unsafe', requiresApproval:true, toolOverrides:{},
    }, {baseEnv:{PATH:'/usr/bin:/bin',HOME:cwd}})
    if (!['/usr/bin/sandbox-exec','/usr/bin/bwrap','/bin/bwrap'].includes(spec.command)) {
      throw new Error('Expected OS sandbox')
    }
    return await run(spec)
  } finally {
    for (const path of [dir,...(spec?.cleanupDirs ?? [])]) rmSync(path,{recursive:true,force:true})
  }
}

export async function checkAppSandbox() {
  const listener = createServer(socket=>socket.destroy())
  try {
    listener.listen(0,'127.0.0.1')
    await once(listener,'listening')
    const address = listener.address()
    if (!address || typeof address === 'string') throw new Error('Expected local canary address')
    const nonce = randomUUID()
    return await isolated(cwd=>{
      writeFileSync(join(cwd,'allowed'),nonce)
      mkdirSync(join(cwd,'../private-brain'))
      writeFileSync(join(cwd,'../private-brain/secret'),randomUUID())
      return ['-e',`
        const fs = require('node:fs')
        function code(fn) { try { fn(); return 'allowed' } catch(e) { return e.code } }
        const result = {
          read: fs.readFileSync('allowed','utf8'),
          secret: code(()=>fs.readFileSync('../private-brain/secret')),
          write: code(()=>fs.writeFileSync('forbidden','test')),
        }
        const sock = require('node:net').connect(${address.port},'127.0.0.1')
        sock.once('connect',()=>process.exit(2))
        sock.once('error',e=>console.log(JSON.stringify({...result,network:e.code})))
      `]
    }, async spec=>{
      const probe = spawnSync(spec.command,spec.args,{
        cwd:spec.cwd, env:spec.env, timeout, maxBuffer:maxOutput, killSignal:'SIGKILL', encoding:'utf8', stdio:['ignore','pipe','pipe'],
      })
      if (probe.status !== 0) throw new Error('MCP sandbox canary did not complete')
      const result = JSON.parse(probe.stdout)
      const linux = process.platform === 'linux'
      const deny = ['EPERM','EACCES']
      if (result.read !== nonce || ![...deny,...(linux ? ['ENOENT'] : [])].includes(result.secret)
        || ![...deny,'EROFS'].includes(result.write) || existsSync(join(spec.cwd,'forbidden'))
        || ![...deny,...(linux ? ['ENETUNREACH','ECONNREFUSED'] : [])].includes(result.network)) {
        throw new Error('MCP sandbox failed isolation canary')
      }
      return {sandbox:linux ? 'bwrap' : 'seatbelt', allowedRead:true, privateReadDenied:true,
        workspaceWriteDenied:true, networkDenied:true}
    })
  } finally { listener.close() }
}

// Limit both streams and wall-clock time across the whole MCP handshake.
// Parse SDK schemas and expose only a short list of tool names. Never call tools.
function listTools(spec: McpStdioSpawnSpec) {
  return new Promise<string[]>((resolve,reject)=>{
    const child = spawn(spec.command,spec.args,{cwd:spec.cwd, env:spec.env, stdio:'pipe'})
    const input = new ReadBuffer({maxBufferSize:maxOutput})
    let received = 0, step = 1
    const finish = (tools?:string[]) => {
      if (!step) return
      step = 0
      clearTimeout(timer)
      child.kill('SIGKILL')
      if (tools) resolve(tools)
      else reject(new Error('MCP adapter handshake failed or exceeded budget'))
    }
    const timer = setTimeout(()=>finish(),timeout)
    child.once('error',()=>finish())
    child.once('close',()=>finish())
    child.stdin.on('error',()=>finish())
    child.stderr.on('data',(chunk:Buffer)=>{ if ((received+=chunk.length)>maxOutput) finish() })
    child.stdout.on('data',(chunk:Buffer)=>{
      if (!step || (received+=chunk.length)>maxOutput) return finish()
      try {
        input.append(chunk)
        const reply = input.readMessage()
        if (!reply) return
        if (!isJSONRPCResultResponse(reply) || reply.id !== step || input.readMessage()) return finish()
        if (step===1) {
          const init = InitializeResultSchema.parse(reply.result)
          if (init.protocolVersion !== LATEST_PROTOCOL_VERSION || !init.capabilities.tools) return finish()
          step++
          child.stdin.write(serializeMessage({jsonrpc:'2.0',method:'notifications/initialized'}))
          child.stdin.write(serializeMessage({jsonrpc:'2.0',id:step,method:'tools/list'}))
        } else {
          const {tools,nextCursor} = ListToolsResultSchema.parse(reply.result)
          const names = tools.map(t=>t.name)
          if (nextCursor || !names.length || names.length>32 || new Set(names).size !== names.length ||
            names.some(n=>!/^[A-Za-z0-9_.-]{1,64}$/u.test(n))) return finish()
          finish(names)
        }
      } catch { finish() }
    })
    child.stdin.write(serializeMessage({jsonrpc:'2.0',id:1,method:'initialize',params:{
      protocolVersion:LATEST_PROTOCOL_VERSION, capabilities:{}, clientInfo:{name:'app-check',version:'1'},
    }}))
  })
}

export async function checkAdapter(path: string, publicPath: string, approvedDigest: string) {
  const bytes = approvedAdapter(path,publicPath,approvedDigest)
  const canary = await checkAppSandbox()
  const tools = await isolated(cwd=>{
    const file = join(cwd,'adapter.mjs')
    writeFileSync(file,bytes,{mode:0o600,flag:'wx'})
    return ['--permission','--allow-fs-read='+file,'--no-addons','--max-old-space-size=32',file]
  },listTools)
  return {...canary, digest:approvedDigest, tools}
}
