import { useEffect, useRef } from 'react';
import { chatMessages, chats, formatTime, stripEmoji, type Msg } from '../model';

function Body({ m }: { m: Msg }) {
  if (m.body.kind === 'card') {
    return (
      <div className="mt-1 max-w-[520px] rounded-md border border-line bg-panel px-3 py-2">
        <div className="font-medium">{stripEmoji(m.body.title) || '卡片'}</div>
        {m.body.lines.map((l, i) => (
          <div key={i} className="mt-0.5 text-[12.5px] text-sub">
            {l}
          </div>
        ))}
      </div>
    );
  }
  return <div className="mt-0.5 leading-relaxed break-words whitespace-pre-wrap">{m.body.text}</div>;
}

export function Conversation({ chatId, focusId, backLabel, onBack }: { chatId: string; focusId: string; backLabel: string; onBack: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  const list = chatMessages(chatId);
  const chat = chats[chatId];
  useEffect(() => {
    ref.current?.querySelector('[data-focus="true"]')?.scrollIntoView({ block: 'center' });
  }, [chatId, focusId]);

  return (
    <div className="flex h-full flex-col">
      <header className="flex items-baseline justify-between border-b border-line px-6 py-3">
        <button type="button" onClick={onBack} className="text-[12.5px] text-accent hover:underline">
          ← {backLabel}
          <span className="ml-1.5 text-faint">Esc</span>
        </button>
        <div className="text-[12.5px]">
          <span className="font-medium">{chat?.name}</span>
          <span className="ml-2 text-faint num">本地 {list.length} 条</span>
        </div>
      </header>
      <div ref={ref} className="flex-1 overflow-y-auto px-6 py-4">
        {list.map((m) => (
          <div
            key={m.id}
            data-focus={m.id === focusId}
            className={`-mx-2 rounded px-2 py-2 ${m.id === focusId ? 'bg-select' : ''}`}
          >
            <div className="text-[12px]">
              <span className={m.self ? 'font-semibold text-accent' : 'font-medium'}>{m.self ? '我' : m.sender}</span>
              <span className="ml-2 text-faint num">{formatTime(m.at)}</span>
            </div>
            <Body m={m} />
          </div>
        ))}
        <p className="py-6 text-center text-[12px] text-faint">原型只载入证据前后 3 小时的消息</p>
      </div>
    </div>
  );
}
