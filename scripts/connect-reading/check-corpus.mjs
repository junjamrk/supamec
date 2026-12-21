// Offline integrity check only. No production judge is run or scored here.
import assert from 'node:assert/strict'
import { z } from 'zod'
import { calibration, examples, rubric, toItem } from './corpus.mjs'

async function checkCorpus() {
  const answers = z.object({
    needs_owner: z.boolean(), worth_knowing: z.boolean(), commitment: z.boolean(),
    urgency: z.enum(['low', 'normal', 'high']), same_matter: z.enum(['none', 'A', 'B']),
    answered: z.boolean(), should_speak: z.boolean(),
  }).strict()
  const row = z.object({
    id: z.string().regex(/^(example|sim)-(zh|en)-\d+$/),
    language: z.enum(['zh', 'en']),
    evidence: z.string().min(1),
    expected: answers,
  }).strict()
  const ids = new Set()
  const evidence = new Set()
  const keys = Object.keys(answers.shape).sort()
  const summary = {}
  for (const language of ['zh', 'en']) {
    assert.deepEqual(Object.keys(rubric[language]).sort(), keys)
    for (const key of keys) assert(rubric[language][key].trim())
  }

  for (const [name, data] of Object.entries({ examples, calibration })) {
    summary[name] = {}
    const cases = new Map()
    for (const sample of data) {
      const { id, language, evidence: text, expected } = row.parse(sample)
      const [prefix, code, number] = id.split('-')
      assert.equal(prefix, name === 'examples' ? 'example' : 'sim')
      assert.equal(code, language)
      assert(!ids.has(id), id)
      assert(!evidence.has(text), id)
      ids.add(id)
      evidence.add(text)
      // A judge only receives the reference-free projection. Extra metadata,
      // even a changed answer key, must have no effect on that request.
      const request = toItem(sample)
      assert.deepEqual(request, { id, evidence: text })
      assert.deepEqual(request, toItem({ ...sample, expected: null, adminNote: 'private' }))
      assert(!text.includes(id), id)
      assert(!keys.some(key => text.includes(key + ':')), id)
      const [intro, ...messages] = text.split('\n')
      assert(intro.includes('2030-04-09') && intro.includes('10:00') && intro.includes('A ') && intro.includes('B '), id)
      assert(intro.includes(language === 'zh' ? '本人是岚' : 'Owner = Lane'), id)
      assert(messages.every(line => line.trim().length > 0) && messages.length > 0, id)
      if (expected.should_speak) assert(expected.needs_owner, id)
      if (expected.answered) assert(messages.length >= 2, id)
      const other = cases.get(number)
      if (other) {
        assert.notEqual(other.language, language, id)
        assert.deepEqual(other.expected, expected, id)
        assert.notEqual(other.expected, sample.expected, 'Each sample owns its labels')
      }
      cases.set(number, sample)
    }
    assert.equal(data.length, cases.size * 2, 'Each scenario needs one version in each language')

    for (const language of ['zh', 'en']) {
      const subset = data.filter(sample => sample.language === language)
      const counts = Object.fromEntries(keys.map(key => {
        const values = subset.map(sample => sample.expected[key])
        const options = key === 'urgency' ? ['low', 'normal', 'high']
          : key === 'same_matter' ? ['none', 'A', 'B'] : [true, false]
        const tally = Object.fromEntries(options.map(value => [value, values.filter(v => v === value).length]))
        assert(Object.values(tally).every(count => count > 0), language + ' missing a class for ' + key)
        return [key, tally]
      }))
      // Ensure a trivial numeric parity rule cannot separate the positive cases.
      for (const parity of [0, 1]) {
        const group = subset.filter(s => Number(s.id.split('-').at(-1)) % 2 === parity)
        assert.equal(new Set(group.map(s => s.expected.needs_owner)).size, 2)
      }
      if (name === 'examples') {
        assert(counts.needs_owner.true >= 100 && counts.needs_owner.false >= 100)
        const byHistory = new Map()
        for (const sample of subset) {
          const lines = sample.evidence.split('\n')
          if (lines.length < 3) continue
          const key = lines.slice(0, -1).join('\n')
          if (!byHistory.has(key)) byHistory.set(key, new Set())
          byHistory.get(key).add(sample.expected.needs_owner)
        }
        assert([...byHistory.values()].filter(v => v.size === 2).length >= 70)
      } else {
        assert.deepEqual(counts.needs_owner, { true: 200, false: 200 })
        // An injected miss per 200 positives gives exact 99.5% recall.
        for (const [misses, permille] of [[1, 995], [10, 950], [6, 970]]) {
          assert.equal((counts.needs_owner.true - misses) * 1000 / counts.needs_owner.true, permille)
        }
      }
      summary[name][language] = { rows: subset.length, counts }
    }
  }

  // Fresh imports must reproduce the exact ordering and answer keys.
  const fresh = await import('./corpus.mjs?reload')
  assert.deepEqual(fresh.examples, examples)
  assert.deepEqual(fresh.calibration, calibration)
  console.log(JSON.stringify({ result: 'corpus integrity only', ids: ids.size, ...summary }, null, 2))
}

if (import.meta.main) await checkCorpus()
