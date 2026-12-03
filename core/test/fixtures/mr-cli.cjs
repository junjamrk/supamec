#!/usr/bin/env node
// Synthetic bytedcli process for the production host's executable boundary.
const args=process.argv.slice(2)
if(JSON.stringify(args.splice(0,3))!==JSON.stringify(['--no-auto-upgrade','--json','codebase']))process.exit(64)
const repo={id:'101',path:'demo/work'}
const user={Id:'10',TenantId:'0',Type:'personal',Status:'active'}
const mr={Id:'1234',Number:17,TargetRepoId:repo.id,Status:'open',CreatedBy:{Id:'20'},
  CreatedAt:'2031-03-01T00:00:00Z',UpdatedAt:'2031-03-01T00:00:00Z'}
const replies=[
  [['user','get'],{User:user}],
  [['search','mr','--repo-path',repo.path,'--reviewer','@me','--status','open','--page-size','100'],{merge_requests:[mr]}],
  [['mr','get','-R',repo.path,'17'],{repository:repo,merge_request:mr}],
  [['mr','reviewer','list','--repo-id',repo.id,'--mr-id',mr.Id,'--with-pending-effective-approver','true'],
    {repository:{path:null,id:repo.id},reviewers:[{Id:user.Id,User:{Id:user.Id},System:false,PendingEffectiveApprover:true}]}],
]
const response=replies.find(([expected])=>JSON.stringify(expected)===JSON.stringify(args))
if(!response)process.exit(64)
process.stdout.write(JSON.stringify({status:'success',data:response[1]}))
