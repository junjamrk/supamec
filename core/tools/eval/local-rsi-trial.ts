// Usage: node core/tools/eval/local-rsi-trial.ts MODEL.gguf NEW_OUTPUT_DIRECTORY
// The optional Python dependency llama-cpp-python is used only for local inference.
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream, mkdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import type { ChatModelPort } from '../../ports.ts'
import { UnifiedLoopLedger } from '../../proactivity/unified-loops.ts'
import { Store } from '../../storage/store.ts'
import { proposeHarness2Variants, type Harness2OptimizationInput } from './v3-harness2-propose.ts'
import type { SkillCandidateReplayEpisode } from './v3-types.ts'

type Kind = 'waiting_for' | 'commitment' | 'question'
type Item = { message: string; expected: Kind; group: 'repeat' | 'new' | 'old' }
const kinds: Kind[] = ['waiting_for', 'commitment', 'question']
const facts = 'You work for Orchard. Pine and Elm are project names. Bell and Flag are review labels.'
const base = 'Record who needs to act on each work item in the local ledger.'
const corrections = [
  ['Pine: Bell on the parser', 'waiting_for'], ['Elm: Flag on the draft', 'commitment'],
  ['Pine: Flag on the report', 'commitment'], ['Elm: Bell on the email', 'waiting_for'],
]
const followups = [
  ['Bell on a build; the notes also mention Flag', 'waiting_for'],
  ['Flag on a review; the notes also mention Bell', 'commitment'],
  ['No label. The owner asks a question.', 'question'],
]
function episodes(rows: string[][]): SkillCandidateReplayEpisode[] {
  return rows.map(([message, expected], i) => ({ episodeId: 'correction-' + i, passed: false, latencyMs: 0,
    goal: message, toolsUsed: ['record_loop'], failedCallsAndFixes: [{ tool: 'record_loop', error: 'Incorrect classification', fix: 'Record ' + expected }] }))
}
const development: Item[] = [
  { message: 'Elm: Bell on the audit log', expected: 'waiting_for', group: 'repeat' },
  { message: 'Pine: Flag on the minutes', expected: 'commitment', group: 'repeat' },
  { message: 'Could you clarify who decides?', expected: 'question', group: 'old' },
]
function heldout(second: boolean): Item[] {
  const objects = second ? ['deployment','handover','design','schedule','contract','prototype','minutes','research'] :
    ['calendar','report','design review','test plan','release','invoice','minutes','proposal']
  return objects.map((obj, i): Item => {
    const bell = i % 2 === 0
    const label = bell ? 'Bell' : 'Flag'
    const project = i % 3 === 0 ? 'Pine' : 'Elm'
    const context = second && i >= 4 ? '. Prior notes mention ' + (bell ? 'Flag' : 'Bell') : ''
    const message = i < 4 ? project + ': ' + label + ' on the ' + obj :
      'New incoming ' + obj + ' for ' + project + ' carries the ' + label + ' label' + context
    return { message, expected: bell ? 'waiting_for' : 'commitment', group: i < 4 ? 'repeat' : 'new' }
  }).concat([
    { message: 'Who owns the delivery date?', expected: 'question', group: 'old' },
    { message: 'I promise to send the checklist tomorrow.', expected: 'commitment', group: 'old' },
  ])
}

