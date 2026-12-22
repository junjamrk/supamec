// 原型复用现有的会话结果。没有操作按钮，也不进入发信卡片。
import { item } from '/session-view.js'
import { conversationPage as room } from '/conversation-ui.js?base'
export { feedPage } from '/conversation-ui.js?base'

export function replySuggestion(esc, id, results = []) {
  const note = results.find(r => r.kind === 'suggestion' && r.session && r.sessionId === id && r.id === 'missed-replies/' + id)
  if (!note) return ''
  const text = item({ title: esc(note.title), desc: esc(note.text) })
  return `<section class="sx-auto-results"><article>${text}</article></section>`
}

// 回环预览从会话详情读取。正式客户端的会话模块保留原样。
export function conversationPage(ctx, session) {
  const note = replySuggestion(ctx.esc, session.id, session.results)
  if (!note) return room(ctx, session)
  return room({ ...ctx, frame: (hud, stream, ...rest) => ctx.frame(hud, stream + note, ...rest) }, session)
}
