import { responsibilityId } from './storage/responsibilities.ts'
import type { Store } from './storage/store.ts'
import type { Capabilities } from './capabilities.ts'
import type { Obligation } from './domain.ts'

export class PersonalLedger {
  private store:Store
  private caps:Capabilities
  constructor(store:Store,caps:Capabilities) { this.store=store; this.caps=caps }
  async read(owner:string, now:Date, id?:string) {
    const midnight=new Date(now); midnight.setHours(0,0,0,0)
    const start=midnight.toISOString()
    const rows=this.store.responsibilities.candidates(owner,start,id)
    const groups:{pending_me:Obligation[],waiting_other:Obligation[],done_today:Obligation[],life:Obligation[]}=
      {pending_me:[],waiting_other:[],done_today:[],life:[]}
    let detail:Obligation|undefined, verificationIncomplete=false
    const verify=async (row:typeof rows[number])=>{
      const receipt=this.store.evidence(row.readId)
      if (!receipt || !this.caps.enabled(row.capability))return
      const subject={owner,project:row.project,entityKey:row.entity,entityType:row.type}
      let changed=false
      try {
        const allowed=await this.caps.confirmEvidence(row.capability,subject,receipt,item=>{
          const fact=this.caps.responsibility(row.capability,item)
          if (!fact || responsibilityId(subject,row.capability,row.entity,receipt,fact.policy)!==row.id) return false
          if (fact.revision<row.revision) { verificationIncomplete=true; return false }
          changed=fact.phase!==row.phase || fact.conclusion!==row.data.conclusion || fact.revision!==row.revision
          return true
        })
        if (!allowed) return
        if (changed) {
          const updated=await this.caps.checked(row.entity,row.capability,row.type,subject)
          if (!updated) { verificationIncomplete=true; return }
          const proof=this.store.evidence(updated.id), fact=this.caps.responsibility(row.capability,updated)
          if (!proof || !fact || responsibilityId(subject,row.capability,row.entity,proof,fact.policy)!==row.id || fact.phase==='released')return
          const latest=this.store.responsibilities.candidates(owner,start,row.id)[0]
          if (latest?.readId!==updated.id || latest.phase!==fact.phase) { verificationIncomplete=true; return }
          return latest.data
        }
        const latest=this.store.responsibilities.candidates(owner,start,row.id)[0]
        if (latest?.readId===row.readId) return latest.data
      } catch(error) {
        if (!(error && typeof error==='object' && 'kind' in error &&
            ['not_found','auth_required','auth_missing_scope'].includes(String(error.kind)))) verificationIncomplete=true
      }
    }
    for(let i=0;i<rows.length;i+=3){
      for(const item of await Promise.all(rows.slice(i,i+3).map(verify))){
        if(!item)continue
        if (id) detail=item
        else if(item.category==='life')groups.life.push(item)
        else if(item.state==='done')groups.done_today.push(item)
        else if(item.state==='pending_me' || item.state==='waiting_other')groups[item.state].push(item)
      }
    }
    return {groups,detail,verificationIncomplete}
  }
}
