// 在临时目录生成新的本地见证。历史用例、仓库和原有证据文件保持原样。
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { startGiteaServer } from '../live-9plus/infra.mjs'

assert.equal(process.env.MEC_NETWORK_DISABLED, '1')
async function checkReview() {
  const dir = mkdtempSync(join(tmpdir(), 'g20-forge-'))
  process.env.GIT_CONFIG_GLOBAL = join(dir, 'gitconfig')
  let server
  try {
    server = await startGiteaServer(dir, resolve(process.argv[2]))
    const { api, origin, ownerUser, reviewerUser: reviewer } = server
    assert.equal(new URL(origin).hostname, '127.0.0.1')
    console.log('全新回环仓库，版本', server.version)
    const name = 'local-review'
    const repo = ownerUser + '/' + name
    const path = '/repos/' + repo
    const post = (url, body, auth) => api(path + url, { method: 'POST', body, auth })
    const title = '检查两个文件的标题'
    const branch = 'local-change'
    await api('/user/repos', { method: 'POST', body: { name, auto_init: true, default_branch: 'main' } })
    await api(path + '/collaborators/' + reviewer, { method: 'PUT', body: { permission: 'write' } })
    const issue = await post('/issues', { title })
    await post('/branches', { new_branch_name: branch, old_branch_name: 'main' })
    const files = ['one.txt', 'two.txt']
    async function change(text, operation) {
      const edits = files.map(file => ({
        operation, path: file, content: Buffer.from(file + '\n' + text + '\n').toString('base64'),
      }))
      if (operation === 'update') {
        for (const edit of edits) edit.sha = (await api(path + '/contents/' + edit.path + '?ref=' + branch)).sha
      }
      const result = await post('/contents', { branch, files: edits, message: text })
      return result.commit.sha
    }
    const first = await change('待补标题', 'create')
    const pull = await post('/pulls', { title, head: branch, base: 'main', body: 'Fixes #' + issue.number })
    assert.equal(pull.head.sha, first)
    const route = '/pulls/' + pull.number + '/reviews'
    const notes = files.map(file => ({ path: file, new_position: 2, body: '请补上标题' }))
    const initial = await post(route, {
      event: 'REQUEST_CHANGES', commit_id: first, body: '两处需要修改', comments: notes,
    }, reviewer)
    assert.equal(initial.state, 'REQUEST_CHANGES')
    const comments = await api(path + route + '/' + initial.id + '/comments')
    assert.equal(comments.length, 2)
    const positions = notes.map(note => ({
      comment: comments.find(c => c.path === note.path).id, path: note.path, old: note.new_position,
    }))
    const final = await change('周报', 'update')
    assert.notEqual(first, final)
    const approval = await post(route, { event: 'APPROVED', commit_id: final, body: '已核对两处' }, reviewer)
    assert.equal(approval.state, 'APPROVED')
    const coding = { repo, reviewer, first, final, issue: issue.number, pr: pull.number, firstReview: initial.id,
      finalReview: approval.id, positions }
    console.log('本次合成见证', JSON.stringify(coding))

    const test = 'core/test/p3-gitea-review.test.ts'
    mkdirSync(join(dir, 'core/test'), { recursive: true })
    mkdirSync(join(dir, 'docs/evidence'), { recursive: true })
    for (const item of ['package.json', 'packs', 'node_modules']) symlinkSync(resolve(item), join(dir, item))
    copyFileSync(test, join(dir, test))
    writeFileSync(join(dir, 'docs/evidence/p3-evidence-2026-12-10.json'), JSON.stringify({ coding }))
    const run = spawnSync(process.execPath, ['--test', '--test-reporter=spec', test], {
      cwd: dir, stdio: 'inherit', timeout: 60_000, env: {
        ...process.env, SUPAMEC_P3_FORGE: origin, SUPAMEC_GITEA_AUTHORIZATION: server.ownerAuthHeader,
      },
    })
    assert.equal(run.status, 0, run.error?.message)
  } finally {
    await server?.stop()
    rmSync(dir, { recursive: true, force: true })
  }
}

await checkReview()
