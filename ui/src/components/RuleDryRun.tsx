import { useMemo, useState } from 'react';
import { categoryName, chats, evidenceMessages, items, type Item } from '../model';

export function RuleDryRun({ item, onClose, onEnable }: { item: Item; onClose: () => void; onEnable: (ids: string[]) => void }) {
  const source = evidenceMessages(item)[0];
  const sourceChat = source ? chats[source.chat] : undefined;
  const [scope, setScope] = useState<'category+source' | 'category'>('category+source');

  const matched = useMemo(() => {
    return items.filter((it) => {
      if (it.category !== item.category) return false;
      if (scope === 'category') return true;
      if (item.counterparty && item.counterparty !== '—' && it.counterparty === item.counterparty) return true;
      return Boolean(sourceChat && evidenceMessages(it).some((m) => m.chat === sourceChat.id));
    });
  }, [item, scope, sourceChat]);

  const collateral = matched.filter((it) => it.id !== item.id && it.group === 'pending');
  const sourceLabel = item.counterparty && item.counterparty !== '—' ? item.counterparty : sourceChat?.name ?? '同一来源';

  return (
    <div className="fixed inset-0 z-50 flex items-start justify-center bg-ink/15 pt-[12vh]" onMouseDown={onClose}>
      <div className="w-[600px] rounded-xl border border-line bg-panel p-5 shadow-[0_12px_40px_rgba(0,0,0,0.12)]" onMouseDown={(e) => e.stopPropagation()}>
        <h2 className="text-[15px] font-semibold">以后这类不用管</h2>
        <p className="mt-1 text-[12.5px] text-sub">规则先在 gold 窗口上试算，确认后才生效，可在设置里停用。</p>

        <div className="mt-4 space-y-1.5 text-[13px]">
          <label className="flex items-center gap-2">
            <input type="radio" checked={scope === 'category+source'} onChange={() => setScope('category+source')} />
            {categoryName(item.category)}，且来自「{sourceLabel}」
          </label>
          <label className="flex items-center gap-2">
            <input type="radio" checked={scope === 'category'} onChange={() => setScope('category')} />
            所有{categoryName(item.category)}类
          </label>
        </div>

        <div className="mt-4 rounded bg-hover px-3 py-2.5 text-[12.5px]">
          <div className="flex justify-between">
            <span>窗口内匹配</span>
            <span className="num">{matched.length} 条</span>
          </div>
          <div className={`mt-1 flex justify-between ${collateral.length ? 'text-urgent' : 'text-ok'}`}>
            <span>其中仍需你处理（会被误伤）</span>
            <span className="num">{collateral.length} 条</span>
          </div>
          {collateral.slice(0, 4).map((it) => (
            <div key={it.id} className="mt-1 truncate pl-3 text-ink/80">
              {it.title}
            </div>
          ))}
        </div>

        <div className="mt-5 flex items-center justify-end gap-2">
          <button type="button" onClick={onClose} className="rounded px-3 py-1.5 text-sub hover:bg-hover">
            返回
          </button>
          <button
            type="button"
            disabled={collateral.length > 0}
            onClick={() => onEnable(matched.map((m) => m.id))}
            className={`rounded-md px-3 py-1.5 font-medium text-white ${collateral.length ? 'bg-faint' : 'bg-accent hover:opacity-90'}`}
          >
            {collateral.length ? '先收窄规则' : `启用规则，隐藏 ${matched.length} 条`}
          </button>
        </div>
      </div>
    </div>
  );
}
