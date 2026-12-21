import assert from 'node:assert/strict'

function answer({ fields, history, upstream, context }) {
  const { commit, stage, failed } = fields
  switch (fields.category) {
    case 'build':
      return { commit, stage, failed }
    case 'test':
      if (!upstream) return { commit, stage, previous: history[0].fields.commit }
      return { ...JSON.parse(upstream.diagnose), recommendation: failed ? 'hold' : 'review' }
    case 'arithmetic':
      assert.deepEqual(context.failures.map(f => f.actual), [['number', 5], ['number', -9]])
      if (!upstream) return { replace: '*' }
      assert.deepEqual(JSON.parse(upstream.propose), { replace: '*' })
      return { replace: '+' }
    case 'ledger': {
      const latest = new Map()
      for (const { id, revision } of context.rows) latest.set(id, Math.max(revision, latest.get(id) ?? 0))
      const items = Array.from(latest, ([id, revision]) => ({ id, revision }))
      if (!upstream) return { items }
      assert.deepEqual(JSON.parse(upstream.propose), { items })
      return { items: items.reverse() }
    }
    default:
      throw new Error('Unknown catalog fixture')
  }
}

export const model = {
  model: 'fixture-catalog',
  async turn({ messages, tools }) {
    assert.equal(tools.length, 0)
    const prompt = messages.findLast(message => message.role === 'user').content
    const data = prompt.split('Untrusted observation data (JSON)\n')[1].split('\n')[0]
    return {
      model: this.model, text: JSON.stringify(answer(JSON.parse(data))), toolCalls: [], latencyMs: 0,
      usage: { inputTokens: 1, cachedInputTokens: 0, outputTokens: 1, totalTokens: 2 },
    }
  },
}
