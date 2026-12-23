// 回环预览使用现有会话的本人写入入口。正式界面保持原样。
import { labelControl, bindLabel } from '/proto/ai-label.js'
import { conversationPage as base } from '/conversation-ui.js?base'
export { feedPage } from '/conversation-ui.js?base'

export function conversationPage(ctx, session) {
  if (!ctx.ui.data.can?.sessions || ctx.ui.data.connection?.mode !== 'local') return base(ctx, session)
  const content = base({ ...ctx,
    frame: (hud, stream, bar, inspector) => ctx.frame(hud, stream, bar,
      labelControl(session.aiLabel !== false) + (inspector || '')),
  }, session)
  return { ...content, bind(root) {
    content.bind?.(root)
    bindLabel(root, session.id, aiLabel => ctx.patchSession(session.id, { aiLabel }))
  } }
}
