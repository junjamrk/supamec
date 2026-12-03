import { accessSync,constants } from 'node:fs'
import { isAbsolute } from 'node:path'
import { z } from 'zod'
import type { Capability,Clock } from '../ports.ts'
import type { DiscoveryWatchBinding } from '../watch/card-source.ts'
import { gitProjectDocument } from '../knowledge/git-document.ts'
import type { ProjectDocument } from '../knowledge/project-document.ts'

const text=z.string().trim().min(1)
export const agreementSchema=z.object({repository:text.refine(isAbsolute),path:text,refspec:text,ref:text,
  heading:text,field:text,signers:z.array(text).min(1)}).strict()
export function signedAgreement(project:string,subject:string,title:string,agreement:z.infer<typeof agreementSchema>) {
  const {signers,...binding}=agreement
  return gitProjectDocument({...binding,project,subject,claimId:project+'/'+title,decisionSigners:()=>signers,canRead:()=>{
    try {accessSync(binding.repository,constants.R_OK|constants.X_OK);return true}catch{return false}
  }})
}
export const sourceEntry=z.object({name:text,version:text,enabled:z.boolean().default(true),settings:z.unknown(),
  projects:z.array(z.object({project:text}).passthrough()).min(1)}).strict()
export interface SourcePackage {
  capability:Capability
  documents:ProjectDocument[]
  bindings:DiscoveryWatchBinding[]
  cardRoutes?: {binding:DiscoveryWatchBinding,roomId:string,authorId:string,origin:string,template:'argus.autofix-mr-card'}[]
  accountKey:string
}
export interface SourceRegistration {
  name:string
  version:string
  install:(settings:unknown,projects:unknown[],owner:string,clock:Clock)=>SourcePackage
}
export function installSources(entries:z.infer<typeof sourceEntry>[],registry:readonly SourceRegistration[],owner:string,clock:Clock){
  const installed=new Map(registry.map(r=>[r.name,r]))
  if(installed.size!==registry.length || new Set(entries.map(e=>e.name)).size!==entries.length)throw Error('Duplicate capability registration')
  return entries.map(entry=>{
    const provider=installed.get(entry.name)
    if(!provider || provider.version!==entry.version)throw Error('Unknown installed capability version')
    const projects=new Set(entry.projects.map(p=>p.project))
    if(projects.size!==entry.projects.length)throw Error('Duplicate capability project')
    const result=provider.install(entry.settings,entry.projects,owner,clock)
    if(!result.accountKey || result.documents.some(d=>!projects.has(d.project)))throw Error('Invalid capability project')
    if(result.capability.descriptor.name!==entry.name)throw Error('Capability identity mismatch')
    for(const b of result.bindings) {
      const descriptor=result.capability.descriptor
      if(!projects.has(b.project) || b.capability!==entry.name || !descriptor.queries.some(q=>q.name===b.query) ||
        !descriptor.evidence?.some(e=>e.entityType===b.entityType) ||
        !descriptor.lookupRoutes?.some(r=>r.platform===b.platform && r.tenant===b.tenant &&
          r.nativeIdPrefix===b.nativeIdPrefix && r.entityType===b.entityType))throw Error('Invalid capability binding')
    }
    if (result.cardRoutes?.some(route=>!result.bindings.includes(route.binding))) throw Error('Unregistered card target')
    return {enabled:entry.enabled,...result}
  })
}
