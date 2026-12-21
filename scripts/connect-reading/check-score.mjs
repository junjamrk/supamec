// Offline fixture judgments only. Exercise the product codec before scoring.
import assert from 'node:assert/strict'
import { z } from 'zod'
import { chatDecision, decodeChat } from '../../core/reading/codecs.ts'
import { conversationDecision, judgmentKind, readJudgment } from '../../core/reading/rubric.ts'
import { qualified, score, scoreSchema, thresholds } from '../../core/reading/score.ts'
import { examples, calibration, toItem } from './corpus.mjs'
import { chatReply } from './fixture-model.mjs'

const owner = 'needs_owner'
function fixture(samples, accuracy) {
  const rows = []
  for (let offset = 0; offset < samples.length; offset += 25) {
    const group = samples.slice(offset, offset + 25)
    const request = conversationDecision(group.map(toItem))
    const response = chatReply(JSON.parse(chatDecision(request).prompt), accuracy)
    const answers = decodeChat(request, response)
    for (const { id, language, expected } of group) {
      rows.push({ language, expected, observed: readJudgment(answers[id]) })
    }
  }
  return rows
}

function result(scores, kind = owner, lang = 'zh') {
  const row = scores.find(s => s.kind === kind && s.language === lang)
  assert(row)
  return row
}

const original = fixture(examples, 1)
const full = score(original, 'benchmark')
assert.equal(full.length, 14)
assert.deepEqual(z.array(scoreSchema).parse(JSON.parse(JSON.stringify(full))), full)
assert.deepEqual(Object.keys(thresholds).sort(), [...judgmentKind.options].sort())
for (const kind of judgmentKind.options) {
  assert(qualified(full, kind))
  const silent = original.map(row => ({ ...row, observed: { ...row.observed,
    [kind]: kind === 'urgency' ? 'normal' : kind === 'same_matter' ? 'none' : false,
  } }))
  const missed = score(silent, 'benchmark')
  assert(!qualified(missed, kind))
  assert.equal(result(missed, kind).precision, null)
  assert.equal(result(missed, kind).recall, 0)
  for (const other of judgmentKind.options) if (kind !== other) assert(qualified(missed, other))
}
assert.throws(() => readJudgment(undefined))
console.log('PASS offline fixture, all seven judgments independently measured in both languages, no default for absent answers.')

for (const accuracy of [0.995, 0.95, 0.97]) {
  const rows = fixture(calibration, accuracy)
  const scores = score(rows, 'traffic')
  assert.equal(qualified(scores, owner), accuracy === 0.995)
  if (accuracy === 0.995) {
    for (const kind of judgmentKind.options) assert(qualified(scores, kind), kind)
  }
  for (const lang of ['zh', 'en']) {
    const row = result(scores, owner, lang)
    assert.equal(row.positives, 200)
    assert.equal(row.negatives, 200)
    assert.equal(row.truePositives, 200 * accuracy)
    assert.equal(row.falsePositives, 200 - row.truePositives)
    assert.equal(row.falseNegatives, 200 - row.truePositives)
    assert.equal(row.recall, accuracy)
    assert.equal(row.precision, accuracy)
    assert.equal(row.accuracy, accuracy)
    assert(row.ready)
    console.log('PASS simulated', lang, 'needs_owner', JSON.stringify(row))
  }
}

const zh = original.filter(row => row.language === 'zh')
const en = original.filter(row => row.language === 'en')
for (const group of [zh, en]) {
  assert(qualified(score(group, 'traffic'), owner))
  assert(!qualified(score(group, 'benchmark'), owner))
  assert(!qualified(score(group.concat(group === zh ? en[0] : zh[0]), 'traffic'), owner))
  for (const positive of [true, false]) {
    const omitted = group.find(row => row.expected.needs_owner === positive)
    const short = score(group.filter(row => row !== omitted), 'traffic')
    assert(!result(short, owner, group[0].language).ready)
    assert(!qualified(short, owner))
  }
}
assert(!qualified([], owner))
assert(!qualified(full.filter(row => row.language === 'en'), owner))
assert(!qualified(full.concat(full), owner))
assert.deepEqual(score([], 'traffic'), [])
for (const row of score([], 'benchmark')) {
  assert(!row.ready && !row.pass)
  assert.deepEqual([row.recall, row.precision, row.accuracy], [null, null, null])
}
console.log('PASS both benchmark languages required. Traffic admits either alone, needs 100 positives and 100 negatives in each present language.')

function inject(rows, misses, extras) {
  return rows.map(row => {
    const hit = row.expected.needs_owner
    const flip = hit ? misses-- > 0 : extras-- > 0
    return flip ? { ...row, observed: { ...row.observed, needs_owner: !hit } } : row
  })
}
for (const [misses, extras, accepted] of [[1, 0, true], [2, 0, false], [0, 25, true], [0, 26, false], [1, 25, false]]) {
  const scores = score(inject(zh, misses, extras), 'traffic')
  const row = result(scores)
  assert.equal(row.recall, (100 - misses) / 100)
  assert.equal(row.precision, (100 - misses) / (100 - misses + extras))
  assert.equal(qualified(scores, owner), accepted)
}
for (const mode of ['benchmark', 'traffic']) {
  const pooled = score(zh.concat(inject(en, 2, 0)), mode)
  assert.equal(result(pooled).truePositives + result(pooled, owner, 'en').truePositives, 198)
  assert(!qualified(pooled, owner))
}
// Keep the same number of false alarms while increasing the number of true
// negatives. Overall accuracy can rise arbitrarily without improving precision.
const negatives = zh.filter(row => !row.expected.needs_owner)
const skewed = inject(zh, 0, 26).concat(...Array(8).fill(negatives))
const biased = result(score(skewed, 'traffic'))
assert.equal(biased.accuracy, 0.974)
assert.equal(biased.precision, 100 / 126)
assert(!biased.pass)
console.log('PASS inclusive 99% recall and 80% precision, correct denominator despite class imbalance, pooled 198/200 cannot hide English 98/100.')

function replace(kind, from, to) {
  return score(zh.map(row => row.expected[kind] !== from ? row : {
    ...row, observed: { ...row.observed, [kind]: to },
  }), 'traffic')
}
const wrongLink = result(replace('same_matter', 'B', 'A'), 'same_matter')
const wrongLinks = zh.filter(row => row.expected.same_matter === 'B').length
assert.equal(wrongLink.falsePositives, wrongLinks)
assert.equal(wrongLink.falseNegatives, wrongLinks)
assert(!wrongLink.pass)
const wrongLevel = result(replace('urgency', 'low', 'normal'), 'urgency')
assert.equal(wrongLevel.recall, 1)
assert.equal(wrongLevel.precision, 1)
assert.equal(wrongLevel.accuracy, zh.filter(row => row.expected.urgency !== 'low').length / zh.length)
assert(!wrongLevel.pass)
console.log('PASS wrong link counts both a missed and false match. Perfect high urgency recall cannot mask low/normal confusion.')
