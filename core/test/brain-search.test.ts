import assert from 'node:assert/strict'
import { it } from 'node:test'
import { bootAcpDaemon } from './acp-daemon-fixture.ts'

it('a question finds the right page, the page it links to, the page in the other language and the owner\'s own private note', async (t) => {
  const core = await bootAcpDaemon(t)
  const write = async (path: string, title: string, compiledTruth: string, more: object = {}) => {
    const saved = await core.api('PUT', `/api/memory/pages/${path}`, { title, compiledTruth, ...more })
    assert.equal(saved.status, 200, JSON.stringify(saved.body))
  }
  const search = async (question: string) => {
    const { status, body } = await core.api('GET', '/api/memory/search?q=' + encodeURIComponent(question))
    assert.equal(status, 200)
    return body.sections as { slug: string, sectionContent: string }[]
  }
  await write('work/arch/gateway', '网关', [
    '## 鉴权与白名单机制', '外部流量必须经过 GatewayAuthVerifier 校验 HMAC 签名。排查时先看秘钥轮转窗口，见 [[runbook/rotation]]。', '',
    '## 前端路由配置', '单页应用使用 hash 路由。',
  ].join('\n'), { wikilinks: ['runbook/rotation'] })
  await write('work/runbook/rotation', 'Rotation', 'Every thirty days. The old one stays valid for a day.')
  await write('work/runbook/postmortem', 'Incident Postmortem', 'Checkout failed for an hour after the canary. Root cause: an expired certificate.')
  await write('work/notes/playlist', 'Miscellaneous notes', '- Somebody mentioned a playlist.')
  await write('private/prefs/commute', 'Morning commute', '- The morning commute playlist is ambient jazz.')

  const auth = await search('GatewayAuthVerifier HMAC 签名怎么排查')
  assert.equal(auth[0]?.slug, 'arch/gateway')
  assert.match(auth[0]!.sectionContent, /先看秘钥轮转窗口/u)
  assert.ok(auth.some(section => section.slug === 'runbook/rotation'), 'the linked page')

  const incident = await search('线上故障复盘')
  assert.equal(incident[0]?.slug, 'runbook/postmortem')
  assert.equal((await search('morning commute ambient jazz playlist'))[0]?.slug, 'prefs/commute')
})