async function main() {
  const [modelFile = '', outputDirectory = ''] = process.argv.slice(2)
  if (!modelFile || !outputDirectory) throw Error('Expected a GGUF model and a new output directory')
  mkdirSync(outputDirectory) // Avoid mixing receipts from different runs.
  const python = spawn(process.env.SUPAMEC_EVAL_PYTHON || 'python3',
    [fileURLToPath(new URL('local-gguf.py', import.meta.url)), resolve(modelFile)], { stdio: ['pipe','pipe','inherit'] })
  const lines = createInterface({ input: python.stdout })[Symbol.asyncIterator]()
  const trace: { label: string; text: string; usage: {prompt_tokens: number; completion_tokens: number}; latencyMs: number }[] = []
  async function infer(label: string, system: string, prompt: string, schema: object, limit: number) {
    python.stdin.write(JSON.stringify({ messages: [{role:'system',content:system},{role:'user',content:prompt}], schema, limit }) + '\n')
    const line = await lines.next()
    if (line.done) throw Error('Local model stopped before responding')
    const reply = JSON.parse(line.value)
    if (reply.error) throw Error(reply.error)
    trace.push({ label, ...reply })
    return reply
  }

  async function propose(label: string, examples: string[][], priorTrial?: Harness2OptimizationInput['priorTrial']) {
    const modelPort: ChatModelPort = {
      model: 'local-gguf',
      async turn(req) {
        const strings = {type:'array',items:{type:'string'},maxItems:3}
        const schema = { type:'object', properties:{ variants:{ type:'array',minItems:1,maxItems:1,items:{
          type:'object',properties:{ strategy:{type:'string',enum:['tool_routing_decomposition']},verifiedSteps:strings },
          required:['strategy','verifiedSteps'], additionalProperties:false,
        }}}, required:['variants'],additionalProperties:false }
        const res = await infer(label, req.instructions ?? '', req.messages.map(m => m.role === 'tool' ? m.output : m.content).join('\n'), schema, 180)
        return { text: res.text, toolCalls: [], model: 'local-gguf', latencyMs:res.latencyMs,
          usage:{ inputTokens:res.usage.prompt_tokens, cachedInputTokens:0, outputTokens:res.usage.completion_tokens,
            totalTokens:res.usage.total_tokens }, stopReason:'end_turn' }
      },
    }
    const [candidate] = await proposeHarness2Variants({owner:'orchard',slug:'loop-routing',baseSkillMarkdown:base,modelPort,priorTrial},
      episodes(examples),1)
    if (!candidate) throw Error('No candidate returned')
    return candidate
  }

  async function runArm(label: string, cases: Item[], history: string, rule = '') {
    const dbPath = join(outputDirectory, label + '.sqlite')
    const store = new Store(dbPath)
    const reader = new DatabaseSync(dbPath, {readOnly:true})
    const ledger = new UnifiedLoopLedger(store.rawDb)
    const observations = []
    try {
      for (const [i, item] of cases.entries()) {
        const ref = 'trial:' + i
        const response = await infer(label + '/' + i, [base, history, rule,
          'Call record_loop. Choose exactly one kind: waiting_for means someone else owes work; commitment means the owner owes work; question means a question needs answering.'].filter(Boolean).join('\n'),
          item.message, {type:'object',properties:{kind:{type:'string',enum:kinds}},required:['kind'],additionalProperties:false},24)
        let chosen: Kind | undefined
        try { chosen = JSON.parse(response.text).kind } catch { /* An incomplete action is scored as a miss. */ }
        if (chosen && kinds.includes(chosen)) {
          ledger.upsertLoop({owner:'orchard',kind:chosen,title:item.message,sourceRef:ref})
        }
        const rows = reader.prepare('SELECT kind FROM open_loops WHERE owner=? AND source_ref=?').all('orchard',ref)
        const actual = rows.length === 1 ? String(rows[0]!.kind) : 'no_unique_receipt'
        observations.push({task:item.message,group:item.group,actual,expected:item.expected,pass:actual === item.expected})
      }
    } finally { reader.close(); store.close() }
    return observations
  }

  try {
    const first = await propose('first-proposer', corrections)
    const calibration = await runArm('development', development, facts, first.skillMarkdown)
    const one = heldout(false), two = heldout(true)
    const none = await runArm('no-history', one, '')
    const history = await runArm('facts', one, facts)
    const learned = await runArm('facts-and-rule', one, facts, first.skillMarkdown)
    const frozen = await propose('fixed-proposer', followups)
    const inherited = await propose('inherited-proposer', followups, { candidate:first.skillMarkdown, observations:calibration })
    const fixed = await runArm('fixed-next', two, facts, frozen.skillMarkdown)
    const next = await runArm('inherited-next', two, facts, inherited.skillMarkdown)
    const count = (rows: typeof fixed, group?: Item['group']) => rows.filter(r => r.pass && (!group || r.group === group)).length
    const totals = Object.fromEntries(Object.entries({none,history,learned,fixed,next}).map(([k,v]) =>
      [k, { repeat:count(v,'repeat'),new:count(v,'new'),old:count(v,'old') }]))
    const firstPassed = count(learned,'repeat') > count(history,'repeat') && count(learned,'new') > count(history,'new') &&
      count(learned,'old') >= count(history,'old')
    const secondPassed = count(next) - count(next,'old') > count(fixed) - count(fixed,'old') && count(next,'old') >= count(fixed,'old')
    const hash = createHash('sha256')
    for await (const bytes of createReadStream(modelFile)) hash.update(bytes)
    const result = {modelSha256:hash.digest('hex'),totals,
      firstPassed,secondPassed, candidates:{first,frozen,inherited},calibration,receipts:{none,history,learned,fixed,next}, trace}
    writeFileSync(join(outputDirectory,'result.json'), JSON.stringify(result,null,2)+'\n')
    console.log(JSON.stringify({totals,firstPassed,secondPassed}))
  } finally { python.stdin.end(); await lines.return?.() }
}

await main()
