import { z } from 'zod'
import { CodebaseMR,mrName,mrRoute,mrType,repoSchema } from './codebase-mr.ts'
import { decimalId,tenantId,type MRTransport,type MRQuery } from './codebase-cli.ts'
import { agreementSchema,signedAgreement,type SourcePackage,type SourceRegistration } from './personal-source.ts'
import type { ProjectDocument } from '../knowledge/project-document.ts'
import type { DiscoveryWatchBinding } from '../watch/card-source.ts'

const project=z.object({project:z.string().trim().min(1),repositories:z.array(repoSchema).min(1),
  argusCard:z.object({roomId:decimalId,authorId:decimalId,origin:z.string().refine(value=>{
    try {const url=new URL(value);return url.protocol==='https:' && url.origin===value} catch {return false}
  },'Specify the canonical HTTPS origin')}).strict().optional(),
  review:agreementSchema.optional(),authored:agreementSchema.optional()}).strict().refine(p=>p.review || p.authored,'Specify a signed policy for at least one query')
const settings=z.object({userId:decimalId,tenantId}).strict()
const policies={review:{subject:'mr-review-age',title:'合并请求评审时限',field:'myReview',closed:'reviewClosed'},
  authored:{subject:'mr-authored-age',title:'等待评审跟进时限',field:'waitingForReviewer',closed:'authoredClosed'}}
export function codebaseSource(transport?:MRTransport):SourceRegistration {
  return {name:mrName,version:'1',install(input,scope,owner,clock){
    const config=settings.parse(input),projects=z.array(project).min(1).parse(scope)
    const repositories=projects.flatMap(p=>p.repositories.map(r=>({...r,project:p.project,review:!!p.review,authored:!!p.authored})))
    const capability=new CodebaseMR({...config,repositories,owner},clock,transport)
    const bindings:DiscoveryWatchBinding[]=[],documents:ProjectDocument[]=[]
    const cardRoutes:NonNullable<SourcePackage['cardRoutes']>=[]
    for(const p of projects){
      for(const query of ['review','authored'] as const satisfies readonly MRQuery[]){
        const agreement=p[query],policy=policies[query]
        if(!agreement)continue
        documents.push(signedAgreement(p.project,policy.subject,policy.title,agreement))
        for(const r of p.repositories) {
          const binding:DiscoveryWatchBinding={...mrRoute,project:p.project,query,subject:policy.subject,
            capability:mrName,nativeIdPrefix:r.path+'!',entityType:mrType,projectField:'project',closedField:policy.closed,
            measures:{start:'createdAt',pending:policy.field},predicate:{kind:'elapsed',anchor:'start'},requires:{pending:true}}
          bindings.push(binding)
          if(p.argusCard)cardRoutes.push({...p.argusCard,binding,template:'argus.autofix-mr-card'})
        }
      }
    }
    return {capability,bindings,documents,cardRoutes,accountKey:JSON.stringify([mrName,config.tenantId,config.userId])}
  }}
}
