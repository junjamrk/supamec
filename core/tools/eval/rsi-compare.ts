// node core/tools/eval/rsi-compare.ts trial.json
// Offline records from an independent evaluator. A=request, B=facts, C=fixed learner,
// D=adaptive learner, E=optional external baseline. Costs include offline work per task.
import { readFileSync } from 'node:fs'
import { z } from 'zod'

const id = z.string().min(1).max(512).refine(s => s.trim() === s)
const time = z.string().datetime({ offset: true })
const modelBudget = { model: id, budget: z.number().positive().finite() }
const run = z.object({
  ...modelBudget, cost: z.number().nonnegative().finite(), passed: z.boolean(), repeatError: z.boolean().optional(),
  executorId: id, verifierId: id, reference: id, version: id,
}).strict()
const observation = { clusterId: id, at: time }
const trial = z.object({
  ...modelBudget, cutoff: time, minimumClusters: z.number().int().min(2).default(30),
  training: z.array(z.object(observation).strict()).min(1),
  tasks: z.array(z.object({
    ...observation, id, group: z.enum(['repeat', 'unseen', 'old']),
    runs: z.object({ A: run, B: run, C: run, D: run, E: run.optional() }).strict(),
  }).strict()).min(1),
}).strict()

export type RsiTrial = z.input<typeof trial>
type Task = RsiTrial['tasks'][number]
type Arm = keyof Task['runs']

function validateTrial(input: z.output<typeof trial>) {
  const cutoff = Date.parse(input.cutoff)
  const training = new Set<string>()
  for (const row of input.training) {
    if (!(Date.parse(row.at) <= cutoff)) throw Error('Training event after cutoff')
    training.add(row.clusterId)
  }
  const tasks = new Set<string>()
  const evidence = new Set<string>()
  const groups = new Map<string,Task['group']>()
  const external = input.tasks[0]!.runs.E !== undefined
  for (const task of input.tasks) {
    if (!(Date.parse(task.at) > cutoff) || training.has(task.clusterId)) throw Error('Training and holdout overlap')
    if (tasks.has(task.id)) throw Error('Repeated task ID')
    if (groups.has(task.clusterId) && groups.get(task.clusterId) !== task.group) throw Error('Cluster spans test groups')
    if ((task.runs.E !== undefined) !== external) throw Error('Missing external comparison')
    tasks.add(task.id)
    groups.set(task.clusterId, task.group)
    const runs = Object.values(task.runs)
    for (const r of runs) {
      if (!r || r.model !== input.model || r.budget !== input.budget || r.cost > input.budget) throw Error('Unmatched model or budget')
      if (r.verifierId !== task.runs.A.verifierId || runs.some(other => other?.executorId === r.verifierId)) {
        throw Error('Independent common verifier required')
      }
      if ((r.repeatError !== undefined) !== (task.group === 'repeat')) throw Error('Repeat labels required only for repeat tasks')
      const key = JSON.stringify([r.reference, r.version])
      if (evidence.has(key)) throw Error('Reused outcome evidence')
      evidence.add(key)
    }
  }
  return external
}

// Equal weight per independent cluster, paired within task. The conservative
// Hoeffding interval for [-1, 1] stays nonzero even if every observed effect agrees.
function paired(tasks: Task[], group: Task['group'], candidate: Arm, control: Arm) {
  const clusters = new Map<string, { sum: number; n: number }>()
  let wins = 0, losses = 0, ties = 0
  for (const task of tasks) {
    if (task.group !== group) continue
    const score = (arm: Arm) => Number(group === 'repeat' ? !task.runs[arm]!.repeatError : task.runs[arm]!.passed)
    const delta = score(candidate) - score(control)
    if (delta > 0) wins++
    else if (delta < 0) losses++
    else ties++
    const cluster = clusters.get(task.clusterId) ?? { sum: 0, n: 0 }
    cluster.sum += delta
    cluster.n++
    clusters.set(task.clusterId, cluster)
  }
  const n = clusters.size
  const counts = { clusters: n, tasks: wins + losses + ties, wins, losses, ties }
  if (!n) return { ...counts, delta: null, ci95: null }
  const delta = [...clusters.values()].reduce((sum, c) => sum + c.sum / c.n, 0) / n
  const radius = Math.sqrt(2 * Math.log(40) / n)
  return { ...counts, delta, ci95: { lower: Math.max(-1, delta - radius), upper: Math.min(1, delta + radius) } }
}

export function compareRsi(raw: unknown) {
  const input = trial.parse(raw)
  const external = validateTrial(input)
  const compare = (candidate: Arm, control: Arm) => {
    const repeatErrorReduction = paired(input.tasks, 'repeat', candidate, control)
    const unseenSuccessGain = paired(input.tasks, 'unseen', candidate, control)
    const oldSuccessGain = paired(input.tasks, 'old', candidate, control)
    const sufficient = [repeatErrorReduction, unseenSuccessGain, oldSuccessGain].every(r => r.clusters >= input.minimumClusters)
    const improved = (r: typeof unseenSuccessGain, min: number) => r.ci95 && r.ci95.lower > 0 && r.delta >= min
    const meetsTarget = sufficient && oldSuccessGain.losses === 0 &&
      improved(unseenSuccessGain, candidate === 'C' ? 0.05 : 0) &&
      (candidate === 'C' ? improved(repeatErrorReduction, 0.10) : (repeatErrorReduction.delta ?? -1) >= 0)
    return { candidate, control, repeatErrorReduction, unseenSuccessGain, oldSuccessGain,
      status: !sufficient ? 'insufficient' : meetsTarget ? 'met' : 'not_met' }
  }
  const arms: Arm[] = external ? ['A','B','C','D','E'] : ['A','B','C','D']
  const costs = Object.fromEntries(arms.map(arm => {
    const total = input.tasks.reduce((sum,t) => sum + t.runs[arm]!.cost, 0)
    const successes = input.tasks.filter(t => t.runs[arm]!.passed).length
    return [arm, { total, successes, costPerSuccess: successes ? total / successes : null }]
  }))
  const memory = compare('B','A')
  const firstOrder = compare('C','B')
  const secondOrder = compare('D','C')
  const baseline = external ? compare('D','E') : null
  const passed = firstOrder.status === 'met' && secondOrder.status === 'met' && (!baseline || baseline.status === 'met')
  return { passed, model: input.model, budget: input.budget, cutoff: input.cutoff, minimumClusters: input.minimumClusters,
    interval: 'Hoeffding, paired cluster means, marginal 95%', costs, memory, firstOrder, secondOrder, baseline }
}

if (import.meta.main) {
  try {
    const filename = process.argv[2]
    if (!filename) throw Error('Usage: node core/tools/eval/rsi-compare.ts trial.json')
    const result = compareRsi(JSON.parse(readFileSync(filename, 'utf8')))
    console.log(JSON.stringify(result, null, 2))
    if (!result.passed) process.exitCode = 1
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 2
  }
}
