import assert from 'node:assert/strict'
import { test } from 'node:test'
import { compareRsi, type RsiTrial } from '../tools/eval/rsi-compare.ts'

function fixture(count = 2): RsiTrial {
  const shared = {model:'frozen-model',budget:10}
  const tasks: RsiTrial['tasks'] = []
  for (const group of ['repeat','unseen','old'] as const) {
    for (let i=0; i<count; i++) {
      const id = group + i
      const run = (arm: string, success: boolean) => ({
        ...shared, passed: group === 'old' || success, cost:1,
        ...(group === 'repeat' ? { repeatError: !success } : {}),
        verifierId:'frozen-evaluator', executorId:arm, reference:id+'/'+arm, version:'1',
      })
      tasks.push({ id, clusterId:id, group, at:'2026-02-01T00:00:00Z',
        runs:{ A:run('A',false), B:run('B',false), C:run('C',i%2===0), D:run('D',true) } })
    }
  }
  return { ...shared, cutoff:'2026-01-30T00:00:00Z', training:[{clusterId:'train',at:'2026-01-01T00:00:00Z'}], tasks }
}

test('reported gains have separate estimands and cannot pass on tiny samples or duplicated clusters', () => {
  const input = fixture(4)
  input.tasks[1]!.clusterId = input.tasks[0]!.clusterId
  // A distinct failure is not automatically a repeat of the corrected error.
  input.tasks[0]!.runs.B.repeatError = false
  const result = compareRsi(input)
  assert.equal(result.passed,false)
  assert.equal(result.firstOrder.status,'insufficient')
  assert.equal(result.firstOrder.repeatErrorReduction.clusters,3)
  assert.equal(result.firstOrder.repeatErrorReduction.delta,1/3)
  assert.equal(result.firstOrder.unseenSuccessGain.delta,0.5)
  assert.equal(result.secondOrder.unseenSuccessGain.delta,0.5)
  assert.equal(result.baseline,null)
  assert.equal(compareRsi({...input,tasks:input.tasks.filter(t => t.group!=='old')}).secondOrder.oldSuccessGain.delta,null)
})

test('paired score distinguishes an external comparison and blocks individual old-task regressions', () => {
  const input = fixture(64)
  const internal = compareRsi(input)
  assert.equal(internal.passed,true)
  assert.equal(internal.firstOrder.status,'met')
  assert.ok(internal.secondOrder.unseenSuccessGain.ci95!.lower>0)
  for (const task of input.tasks) {
    task.runs.E = {...task.runs.D,executorId:'E',reference:task.id+'/E'}
  }
  const matched = compareRsi(input)
  assert.equal(matched.passed,false)
  assert.equal(matched.baseline?.unseenSuccessGain.delta,0)
  input.tasks.at(-1)!.runs.D.passed=false
  const regression = compareRsi(input)
  assert.equal(regression.secondOrder.oldSuccessGain.losses,1)
  assert.equal(regression.secondOrder.status,'not_met')
})

test('rejects temporal leaks, unpaired or over-budget runs, missing labels and non-independent evidence', () => {
  const invalid = (change: (row:RsiTrial['tasks'][number])=>void) => {
    const input = fixture()
    change(input.tasks[0]!)
    assert.throws(() => compareRsi(input))
  }
  invalid(t=>{ t.at='2026-01-30T00:00:00Z' })
  invalid(t=>{ t.clusterId='train' })
  invalid(t=>{ t.clusterId='old0' })
  invalid(t=>{ t.id='repeat1' })
  invalid(t=>{ t.runs.C.cost=11 })
  invalid(t=>{ t.runs.B.model='different' })
  invalid(t=>{ t.runs.D.budget=12 })
  invalid(t=>{ t.runs.B.verifierId=t.runs.A.executorId })
  invalid(t=>{ t.runs.A.version='' })
  invalid(t=>{ t.runs.C.reference=t.runs.A.reference })
  invalid(t=>{ delete t.runs.D.repeatError })
  invalid(t=>{ delete (t.runs as Partial<typeof t.runs>).A })
  invalid(t=>{ t.runs.E={...t.runs.B,reference:'extra'} })
})
