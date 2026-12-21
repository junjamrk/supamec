// Each receipt names a fresh local input. Only the product computes routes and dispositions.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { join, sep } from 'node:path'
import { until } from './demo-driver.mjs'

const id = 'commitment-audit'
const sha = text => createHash('sha256').update(text).digest('hex')

export async function ledgerTasks({ api, core, stateDir }) {
  assert.match(core, /^http:\/\/127\.0\.0\.1:\d+$/)
  assert.match(stateDir, /\/supamec-demo-[\w-]+\/state$/)
  let app = (await api('apps')).items.find(a => a.id === id)
  const approval = { digest: app.digest }
  if (!app.installed) app = (await api('apps/' + id + '/install', 'POST', approval)).items.find(a => a.id === id)
  assert(app.enabled && app.active && app.localExecutionAvailable)
  const dir = realpathSync(app.localInputDir)
  assert(dir.startsWith(realpathSync(stateDir) + sep))
  const grant = await api('apps/' + id + '/producer', 'POST', approval)
  assert(grant.id === id && grant.digest === app.digest && !grant.revoked)
  const post = async (action, body) => {
    const response = await fetch(core + '/api/app-events/' + id + '/' + action, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(5000),
      headers: { 'content-type': 'application/json', 'x-mec-producer': grant.token },
      body: JSON.stringify({ protocol: 'supamec.events.v1', ...body }),
    })
    assert.equal(response.status, 200)
    return response.json()
  }
  return async n => {
    assert(Number.isSafeInteger(n) && n > 0)
    const subject = 'report-' + n
    const row = { from: 'session-demo-owner', to: 'colleague', title: 'Report ' + n, dueAt: '2027-01-10T09:00:00Z' }
    const sent = { ...row, id: 'a' + n, revision: 10 + n }
    const waiting = { ...row, id: 'b' + n, revision: 1, from: row.to, to: row.from, title: 'Data ' + n }
    const old = { ...sent, revision: 2, title: 'Old data ' + n }
    const category = 'ledger'
    const input = JSON.stringify({ subject, category, data: { rows: [waiting, sent, old, waiting] } }) + '\n'
    const source = join(dir, subject + '.json')
    writeFileSync(source, input, { flag: 'wx', mode: 0o600 })
    const revision = sha(input)
    const signal = { subject, revision, title: subject, observedAt: new Date().toISOString(), fields: { category } }
    const { eventId } = await post('publish', { signal })
    await until(async () => {
      const current = await post('receipt', { subject, revision })
      assert.equal(current.eventId, eventId)
      if (['pending', 'running'].includes(current.status)) return false
      assert.equal(current.status, 'verified')
      return true
    }, subject, 20000)
    const { progress } = (await api('apps/' + id + '/activity')).items.find(item => item.id === eventId)
    const reference = subject + '.' + revision + '.verified.json'
    const output = readFileSync(join(dir, reference), 'utf8')
    assert.equal(readFileSync(source, 'utf8'), input)
    assert.deepEqual(JSON.parse(output), [{ ...sent, kind: 'commitment' }, { ...waiting, kind: 'waiting_for' }])
    assert.equal(progress.feedback.reference, reference)
    assert.equal(progress.feedback.version, sha(output))
    return { eventId, subject, plan: progress.plan, agents: Object.keys(progress.results).sort(),
      feedback: progress.feedback, replayed: Boolean(progress.replayed) }
  }
}
