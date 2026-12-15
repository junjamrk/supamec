import { execFile, spawnSync } from 'node:child_process'
import { accessSync, constants, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { promisify } from 'node:util'
import { z } from 'zod'
import type { DocumentAuthority, ProjectDocument } from './project-document.ts'

const execute=promisify(execFile)
const objectId=/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/
const maxBytes=1024*1024

type GitDocumentOptions = Omit<ProjectDocument,'read'|'isDecisionVersion'|'sourceKey'> & {
  repository:string
  path:string
  /** A full local branch ref or immutable commit. The working tree is never read. */
  refspec:string
} & ({authority(commit:string):DocumentAuthority,decisionSigners?:never} |
  {authority?:never,decisionSigners():readonly string[]})

export function gitProjectDocument(options:GitDocumentOptions):ProjectDocument {
  const {repository,path,refspec,authority:attestedRole,decisionSigners,...binding}=options
  if (!isAbsolute(repository) || !path || path.includes('\0') || path.split('/').some(p=>p==='' || p==='.' || p==='..'))
    throw Error('Expected an absolute repository and a relative Git document path')
  if (!objectId.test(refspec) && !/^refs\/heads\/[a-zA-Z0-9_./-]+$/.test(refspec)) throw Error('Expected an immutable commit or local branch')
  const inherited=Object.fromEntries(Object.entries(process.env).filter(([key])=>!key.startsWith('GIT_')))
  const env={...inherited,GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'/dev/null',GIT_OPTIONAL_LOCKS:'0',GIT_NO_LAZY_FETCH:'1',GIT_TERMINAL_PROMPT:'0'}
  const base=['--no-replace-objects','--literal-pathspecs','-C',repository,'-c','log.showSignature=false','-c','protocol.allow=never']
  async function git(...args:string[]) {
    const result=await execute('git',[...base,...args],{encoding:'buffer',maxBuffer:maxBytes+4096,timeout:10_000,env})
    return result.stdout
  }
  let previousKeys=''
  const signatures=new Map<string,DocumentAuthority>()
  function authority(version:string):DocumentAuthority {
    if (attestedRole) return attestedRole(version)
    const keys=[...new Set(decisionSigners!())].sort()
    if (!keys.length) return 'inferred'
    if (keys.length>256 || keys.some(key=>key.length>16384 || !/^(?:ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp(?:256|384|521)) [A-Za-z0-9+/]+={0,2}$/.test(key)))
      throw Error('Invalid project decision public key')
    const list=keys.map(key=>'project-decider namespaces="git" '+key+'\n').join('')
    if (list!==previousKeys || signatures.size>=1024) { signatures.clear(); previousKeys=list }
    const cached=signatures.get(version)
    if (cached) return cached
    if (!objectId.test(version)) return 'inferred'
    const dir=mkdtempSync(join(tmpdir(),'aiu-document-trust-'))
    try {
      const signers=join(dir,'allowed_signers')
      writeFileSync(signers,list,{mode:0o600})
      const result=spawnSync('git',[...base,'-c','gpg.minTrustLevel=fully','-c','gpg.program=/usr/bin/false',
        '-c','gpg.openpgp.program=/usr/bin/false','-c','gpg.x509.program=/usr/bin/false','-c','gpg.ssh.program=/usr/bin/ssh-keygen',
        '-c','gpg.ssh.allowedSignersFile='+signers,'verify-commit',version],{env,stdio:'ignore',timeout:3000})
      if (result.error || result.signal) throw Error('Could not verify project document signature')
      const role=result.status===0?'project_decider':'inferred'
      signatures.set(version,role)
      return role
    } finally { rmSync(dir,{recursive:true,force:true}) }
  }
  return {...binding,sourceKey:JSON.stringify(['git',repository,path]),isDecisionVersion:version=>authority(version)==='project_decider',
    async *read(previous) {
    if (!binding.canRead()) return
    if (!objectId.test(refspec)) await git('check-ref-format',refspec)
    const tip=(await git('rev-parse','--verify',refspec+'^{commit}')).toString().trim()
    if (!objectId.test(tip)) throw Error('Invalid document commit')
    const latest=(await git('log','-1','--first-parent','--format=%H',tip,'--',path)).toString().trim()
    if (!latest && !previous) return
    if (!objectId.test(latest)) throw Error('Missing project document lineage')
    const trust=authority(latest)
    if (previous?.version===latest && previous.authority===trust) return
    let versions=[latest]
    if (previous && previous.version!==latest) {
      if (!objectId.test(previous.version)) throw Error('Invalid prior Git document commit')
      await git('merge-base','--is-ancestor',previous.version,latest)
      const distance=(await git('rev-list','--first-parent','--count',previous.version+'..'+latest)).toString().trim()
      if (!/^\d+$/.test(distance) || (await git('rev-parse','--verify',latest+'~'+distance)).toString().trim()!==previous.version)
        throw Error('Selected document left its first-parent lineage')
      versions=(await git('log','--reverse','--first-parent','--format=%H',previous.version+'..'+latest,'--',path)).toString().trim().split('\n')
    }
    if (versions.at(-1)!==latest || !versions.every(v=>objectId.test(v))) throw Error('Incomplete Git document history')
    for (const version of versions) {
      if (!binding.canRead()) return
      const entry=await git('ls-tree','-z',version,'--',path)
      if (version===latest && latest!==tip && !entry.equals(await git('ls-tree','-z',tip,'--',path)))
        throw Error('Document lineage does not identify current content')
      const validFrom=Date.parse((await git('show','-s','--format=%cI',version)).toString().trim())
      const meta={version,authority:authority(version),validFrom}
      if (!entry.length) { yield {...meta,markdown:null}; continue }
      const header=entry.subarray(0,entry.indexOf(9)).toString()
      const id=/^100(?:644|755) blob ([0-9a-f]+)$/.exec(header)?.[1]
      if (!id || !objectId.test(id)) throw Error('Expected a regular Git document')
      const bytes=Number((await git('cat-file','-s',id)).toString().trim())
      if (!Number.isSafeInteger(bytes) || bytes<0 || bytes>maxBytes) throw Error('Project document exceeds size limit')
      const markdown=new TextDecoder('utf-8',{fatal:true}).decode(await git('cat-file','blob',id))
      if (markdown.includes('\0')) throw Error('Expected UTF-8 Markdown')
      yield {...meta,markdown}
    }
  }}
}

const agreementText = z.string().trim().min(1)
export const agreementSchema = z.object({
  repository: agreementText.refine(isAbsolute),
  path: agreementText,
  refspec: agreementText,
  ref: agreementText,
  heading: agreementText,
  field: agreementText,
  signers: z.array(agreementText).min(1),
}).strict()

export function signedAgreement(
  project: string,
  subject: string,
  title: string,
  agreement: z.infer<typeof agreementSchema>,
): ProjectDocument {
  const { signers, ...binding } = agreement
  return gitProjectDocument({
    ...binding,
    project,
    subject,
    claimId: `${project}/${title}`,
    decisionSigners: () => signers,
    canRead: () => {
      try {
        accessSync(binding.repository, constants.R_OK | constants.X_OK)
        return true
      } catch {
        return false
      }
    },
  })
}
