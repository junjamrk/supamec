import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { TestContext } from 'node:test'
import { gitProjectDocument } from '../knowledge/git-document.ts'
import type { DocumentAuthority } from '../knowledge/project-document.ts'

export function fixtureDocument(t:TestContext,hours:number,signed=false) {
  const repository=mkdtempSync(join(tmpdir(),'personal-project-'))
  t.after(()=>rmSync(repository,{recursive:true,force:true}))
  const env={...process.env,GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'/dev/null',GIT_AUTHOR_NAME:'Project Decider',
    GIT_AUTHOR_EMAIL:'project@example.test',GIT_COMMITTER_NAME:'Project Decider',GIT_COMMITTER_EMAIL:'project@example.test',
    GIT_AUTHOR_DATE:'2031-02-01T00:00:00Z',GIT_COMMITTER_DATE:'2031-02-01T00:00:00Z'}
  const git=(...args:string[])=>execFileSync('git',['-c','core.hooksPath=/dev/null',...args],{cwd:repository,env,encoding:'utf8'}).trim()
  git('init','-q','-b','project')
  const path='发布约定.md', file=join(repository,path)
  const known=new Map<string,DocumentAuthority>()
  let signingKey='',publicKeys:string[]=[]
  if (signed) {
    const dir=mkdtempSync(join(tmpdir(),'test-project-signer-'))
    t.after(()=>rmSync(dir,{recursive:true,force:true}))
    signingKey=join(dir,'synthetic')
    execFileSync('/usr/bin/ssh-keygen',['-q','-t','ed25519','-N','','-f',signingKey],{stdio:'ignore'})
    publicKeys=[readFileSync(signingKey+'.pub','utf8').trim().split(/\s+/).slice(0,2).join(' ')]
  }
  let allowed=true
  const save=(authority:DocumentAuthority)=>{
    git('add','-A')
    if (signed && authority==='project_decider') {
      git('-c','gpg.format=ssh','-c','user.signingkey='+signingKey,'commit','-S','-qm','Selected project document')
    } else { git('commit','-qm','Selected project document') }
    const version=git('rev-parse','HEAD')
    known.set(version,authority)
    return version
  }
  const commit=(text:string|null,authority:DocumentAuthority='project_decider')=>{
    if (text===null) rmSync(file)
    else writeFileSync(file,text)
    return save(authority)
  }
  const unrelated=()=>{ writeFileSync(join(repository,'other.md'),'Other workflow'); return save('project_decider') }
  const contents=(n:number)=>['# 发布手册','','## 灰度观察','','- 观察期：'+n+' 小时','','## 其他事项','仅供其他流程使用。',''].join('\n')
  const version=commit(contents(hours))
  const atVersion=(refspec:string)=>gitProjectDocument({repository,path,refspec,claimId:'灰度观察期',project:'发布 A',
    subject:'rollout-period',ref:'release-handbook/'+path,heading:'灰度观察',field:'观察期',
    ...(signed?{decisionSigners:()=>publicKeys}:{authority:(hash:string)=>known.get(hash) ?? 'inferred'}),canRead:()=>allowed})
  return {source:atVersion('refs/heads/project'),repository,publicKeys,atVersion,version,file,contents,commit,unrelated,grant:(v:boolean)=>{allowed=v},git,attest:(v:string,a:DocumentAuthority)=>known.set(v,a),
    removeSigners:()=>{publicKeys=[]}}
}
