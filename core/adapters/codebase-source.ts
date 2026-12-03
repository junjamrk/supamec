import { z } from 'zod'
import { CodebaseMR,mrName,mrRoute,mrType,repoSchema } from './codebase-mr.ts'
import { decimalId,tenantId,type MRTransport,type MRQuery } from './codebase-cli.ts'
import { agreementSchema,signedAgreement,type SourceRegistration } from './personal-source.ts'
import type { ProjectDocument } from '../knowledge/project-document.ts'
import type { DiscoveryWatchBinding } from '../watch/card-source.ts'

const project=z.object({project:z.string().trim().min(1),repositories:z.array(repoSchema).min(1),
  review:agreementSchema.optional(),authored:agreementSchema.optional()}).strict().refine(p=>p.review || p.authored,'Specify a signed policy for at least one query')
const settings=z.object({userId:decimalId,tenantId}).strict()
const policies={review:{subject:'mr-review-age',title:'合并请求评审时限',field:'myReview',closed:'reviewClosed'},
  authored:{subject:'mr-authored-age',title:'等待评审跟进时限',field:'waitingForReviewer',closed:'authoredClosed'}}
export function codebaseSource(transport?:MRTransport):SourceRegistration {
  return {name:mrName,version:'1',install(input,scope,owner,clock){
    const config=settings.parse(input),projects=z.array(project).min(1).parse(scope)
    const repositories=projects.flatMap(p=>p.repositories.map(r=>({...r,project:p.project})))
    const capability=new CodebaseMR({...config,repositories,owner},clock,transport)
    const bindings:DiscoveryWatchBinding[]=[],documents:ProjectDocument[]=[]
    for(const p of projects){
      for(const query of ['review','authored'] as const satisfies readonly MRQuery[]){
        const agreement=p[query],policy=policies[query]
        if(!agreement)continue
        documents.push(signedAgreement(p.project,policy.subject,policy.title,agreement))
        for(const r of p.repositories)bindings.push({...mrRoute,project:p.project,query,subject:policy.subject,
          capability:mrName,nativeIdPrefix:r.path+'!',entityType:mrType,projectField:'project',closedField:policy.closed,
          measures:{start:'createdAt',pending:policy.field},predicate:{kind:'elapsed',anchor:'start'},requires:{pending:true}})
      }
    }
    return {capability,bindings,documents,accountKey:JSON.stringify([mrName,config.tenantId,config.userId])}
  }}
}
