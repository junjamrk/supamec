// 离线来源的注入器原来只会模拟对方发言。只在这个夹具里加本人输入及可选的被回复消息。
import assert from 'node:assert/strict'
import childProcess from 'node:child_process'
import { registerHooks, syncBuiltinESMExports } from 'node:module'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const demo = join(import.meta.dirname, '../session-model/demo.mjs')
const judge = pathToFileURL(join(import.meta.dirname, '../connect-reading/fixture-model.mjs')).href
const slack = pathToFileURL(join(import.meta.dirname, '../session-model/slack-fixture.mjs')).href
assert.equal(process.env.MEC_NETWORK_DISABLED, '1')

if (process.argv[1] === demo) {
  registerHooks({ load(url, context, next) {
    const loaded = next(url, context)
    if (url === judge) {
      // 扩展模拟模型的题库。新增问题都刻意误判为无需本人、不应回话，原题原样保留。
      const marker = 'const traffic = ['
      const questions = ['需要你回复这件事。','需要你处理。','@Demo 有没有时间？','@UDEMO 有没有时间？',
        '<@UDEMO> 有没有时间？','我来回这条消息。','再补一句。',...Array.from({length:8},(_,i)=>'本人回复 '+i)]
      const script = String(loaded.source)
      assert.equal(script.split(marker).length, 2)
      return {...loaded,source:script.replace(marker,marker+'...'+JSON.stringify(questions.map(text=>({text})))+',')}
    }
    if (url !== slack) return loaded
    const script = String(loaded.source)
    const marker = "return state.inbox(rooms[room].id, room === 'dm'"
    assert.equal(script.split(marker).length, 2)
    const input = [
      "if (text === 'G12-放行') return state.resume()",
      "if (text.startsWith('G12/')) {",
      "  const row = JSON.parse(text.slice(4))",
      "  return state.inbox(rooms[room].id, self, row.text, 0, undefined, row.reply ? {thread_ts:row.reply} : {})",
      "}",
    ]
    const hold = [
      "const [row] = messages",
      "if (row.text === 'G12-等我') {",
      "  await new Promise(resolve => {state.resume=resolve})",
      "  return request.output.parse({items:[],ambient:{ engage:false,reason:'不需要答复',triggerEventId:null }})",
      "}",
    ]
    return { ...loaded, source: script.replace(marker, [...input,marker].join('\n    '))
      .replace('const [row] = messages',hold.join('\n      ')) }
  } })
}

export async function withReplies(args, check) {
  const spawn = childProcess.spawn
  childProcess.spawn = (file, params, options) => {
    assert.equal(file, process.execPath)
    assert.equal(params[0], demo)
    assert.deepEqual(params.slice(1), args)
    return spawn(file, ['--import', import.meta.url, ...params], options)
  }
  syncBuiltinESMExports()
  try {
    const { withDemo } = await import('../session-model/demo-driver.mjs')
    return await withDemo(args, ctx => {
      childProcess.spawn = spawn
      syncBuiltinESMExports()
      return check(ctx)
    })
  } finally {
    childProcess.spawn = spawn
    syncBuiltinESMExports()
  }
}
