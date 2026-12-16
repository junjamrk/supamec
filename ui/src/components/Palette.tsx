import { useEffect, useMemo, useRef, useState } from 'react';
import { categoryName, chats, items } from '../model';

type Result = { key: string; title: string; meta: string; run: () => void };

export function Palette({
  onClose,
  onOpenItem,
  onOpenChat,
}: {
  onClose: () => void;
  onOpenItem: (id: string) => void;
  onOpenChat: (chatId: string) => void;
}) {
  const [q, setQ] = useState('');
  const [cursor, setCursor] = useState(0);
  const [answer, setAnswer] = useState<string | null>(null);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => input.current?.focus(), []);

  const results = useMemo<Result[]>(() => {
    const query = q.trim().toLowerCase();
    const out: Result[] = [];
    if (query) {
      out.push({
        key: 'ask',
        title: `问分身：${q.trim()}`,
        meta: 'chief',
        run: () => setAnswer(q.trim()),
      });
    }
    for (const it of items) {
      if (it.group === 'noise') continue;
      const hay = `${it.title} ${it.counterparty} ${it.id}`.toLowerCase();
      if (!query || hay.includes(query)) {
        out.push({ key: it.id, title: it.title, meta: `${categoryName(it.category)} · ${it.id}`, run: () => onOpenItem(it.id) });
      }
    }
    if (query) {
      for (const c of Object.values(chats)) {
        if (c.name.toLowerCase().includes(query)) {
          out.push({ key: `chat:${c.id}`, title: c.name, meta: '会话', run: () => onOpenChat(c.id) });
        }
      }
    }
    return out.slice(0, 12);
  }, [q, onOpenItem, onOpenChat]);

  return (
    <div className="fixed inset-0 z-50 flex items-start justify-center bg-ink/15 pt-[14vh]" onMouseDown={onClose}>
      <div
        className="w-[620px] overflow-hidden rounded-xl border border-line bg-panel shadow-[0_12px_40px_rgba(0,0,0,0.12)]"
        onMouseDown={(e) => e.stopPropagation()}
      >
        <input
          ref={input}
          value={q}
          onChange={(e) => {
            setQ(e.target.value);
            setCursor(0);
            setAnswer(null);
          }}
          onKeyDown={(e) => {
            if (e.key === 'Escape') onClose();
            if (e.key === 'ArrowDown') {
              e.preventDefault();
              setCursor((c) => Math.min(c + 1, results.length - 1));
            }
            if (e.key === 'ArrowUp') {
              e.preventDefault();
              setCursor((c) => Math.max(c - 1, 0));
            }
            if (e.key === 'Enter' && !e.nativeEvent.isComposing) results[cursor]?.run();
          }}
          placeholder="找事项、会话，或直接问分身"
          className="w-full border-b border-line px-4 py-3 text-[14px] outline-none"
        />
        {answer ? (
          <div className="px-4 py-4 text-[13px]">
            <div className="text-[12px] text-sub">问：{answer}</div>
            <div className="mt-2 text-sub">
              原型阶段没有接入 chief。P1 里，这里的回答只基于账本和新鲜查证，结论先行，每条状态都带查证时间。
            </div>
          </div>
        ) : (
          <ul className="max-h-[380px] overflow-y-auto py-1">
            {results.map((r, i) => (
              <li
                key={r.key}
                onMouseEnter={() => setCursor(i)}
                onClick={r.run}
                className={`flex cursor-default items-baseline justify-between gap-4 px-4 py-2 ${i === cursor ? 'bg-select' : ''}`}
              >
                <span className="min-w-0 flex-1 truncate">{r.title}</span>
                <span className="shrink-0 text-[12px] text-faint">{r.meta}</span>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}
