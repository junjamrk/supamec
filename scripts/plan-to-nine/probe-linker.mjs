// Runs five chat messages through the production clue linker and prints how many clues result.
// Three tickets are each discussed in their own room; a weekly report names all three; a later
// message returns to the first ticket. Expected: 4 clues. The report must not merge the three
// matters, and the two messages about the same ticket must still join.
// Usage: node scripts/plan-to-nine/probe-linker.mjs "$PWD"

async function probe(root) {
  const { linkMessages } = await import(root + '/core/tools/eval/clue-eval.ts')
  const message = (id, stream, ts, text) => ({ id, stream, ts, text, author: 'peer', isSelf: false })
  const messages = [
    message('a', 'chat-payments', 1_000, 'OPS-101 付款接口超时，今天排查'),
    message('b', 'chat-design', 2_000, 'OPS-202 首页改版稿周五给'),
    message('c', 'chat-hiring', 3_000, 'acme/app#77 招聘页的文案我看完了'),
    message('d', 'chat-weekly', 4_000, '周报：OPS-101 进行中，OPS-202 待评审，acme/app#77 已合并'),
    message('e', 'chat-payments-2', 5_000, 'OPS-101 的修复已经提测'),
  ]
  const { clusterOf } = linkMessages(messages)
  const groups = Object.values(Object.groupBy(messages, m => clusterOf(m.id))).map(g => g.map(m => m.id))
  return `clues: ${groups.length} ${JSON.stringify(groups)}`
}

console.log(await probe(process.argv[2] ?? process.cwd()))
