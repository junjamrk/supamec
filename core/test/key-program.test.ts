import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it, type TestContext } from 'node:test'
import { ConnectionError } from '../model/connection-types.ts'
import { ModelFailure, ProgramMissingError } from '../model/structured.ts'
import type { ProviderAccess } from '../model/provider-access.ts'
import { ProviderConnections } from '../model/provider-connections.ts'
import { UsageLedger } from '../model/usage.ts'
import type { ProgramDirectory } from '../runtime/programs.ts'
import { agentModels, ensureKeyProgram } from '../runtime/programs/key.ts'
import { Store } from '../storage/store.ts'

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

const REVISION = '6f1d3b0c-2a4e-4a9b-9c7d-5e8f0a1b2c3d'

/** 更新之前保存的连接：providers.json 里有钥匙和角色绑定，机器上却一个程序都没有。 */
function saved(t: TestContext, installed: string[] = [], inUse = true, installable = true) {
  const dir = mkdtempSync(join(tmpdir(), 'key-program-'))
  const store = new Store(':memory:')
  t.after(() => {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const { asked, directory: programs } = directory(installed, installable)
  store.context.services.programs = programs
  store.context.services.usage = new UsageLedger({ db: store.rawDb, owner: 'me', now: () => 1 })
  writeFileSync(join(dir, 'providers.json'), JSON.stringify({
    activeModel: inUse ? 'loop-chat' : '',
    ...(inUse ? { activeProviderId: 'p-1', roleBindings: { chief: { primary: { providerId: 'p-1', model: 'loop-chat' } } } } : {}),
    customProviders: [{
      id: 'p-1', name: 'Loop', baseUrl: 'http://127.0.0.1:9/v1', wireApi: 'chat', enabled: true,
      models: ['loop-chat'], defaultModel: 'loop-chat', revision: REVISION,
      authCommand: { command: 'supamec-provider-key', args: ['a'.repeat(64)] },
    }],
  }))
  const access = {
    account: () => 'a'.repeat(64), has: () => true, get: () => 'FAKE-KEY', require: () => 'FAKE-KEY', change() {},
  } as unknown as ProviderAccess
  const connections = new ProviderConnections({
    store, owner: 'me', stateDir: dir, access, now: () => 1, reload() {},
  })
  const resumes: Array<'source' | 'limits'> = []
  store.context.services.onReadingResume.add(async trigger => { resumes.push(trigger) })
  return { connections, asked, resumes }
}

describe('更新前就保存好的密钥连接', () => {
  it('开机时在后台把这些连接缺的程序补上', async t => {
    const { connections, asked } = saved(t)
    await connections.ensurePrograms()
    assert.deepEqual(asked, ['pi'])
    // 已经补过就不再装，开机只试一次，不在循环里重试。
    await connections.ensurePrograms()
    assert.deepEqual(asked, ['pi'])
  })

  it('补装成功之后叫一次阅读接着读；装不上或本来就有，都不叫', async t => {
    const fresh = saved(t)
    await fresh.connections.ensurePrograms()
    assert.deepEqual(fresh.asked, ['pi'])
    // 装期间攒下的来信要有人重新读一遍，只叫这一次，不成循环。
    assert.deepEqual(fresh.resumes, ['source'])
    await fresh.connections.ensurePrograms()
    assert.deepEqual(fresh.resumes, ['source'])

    const ready = saved(t, ['pi'])
    await ready.connections.ensurePrograms()
    assert.deepEqual(ready.asked, [])
    assert.deepEqual(ready.resumes, [])

    const blocked = saved(t, [], true, false)
    await blocked.connections.ensurePrograms()
    assert.deepEqual(blocked.asked, ['pi'])
    assert.deepEqual(blocked.resumes, [], '没装上就没有新的判断能力')
  })

  it('程序还没装好时幕僚说的是人话，而不是一句 route', () => {
    for (const failure of [new ProgramMissingError(true), new ProgramMissingError(false)]) {
      assert.ok(failure instanceof ModelFailure)
      assert.equal(failure.kind, 'route', '仍按路由失败处理，不改变调用方的判断')
      assert.doesNotMatch(failure.message, /Structured model/u, '本人读到的不能是内部代号')
      assert.match(failure.message, /本机程序/u)
    }
    // 只有真的在装才能说在装；没在装就要说没装上，并告诉本人怎么再来一次。
    assert.match(new ProgramMissingError(true).message, /正在/u)
    assert.doesNotMatch(new ProgramMissingError(false).message, /正在/u)
    assert.match(new ProgramMissingError(false).message, /「发送测试消息」/u, '要说界面上真有的那个按钮')
  })

  it('接入表单里的这句话也不许说正在装，它是装失败之后才出现的', () => {
    const i18n = readFileSync(new URL('../../clients/supamec-web/public/i18n.js', import.meta.url), 'utf8')
    const texts = [...i18n.matchAll(/connect_program_missing: "([^"]*)"/gu)].map(match => match[1]!)
    assert.ok(texts.length >= 2, '少了语言')
    for (const text of texts) {
      assert.doesNotMatch(text, /正在|Installing it now/u, '装失败之后不能还说在装：' + text)
      assert.match(text, /「发送测试消息」|Test/u, '没有告诉本人怎么再来一次：' + text)
    }
  })

  it('没有在用的连接不触发安装', async t => {
    const { connections, asked } = saved(t, [], false)
    await connections.ensurePrograms()
    assert.deepEqual(asked, [])
  })

  it('本人点试答时也会补装，装不上才回报程序不可用', async t => {
    const { connections, asked } = saved(t)
    // 补装成功后试答继续往下走，这里的桩程序答不出 OK，所以仍然失败。
    await assert.rejects(() => connections.test({ id: 'p-1', revision: REVISION, model: 'loop-chat' }))
    assert.deepEqual(asked, ['pi'], '试答没有尝试补装')

    const blocked = saved(t, [], true, false)
    await assert.rejects(() => blocked.connections.test({ id: 'p-1', revision: REVISION, model: 'loop-chat' }),
      (error: ConnectionError) => error instanceof ConnectionError &&
        error.message === 'program_unavailable' && error.status === 409)
    assert.deepEqual(blocked.asked, ['pi'])
  })
})
