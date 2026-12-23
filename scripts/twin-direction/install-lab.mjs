import assert from 'node:assert/strict'
import { constants, copyFileSync, existsSync, mkdirSync, readFileSync, realpathSync } from 'node:fs'
import { dirname, join } from 'node:path'

export const install='runtimes/programs/install'
export const find=(response,id='pi')=>response.programs.find(row=>row.id===id)
export function seed(core,id,root=process.argv[2],archive=process.argv[3]){
  // 只预备安装介质。产品必须自己解包、校验和生成启动程序。
  assert.equal(process.env.MEC_NETWORK_DISABLED,'1')
  assert.match(realpathSync(core.stateDir),/^\/private\/tmp\//)
  const cache=join(core.stateDir,'program-cache')
  const copy=(src,rel)=>{
    assert.match(realpathSync(src),/^\/private\/tmp\//)
    const dest=join(cache,rel)
    mkdirSync(dirname(dest),{recursive:true,mode:0o700})
    copyFileSync(src,dest,constants.COPYFILE_FICLONE)
  }
  if(id==='antigravity')return copy(archive,'agy-darwin-'+process.arch+'.tgz')
  const lock=JSON.parse(readFileSync(join(root,id,'package-lock.json'),'utf8'))
  let count=0
  for(const [path,p] of Object.entries(lock.packages)){
    if(!path)continue
    assert.match(p.integrity,/^sha512-/u)
    const hash=Buffer.from(p.integrity.slice(7),'base64').toString('hex')
    const name=join('_cacache/content-v2/sha512',hash.slice(0,2),hash.slice(2,4),hash.slice(4))
    const src=join(root,'cache',name)
    if(p.optional&&!existsSync(src))continue
    copy(src,name)
    count++
  }
  console.log(id,'离线安装包',count)
}
