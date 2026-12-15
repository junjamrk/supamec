import {
  generateAppKeys, packApp, publishApp, rollbackApp, syncApp, verifyAppRelease,
} from '../core/extensions/app-distribution.ts'
import { checkAdapter, checkAppSandbox } from '../core/extensions/app-sandbox.ts'

const commands = {
  keygen: ['<prefix>',generateAppKeys],
  pack: ['<manifest.json> <prefix.key> <release.json>',packApp],
  publish: ['<manifest.json> <prefix.key> <local-repository>',publishApp],
  verify: ['<release.json|https://...> <prefix.pub>',verifyAppRelease],
  sync: ['<state-dir> <release.json|https://...> <prefix.pub> [app-id]',syncApp],
  rollback: ['<state-dir> <app-id> <version> <prefix.pub>',rollbackApp],
  'sandbox-check': ['',checkAppSandbox],
  'pack-adapter': ['<adapter.mjs> <prefix.key> <release.json>',(...args)=>packApp(...args,'mcp-check')],
  'check-adapter': ['<release.json> <prefix.pub> <approved-sha256>',checkAdapter],
}

const [verb,...args] = process.argv.slice(2)
const entry = Object.hasOwn(commands,verb) && commands[verb]
const count = entry && entry[0].split(' ').filter(Boolean).length
if (!entry || (args.length !== count && !(verb==='sync' && args.length===3)) || args.some(a=>!a.trim())) {
  console.log('node scripts/app-distribution.mjs <command>\n'+
    Object.entries(commands).map(([name,[usage]])=>'  '+name+' '+usage).join('\n')+
    '\nHTTPS sync requires app-id. Only an owner can approve staged apps in the market.')
  if (verb && verb !== '--help') process.exitCode = 1
} else {
  try {
    console.log(JSON.stringify(await entry[1](...args)))
  } catch (error) {
    const detail = ['ZodError','SyntaxError'].includes(error.name) ? 'Invalid release format' : error.message
    console.error(JSON.stringify({error:detail}))
    process.exitCode = 1
  }
}
