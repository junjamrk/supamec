import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { createGiteaTransport } from '../../packs/coding/gitea.ts'

// Independent, read-only recheck of the retained local forge. The witness contains no credentials.
test('P3 local Gitea links the real issue, two path-specific comments and the original reviewer approval to the final head',
  { skip: !process.env.SUPAMEC_P3_FORGE }, async () => {
  const origin = new URL(process.env.SUPAMEC_P3_FORGE!)
  assert.equal(origin.hostname,'127.0.0.1')
  const proof = JSON.parse(readFileSync(new URL('../../docs/evidence/p3-evidence-2026-12-10.json',import.meta.url),'utf8')).coding
  const repo = proof.repo
  const authorization = process.env.SUPAMEC_GITEA_AUTHORIZATION!
  const forge = createGiteaTransport({origin:origin.origin,repo,authorization})
  const issue = await forge.readIssue(proof.issue)
  const pull = await forge.getPullRequest(repo,proof.pr)
  assert.equal(issue.title,pull.title)
  assert.equal(pull.headSha,proof.final)
  const path = origin.origin+'/api/v1/repos/'+repo+'/pulls/'+proof.pr
  const read = async (suffix:string) => {
    const response=await fetch(path+suffix,{headers:{Authorization:authorization},redirect:'error',signal:AbortSignal.timeout(10000)})
    assert.equal(response.status,200)
    return response.json()
  }
  assert.ok((await read('')).body.includes('Fixes #'+issue.number))
  const first=await read('/reviews/'+proof.firstReview), second=await read('/reviews/'+proof.finalReview)
  assert.equal(first.state,'REQUEST_CHANGES')
  assert.equal(first.commit_id,proof.first)
  assert.equal(second.state,'APPROVED')
  assert.equal(second.commit_id,pull.headSha)
  assert.equal(first.user.login,proof.reviewer)
  assert.equal(second.user.id,first.user.id)
  const comments=await read('/reviews/'+first.id+'/comments') as Array<{id:number;path:string;line?:number;position?:number}>
  assert.equal(comments.length,2)
  assert.equal(new Set(comments.map(c=>c.path)).size,2)
  for (const c of comments) {
    const anchor=proof.positions.find((p:{comment:number})=>p.comment===c.id)
    assert.ok(anchor)
    assert.equal(c.path,anchor.path)
    assert.equal(c.line ?? c.position,anchor.old)
  }
})
