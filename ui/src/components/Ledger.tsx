import { useEffect, useRef } from 'react';
import { categoryName, shortTime, type Group, type Item } from '../model';
import { Badge, Prio } from './bits';

export type Row =
  | { kind: 'group'; key: string; group: Group; label: string; count: number; collapsed: boolean }
  | { kind: 'batch'; key: string; items: Item[]; expanded: boolean }
  | { kind: 'item'; key: string; item: Item; child: boolean };

export function Ledger({
  rows,
  selected,
  onSelect,
  onToggle,
  footer,
}: {
  rows: Row[];
  selected: string | null;
  onSelect: (key: string) => void;
  onToggle: (key: string) => void;
  footer: React.ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    ref.current?.querySelector('[data-selected="true"]')?.scrollIntoView({ block: 'nearest' });
  }, [selected]);

  return (
    <div ref={ref} className="h-full overflow-y-auto" role="listbox" aria-label="账本">
      {rows.map((row) => {
        if (row.kind === 'group') {
          return (
            <button
              key={row.key}
              type="button"
              onClick={() => onToggle(row.key)}
              className="sticky top-0 z-10 flex w-full items-baseline gap-2 border-b border-line bg-paper/95 px-4 pt-4 pb-1.5 text-left backdrop-blur"
            >
              <span className="text-[12px] font-semibold tracking-wide text-ink">{row.label}</span>
              <span className="text-[12px] text-faint num">{row.count}</span>
              {row.collapsed && <span className="text-[12px] text-faint">· 已收起</span>}
            </button>
          );
        }
        if (row.kind === 'batch') {
          const first = row.items[0]!;
          const isSel = selected === row.key;
          return (
            <div
              key={row.key}
              role="option"
              aria-selected={isSel}
              data-selected={isSel}
              onClick={() => onSelect(row.key)}
              onDoubleClick={() => onToggle(row.key)}
              className={`flex h-9 cursor-default items-center gap-3 px-4 ${isSel ? 'bg-select' : 'hover:bg-hover'}`}
            >
              <Prio item={first} />
              <span className="min-w-0 flex-1 truncate">
                <span className="text-sub">{row.expanded ? '▾' : '▸'} </span>
                {row.key}
                <span className="text-sub"> · {row.items.length} 单</span>
              </span>
              <span className="w-[88px] truncate text-sub">{categoryName(first.category)}</span>
              <span className="w-[78px] text-right whitespace-nowrap text-sub num">{shortTime(first.firstSeen)}</span>
              <span className="w-[84px] text-right text-[12px]">
                <Badge v={first.verification} compact />
              </span>
            </div>
          );
        }
        const { item } = row;
        const isSel = selected === row.key;
        return (
          <div
            key={row.key}
            role="option"
            aria-selected={isSel}
            data-selected={isSel}
            onClick={() => onSelect(row.key)}
            className={`flex h-9 cursor-default items-center gap-3 px-4 ${isSel ? 'bg-select' : 'hover:bg-hover'} ${
              item.prio === 0 && item.group === 'pending' ? 'shadow-[inset_2px_0_0_var(--color-urgent)]' : ''
            }`}
          >
            <Prio item={item} />
            <span className={`min-w-0 flex-1 truncate ${row.child ? 'pl-4 text-ink/90' : ''}`}>{item.title}</span>
            <span className="w-[88px] truncate text-sub">{item.counterparty === '—' ? '' : item.counterparty}</span>
            <span className="w-[78px] text-right whitespace-nowrap text-sub num">{shortTime(item.firstSeen)}</span>
            <span className="w-[84px] text-right text-[12px]">
              <Badge v={item.verification} compact />
            </span>
          </div>
        );
      })}
      <div className="px-4 py-6 text-[12px] text-faint">{footer}</div>
    </div>
  );
}
