import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { ConnectionError } from '../model/connection-types.ts'
import type { ProgramDirectory } from '../runtime/programs.ts'
import { agentModels, ensureKeyProgram } from '../runtime/programs/key.ts'

function directory(installed: string[], installable = true) {
  const ready = new Set(installed)
  const asked: string[] = []
  const stub = {
    keyReader(id: string) {
      return ready.has(id)
        ? { kind: id === 'pi' ? 'pi' : id === 'codex' ? 'codex' : 'claude', command: '/bin/echo',
            searchPath: '/usr/bin:/bin', args: [], modelFlag: '-m', schemaFlag: '-s' }
        : undefined
    },
    async install(id: string) {
      asked.push(id)
      if (!installable) throw Error('没有安装目录')
      ready.add(id)
    },
  }
  return { asked, directory: stub as unknown as ProgramDirectory }
}

describe('密钥接入需要的程序', () => {
  it('一台干净的机器上贴密钥，产品自己装上 Pi 并给出可用的程序', async () => {
    const { asked, directory: empty } = directory([])
    const route = await ensureKeyProgram(empty, { wireApi: 'chat' })
    assert.deepEqual(asked, ['pi'])
    assert.equal(route?.program, 'pi')
  })

  it('连接已经指定了程序时，补装的就是那一个', async () => {
    const { asked, directory: empty } = directory([])
    const route = await ensureKeyProgram(empty, { wireApi: 'responses', agent: 'codex' })
    assert.deepEqual(asked, ['codex'])
    assert.equal(route?.program, 'codex')
  })

  it('已装好的程序不再重复安装', async () => {
    const { asked, directory: ready } = directory(['pi'])
    assert.equal((await ensureKeyProgram(ready, { wireApi: 'chat' }))?.program, 'pi')
    assert.deepEqual(asked, [])
  })

  it('装不上时给出界面认得的错误，而不是让幕僚无声失败', async () => {
    const { directory: blocked } = directory([], false)
    for (const attempt of [
      () => ensureKeyProgram(blocked, { wireApi: 'chat' }),
      () => agentModels(blocked, 'http://127.0.0.1:1/v1', 'chat'),
    ]) {
      await assert.rejects(attempt, (error: ConnectionError) =>
        error instanceof ConnectionError && error.message === 'program_unavailable' && error.status === 409)
    }
  })
})
