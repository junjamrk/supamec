import assert from 'node:assert/strict'
import { it } from 'node:test'
import { blockSchema, plainText } from '../domain.ts'
import { normalizeFeishuCard } from '../../packs/feishu/connectors/feishu/card.ts'

const account = { platform: 'feishu', tenant: 'synthetic' }
const txt = (content: string) => ({ tag: 'plain_text', property: { content } })
const card = (...elements: unknown[]) => ({
  header: { property: { title: txt('📌 Release A') } },
  body: { elements },
})

it('projects protobuf fields inside nested columns, prioritizing content_data over the summary', () => {
  const data = card({ tag: 'column_set', property: { columns: [
    { property: { elements: [
      { tag: 'div', property: { fields: [
        { property: { text: txt('📌 Window：72 hours') } },
        { text: txt('**Window**: 72 hours') },
        { text: txt('Release A') },
      ] } },
      { tag: 'img', property: { img_key: 'img_fixture', alt: txt('Synthetic chart') } },
    ] } },
  ] } })
  const result = normalizeFeishuCard({ content: '[卡片] Old {"body":{"elements":[]}}', content_data: data }, account)
  assert.deepEqual(blockSchema.parse(result), {
    type: 'card', title: 'Release A',
    fields: [{ label: 'Window', value: '72 hours' }],
    body: [{ type: 'image', ref: 'ref:feishu/synthetic/entity/img_fixture', alt: 'Synthetic chart' }], links: [],
  })
})

it('keeps fallback markdown links and participant refs as real spans in display order', () => {
  const data = card({ tag: 'markdown_v1', fallback: { tag: 'markdown', property: { elements: [
    txt('Reviewer '), { tag: 'at', property: { user_id: 'reviewer-1', user_name: 'A' } },
    txt(' opened '), { tag: 'link', property: { content: 'run', url: { url: 'https://example.test/run' } } },
  ] } } }, { tag: 'lark_md', content: 'Also [check](https://example.test/check)\nRelease A' })
  const result = normalizeFeishuCard({ content: '[卡片] Card ' + JSON.stringify(data) }, account)
  assert.deepEqual(result.body, [
    { type: 'text', spans: [
      { type: 'text', text: 'Reviewer ' },
      { type: 'mention', ref: 'ref:feishu/synthetic/participant/reviewer-1', label: '@A' },
      { type: 'text', text: ' opened ' },
      { type: 'link', label: 'run', url: 'https://example.test/run' },
    ] },
    { type: 'text', spans: [
      { type: 'text', text: 'Also ' }, { type: 'link', label: 'check', url: 'https://example.test/check' },
    ] },
  ])
  assert.deepEqual(result.links.map(l => l.label), ['run', 'check'])
  assert.match(plainText({ blocks: [result] }), /Reviewer @A opened run/)
})

it('accepts only validated destinations from any URL representation, with no callbacks in public content', () => {
  const data = card({ tag: 'action', actions: [
    { tag: 'button', text: txt('Open run'), multi_url: { pcURL: 'file:///confidential', default_url: 'https://example.test/run' } },
    { tag: 'button', text: txt('Help'), actions: [{ type: 'open_url', action: { pc_url: 'lark://client/help' } }] },
    { tag: 'button', text: txt('Handle'), behaviors: [
      { type: 'callback', value: { content: 'private-callback', url: 'https://example.test/callback' } },
    ] },
    { tag: 'button', text: txt('Broken'), url: { pcURL: 'javascript:never', href: 'https://user:pw@example.test' } },
    { tag: 'button', text: txt('Callback target'), actionType: 'callback', url: 'https://example.test/forbidden-callback' },
  ] }, { tag: 'a', content: 'Unlinked label', href: { url: 'data:text/plain,not-a-link' } })
  const result = normalizeFeishuCard({ content_data: data }, account)
  assert.deepEqual(result.links, [
    { label: 'Open run', url: 'https://example.test/run' },
    { label: 'Help', url: 'lark://client/help' },
  ])
  assert.deepEqual(result.body, [{ type: 'text', spans: [{ type: 'text', text: 'Unlinked label' }] }])
  const publicJson = JSON.stringify(blockSchema.parse(result))
  assert.doesNotMatch(publicJson, /rawJson|callback|file:|javascript:|user:pw|data:text/)
})

it('salvages display text from truncated JSON and ignores action metadata', () => {
  const raw = '[卡片] Broken {"body":{"elements":[{"content":"Recovered \\"source\\""},{' +
    '"behaviors":[{"type":"callback","value":{"content":"private-callback"}}]},' +
    '{"content":"Status：waiting"},{'
  const result = normalizeFeishuCard({ content: raw }, account)
  assert.equal(result.title, 'Broken')
  assert.deepEqual(result.body, [{ type: 'text', spans: [{ type: 'text', text: 'Recovered "source"' }] }])
  assert.deepEqual(result.fields, [{ label: 'Status', value: 'waiting' }])
  assert.doesNotMatch(plainText({ blocks: [result] }), /private-callback|"body"/)
})

it('handles title-only, unknown and unusable structured cards', () => {
  const title = normalizeFeishuCard({ content: '[卡片] Approval' }, account)
  assert.deepEqual(title, { type: 'card', title: 'Approval', body: [], fields: [], links: [] })
  assert.equal(normalizeFeishuCard({ content: '[卡片] Sidebar', content_data: null }, account).title, 'Sidebar')
  const value = normalizeFeishuCard({ content_data: { body: { elements: [{ tag: 'unknown', params: { content: 'secret' } }] } } }, account)
  assert.deepEqual(value, { type: 'card', title: '飞书卡片', body: [], fields: [], links: [] })
  for (const opaque of ['{"metadata":{"content":"private-opaque"}}', '["private-opaque"]']) {
    assert.deepEqual(normalizeFeishuCard({ content: '[卡片] Fallback ' + opaque }, account),
      { type: 'card', title: 'Fallback', body: [], fields: [], links: [] })
  }
})
