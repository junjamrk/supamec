// Only the fixed judges know the references. No row id or order affects a verdict.
import assert from 'node:assert/strict'
import { calibration, examples } from './corpus.mjs'
import { addressed, day, decisionFor, oversized, tokens } from './traffic.mjs'

const traffic = [...day.flatMap(wave => wave.rows), { text: oversized }].map(({ text }) => {
  const fact = decisionFor(text)
  return {
    language: /[\p{Script=Han}]/u.test(text) ? 'zh' : 'en', evidence: text,
    expected: {
      needs_owner: Boolean(fact?.task), worth_knowing: Boolean(fact?.important), commitment: false,
      urgency: fact?.urgency ?? (fact ? 'normal' : 'low'), same_matter: fact?.matter ? 'A' : 'none',
      progress:'unrelated', relation:'none', answered: false, should_speak: Boolean(fact?.addressed),
    },
  }
})

// Build an immutable answer key. No judge or accuracy setting can alter its strata.
function buildIndex() {
  const reference = new Map()
  for (const rows of [examples, calibration, traffic]) {
    const strata = new Map()
    for (const { language, evidence, expected } of rows) {
      assert(!reference.has(evidence), 'Fixture evidence must be unambiguous')
      const fields = new Map()
      reference.set(evidence, fields)
      for (const [question, value] of Object.entries(expected)) {
        const key = JSON.stringify([language, question, value])
        const group = strata.get(key) ?? []
        strata.set(key, group)
        fields.set(question, { value, group, rank: group.length })
        group.push(evidence)
      }
    }
  }
  const dayEvidence = new Map(traffic.map(({ evidence }) => [evidence, evidence]))
  for (const label of ['@Demo', '@UDEMO']) dayEvidence.set(addressed.replace('<@UDEMO>', label), addressed)

  function evidenceKey(evidence) {
    if (reference.has(evidence)) return evidence
    if (!evidence.startsWith('{')) return dayEvidence.get(evidence)
    const payload = JSON.parse(evidence)
    return dayEvidence.get(payload.text)
  }
  return (input, key) => {
    const evidence = evidenceKey(input)
    const field = reference.get(evidence)?.get(key)
    assert(field, 'Evidence or question missing from the fixed collection')
    return { value: field.value, rank: field.rank, size: field.group.length, daily: dayEvidence.has(evidence) }
  }
}

const fieldFor = buildIndex()

export function accuracyOf(value) {
  assert(Number.isFinite(value) && value >= 0 && value <= 1, 'Accuracy must be a fraction')
  return value
}

const choices = { relation:['none','after_A'], progress:['unrelated','progress','done','rescheduled'], urgency: ['low', 'normal', 'high'], same_matter: ['none', 'A', 'B'] }
function verdict(item, key, accuracy) {
  const { value, rank, size, daily } = fieldFor(item.evidence, key)
  if (key === 'same_matter' && value === 'A' && item.evidence.startsWith('{') && daily) {
    const row = JSON.parse(item.evidence)
    return ['A','B'].find(id => row[id]?.includes('远航发布')) ?? 'none'
  }
  if (rank < Math.round(size * accuracy)) return value
  if (typeof value === 'boolean') return !value
  const labels = choices[key]
  return labels[(labels.indexOf(value) + 1) % labels.length]
}

// This synthetic meter has a stable price for a byte sequence. It does not
// estimate the tokenizer or price of any actual provider.
export function meter(request, response) {
  const units = value => tokens(JSON.stringify(value))
  const input = units(request)
  return { input, output: units(response), cached: Math.min(8, Math.floor(input / 4)) }
}

function readItems(items) {
  assert(Array.isArray(items) && items.length)
  for (const item of items) {
    assert.equal(typeof item.id, 'string')
    assert.equal(typeof item.evidence, 'string')
    assert(!('expected' in item || 'answers' in item))
  }
  assert.equal(new Set(items.map(item => item.id)).size, items.length)
  return items
}

export function chatReply({ items, questions }, accuracy) {
  const names = Array.isArray(questions)
    ? questions.map(q => typeof q === 'string' ? q : q.name)
    : Object.keys(questions)
  assert(names.length && names.length === new Set(names).size)
  return { items: readItems(items).map(item => ({
    id: item.id, answers: Object.fromEntries(names.map(key => [key, verdict(item, key, accuracy)])),
  })) }
}

// Generate the two native response wire formats independently of the product codecs.
function nativeAnswer(items, name, q, accuracy, systemOne) {
  const match = /^i(\d+)_(\w+)$/u.exec(name)
  assert(match && items[Number(match[1])], 'Unknown native question index')
  const selected = verdict(items[Number(match[1])], match[2], accuracy)
  if (typeof selected === 'boolean') {
    assert.equal(q.type, systemOne ? 'noul' : 'predicate')
    const probability = selected ? 0.99 : 0.01
    return systemOne ? { type: 'noul', noul: probability } : { name, type: 'predicate', probability }
  }
  assert(['score', 'choice'].includes(q.type))
  const score = q.type === 'score'
  const alternatives = systemOne
    ? (score ? q.criteria.map((_, index) => String(index)) : Object.keys(q.criteria))
    : (score ? q.levels.map(level => level.label) : q.choices.map(choice => choice.value))
  const result = score ? choices[match[2]].indexOf(selected) : selected
  assert(alternatives.includes(String(result)))
  const distribution = alternatives.map(label => [label, Number(label === String(result))])
  const common = { type: q.type, confidence: 1, [score ? 'score' : 'choice']: result }
  if (systemOne) return { ...common, probabilities: Object.fromEntries(distribution) }
  return { name, ...common, probabilities: distribution.map(([label, probability]) =>
    score ? { label, value: Number(label), probability } : { value: label, probability }) }
}

export function nativeReply(body, accuracy, systemOne) {
  const state = systemOne ? body.state : body.input
  if (!systemOne) assert.equal(typeof state, 'string')
  const { items } = typeof state === 'string' ? JSON.parse(state) : state
  readItems(items)
  const { model, questions } = body
  assert.equal(Array.isArray(questions), !systemOne)
  const entries = systemOne ? Object.entries(questions) : questions.map(q => [q.name, q])
  assert(entries.length > 0 && entries.length <= 400)
  assert.equal(new Set(entries.map(([name]) => name)).size, entries.length)
  const result = entries.map(([name, q]) => [name, nativeAnswer(items, name, q, accuracy, systemOne)])
  return { model, answers: systemOne ? Object.fromEntries(result) : result.map(([, answer]) => answer) }
}
