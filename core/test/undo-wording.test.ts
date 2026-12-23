import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { describe, it } from 'node:test'

// 桌面「发送」按钮的缓冲是 5 秒（DeskStore+Outbound.swift 里 startUndo 的默认值）。
// 两种语言都要照实说，否则本人以为还有一分钟可以反悔。
const DESK_UNDO_SECONDS = '5'

function read(path: string) {
  return readFileSync(new URL(path, import.meta.url), 'utf8')
}

describe('撤回时长的说法', () => {
  it('桌面撤回提示在每种语言里都说同一个真实秒数', () => {
    const sources = {
      'public/i18n.js': [...read('../../clients/supamec-web/public/i18n.js')
        .matchAll(/desk_undo_hint: "([^"]*)"/gu)].map(match => match[1]!),
      'SessionResources.json': [...read('../../clients/supamec-mac/Sources/SupaMecClient/Resources/SessionResources.json')
        .matchAll(/"desk_undo_hint":"([^"]*)"/gu)].map(match => match[1]!),
    }
    for (const [name, hints] of Object.entries(sources)) {
      assert.ok(hints.length >= 2, name + ' 少了语言')
      for (const hint of hints) {
        assert.deepEqual(hint.match(/\d+/gu), [DESK_UNDO_SECONDS], name + ' 的「' + hint + '」与按钮实际等待不符')
      }
    }
  })
})
