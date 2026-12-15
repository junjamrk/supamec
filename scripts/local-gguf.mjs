import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'

// Sequential JSON-lines transport shared by the offline comparisons.
export async function localModel(filename) {
  const digest=createHash('sha256')
  for await (const bytes of createReadStream(filename)) digest.update(bytes)
  const worker=fileURLToPath(new URL('../core/tools/eval/local-gguf.py',import.meta.url))
  const child=spawn(process.env.SUPAMEC_EVAL_PYTHON || 'python3',['-B',worker,resolve(filename)],
    {stdio:['pipe','pipe','inherit']})
  const lines=createInterface({input:child.stdout})[Symbol.asyncIterator]()
  let failure
  child.on('error',err=>{failure=err})
  child.stdin.on('error',err=>{failure=err})
  return {
    model:'gguf:'+digest.digest('hex'),
    async infer(request) {
      if (failure) throw failure
      child.stdin.write(JSON.stringify(request)+'\n')
      const line=await lines.next()
      if (line.done) throw failure ?? Error('Local model stopped early')
      const reply=JSON.parse(line.value)
      if (reply.error) throw Error(reply.error)
      return reply
    },
    async close() {
      child.stdin.end()
      await lines.return?.()
      child.kill()
    },
  }
}
