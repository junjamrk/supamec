import { mkdirSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { createModelRouter } from '../../model/router.ts'
import { compatReportPath, loadCompatCases } from '../../model/compat/cases.ts'
import { runCompatSuite } from '../../model/compat/run.ts'

/**
 * Replays captured production prompts against a candidate model and writes its tier.
 *
 *   node core/tools/eval/model-compat.ts --model openrouter/qwen3-coder [--state ~/.supamec] [--limit 200]
 *
 * The report lands in <state>/model-compat/reports/<model>.json; Core reads it to run a degraded
 * model in lite mode and to refuse an unsupported one for autonomous work.
 */
const { values } = parseArgs({
  options: {
    model: { type: 'string' },
    state: { type: 'string', default: process.env.SUPAMEC_STATE_DIR ?? join(homedir(), '.supamec') },
    limit: { type: 'string', default: '200' },
    purpose: { type: 'string' },
  },
})
if (!values.model) {
  console.error('Usage: model-compat --model <provider/model> [--state dir] [--limit n] [--purpose classify|chief|draft|knowledge|rule]')
  process.exit(2)
}
const stateDir = values.state!
const cases = loadCompatCases(join(stateDir, 'model-compat', 'cases'))
  .filter(c => !values.purpose || c.purpose === values.purpose)
  .slice(-Number(values.limit))
if (cases.length === 0) {
  console.error('No captured cases yet. Run SupaMec normally for a while; normal-sensitivity requests are captured locally.')
  process.exit(1)
}
const router = createModelRouter({ role: 'triage', stateDir, model: values.model })
const report = await runCompatSuite(router.structured, cases)
mkdirSync(join(stateDir, 'model-compat', 'reports'), { recursive: true, mode: 0o700 })
writeFileSync(compatReportPath(stateDir, values.model), JSON.stringify(report, null, 2), { mode: 0o600 })
console.log(JSON.stringify({ model: report.model, tier: report.tier, purposes: report.purposes }, null, 2))
