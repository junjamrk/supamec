import assert from 'node:assert/strict'
import { ChildProcess } from 'node:child_process'
import { realpathSync } from 'node:fs'
import { dirname } from 'node:path'

// macOS 拒绝嵌套两个有约束的 sandbox-exec。保留产品的完整命令，在同一份策略末尾加上测试限制。
export function guardCli(prefix,port){
  assert.equal(process.env.MEC_NETWORK_DISABLED,'1')
  assert.match(realpathSync(process.env.HOME),/^\/private\/tmp\//)
  assert.match(prefix,/^\/private\/tmp\//)
  const extra=[
    '(deny network*)',
    ...(port?['(allow network-outbound (remote tcp "localhost:'+Number(port)+'"))']:[]),
    '(deny file-read* file-write* (subpath "/Users"))',
    '(deny mach-lookup (global-name "com.apple.securityd.xpc") (global-name "com.apple.SecurityServer") (global-name "com.apple.securityd"))',
  ].join('\n')
  const spawn=ChildProcess.prototype.spawn
  const wrapped=[]
  ChildProcess.prototype.spawn=function(options){
    const args=options.args.slice()
    assert(!options.file.startsWith(prefix),'实际程序不允许直接在沙箱外启动')
    const i=args.indexOf('-p')
    if(options.file==='/usr/bin/sandbox-exec'&&i>0&&args[i+2]?.startsWith(prefix)){
      assert.match(args[i+1],/deny file-write\*/u)
      args[i+1]+='\n'+extra
      if(args[i+2].endsWith('-acp')){
        const node=dirname(dirname(realpathSync(process.execPath)))
        args[i+1]+='(allow file-read* (subpath '+JSON.stringify(node)+'))'
        for(let p=dirname(node);p!=='/';p=dirname(p))args[i+1]+='(allow file-read-metadata (literal '+JSON.stringify(p)+'))'
      }
      wrapped.push(args[i+2])
      return spawn.call(this,{...options,args})
    }
    return spawn.call(this,options)
  }
  return {wrapped}
}
