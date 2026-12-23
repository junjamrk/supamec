import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { describe, it } from 'node:test'

// 桌面「发送」按钮的缓冲是 5 秒（DeskStore+Outbound.swift 里 startUndo 的默认值）。
// 两种语言都要照实说，否则本人以为还有一分钟可以反悔。
const DESK_UNDO_SECONDS = '5'

function read(path: string) {
  return readFileSync(new URL(path, import.meta.url), 'utf8')
}

/** 客户端是没有类型声明的浏览器模块，按文件地址加载。 */
async function loadWeb<T>(path: string): Promise<T> {
  return await import(new URL(path, import.meta.url).href) as T
}

type WebDelivery = { bindVisibleCard: (ctx: unknown, root: unknown, session: unknown) => void }
type WebMessages = { t: (key: string) => string }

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

/** 浏览器里的撤回卡片：只给它需要的那几个节点，其余由各自的用例控制。 */
function webCard() {
  const hit = { tag: 'hit' }
  const node = (extra: Record<string, unknown> = {}) => ({
    textContent: '', style: {} as Record<string, string>, disabled: false,
    getBoundingClientRect: () => ({ x: 0, y: 0, width: 120, height: 40 }),
    contains: () => true, ...extra,
  })
  const remaining = node()
  const message = node({ textContent: '这句话会自动发出' })
  const bar = node()
  const cancel = node()
  const card = {
    isConnected: true,
    querySelector(selector: string) {
      if (selector === '.mono') return remaining
      if (selector === '.mec-draft-box') return message
      if (selector === '.sx-undo-bar > span') return bar
      return cancel
    },
  }
  Object.defineProperty(globalThis, 'navigator', { value: { language: 'zh-CN', languages: ['zh-CN'] }, configurable: true })
  const document = {
    hidden: true, hasFocus: () => true, documentElement: { dataset: {}, classList: { add() {}, remove() {} } },
    querySelector: () => null, addEventListener() {}, elementFromPoint: () => hit,
  }
  Object.assign(globalThis, {
    document, window: { addEventListener() {} },
    localStorage: { getItem: () => null, setItem() {} },
  })
  return { card, remaining, bar, document, root: { querySelector: () => card } }
}

function undoSession(phase: 'counting' | 'waiting', remainingMs: number) {
  return {
    id: 's1', owner: 'me', canDeliver: true, muted: false, sessionLevel: 2, replyRevision: 'r1', streams: ['st'],
    messages: [{ id: 'm1', mine: false }],
    delivery: { id: 'd1', version: 1, state: 'draft', channel: 'needs', level: 'auto_undo', redLines: [], messageId: 'm1' },
    undo: { phase, remainingMs, visibleMs: 60_000 - remainingMs },
  }
}

const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

describe('撤回倒计时的说法', () => {
  it('卡片不在眼前时倒计时照走，可见上报失败也不谎报暂停', async () => {
    const { card, remaining, root, document } = webCard()
    const { bindVisibleCard } = await loadWeb<WebDelivery>('../../clients/supamec-web/public/session-delivery.js')
    const { t } = await loadWeb<WebMessages>('../../clients/supamec-web/public/i18n.js')
    const session = undoSession('counting', 3_400)
    const ctx = {
      ui: { route: 'view:s1', privacy: false, data: { connection: { mode: 'local' } } },
      state: { room: { id: 's1', owner: 'me', session } },
      apiGet: () => { throw new Error('这一轮不该读会话') },
      apiPost: () => { throw new Error('上报失败') },
      reloadSession: () => {},
    }
    try {
      bindVisibleCard(ctx, root, session)
      assert.equal(remaining.textContent, '0:04')

      // 窗口在后面，Core 仍在按真实时间计时，卡片上的秒数必须继续走。
      await wait(1_200)
      assert.equal(remaining.textContent, '0:03')
      assert.notEqual(remaining.textContent, t('delivery_paused'))

      // 卡片回到眼前，这一次可见上报失败，倒计时仍然照走。
      document.hidden = false
      await wait(600)
      assert.notEqual(remaining.textContent, t('delivery_paused'))
      assert.equal(remaining.textContent, '0:02')
    } finally {
      card.isConnected = false
      await wait(300)
    }
  })

  it('真的靠可见时长计时时，上报失败仍然照实说已暂停', async () => {
    const { card, remaining, root, document } = webCard()
    const { bindVisibleCard } = await loadWeb<WebDelivery>('../../clients/supamec-web/public/session-delivery.js')
    const { t } = await loadWeb<WebMessages>('../../clients/supamec-web/public/i18n.js')
    document.hidden = false
    const session = undoSession('waiting', 30_000)
    const ctx = {
      ui: { route: 'view:s1', privacy: false, data: { connection: { mode: 'local' } } },
      state: { room: { id: 's1', owner: 'me', session } },
      apiGet: () => { throw new Error('这一轮不该读会话') },
      apiPost: () => { throw new Error('上报失败') },
      reloadSession: () => {},
    }
    try {
      bindVisibleCard(ctx, root, session)
      assert.equal(remaining.textContent, '0:30')
      await wait(600)
      assert.equal(remaining.textContent, t('delivery_paused'))
    } finally {
      card.isConnected = false
      await wait(300)
    }
  })

  it('Mac 的撤回卡片不再在临时错误时说计时暂停', () => {
    const delivery = read('../../clients/supamec-mac/Sources/SupaMecClient/NativeRoomDelivery.swift')
    assert.doesNotMatch(delivery, /NativeRoomNotice\("delivery_paused"\)/u, '临时错误仍在谎报计时暂停')
    const model = read('../../clients/supamec-mac/Sources/SupaMecClient/NativeRoomModel.swift')
    assert.match(model, /undoDeadline/u, '本地截止时间没有记下来')
    const card = read('../../clients/supamec-mac/Sources/SupaMecClient/NativeRoomReview.swift')
    assert.match(card, /room\.undoRemainingMs/u, '卡片上的秒数仍然只跟着可见时的上报走')
  })
})
