import type { ReactNode } from 'react';
import type { Item, Verification } from '../model';

export function Badge({ v, compact = false }: { v: Verification; compact?: boolean }) {
  if (v.state === 'fresh') {
    return (
      <span className="inline-flex items-center gap-1.5 whitespace-nowrap text-ok num" title={`已查证 ${v.at}`}>
        <span className="h-1.5 w-1.5 rounded-full bg-ok" aria-hidden />
        {compact ? `查证 ${v.at.slice(-5)}` : `${v.text} · ${v.at} 查证`}
      </span>
    );
  }
  if (v.state === 'failed') {
    return (
      <span className="inline-flex items-center gap-1.5 whitespace-nowrap text-warn">
        <span className="h-1.5 w-1.5 rounded-full border border-warn" aria-hidden />
        {compact ? '无法查证' : v.text}
      </span>
    );
  }
  return (
    <span className="inline-flex items-center gap-1.5 whitespace-nowrap text-faint">
      <span className="h-1.5 w-1.5 rounded-full border border-faint" aria-hidden />
      未查证
    </span>
  );
}

export function Prio({ item }: { item: Item }) {
  if (item.group !== 'pending') return <span className="w-6" />;
  if (item.prio === 0) return <span className="w-6 font-semibold text-urgent num">P0</span>;
  if (item.prio === 1) return <span className="w-6 text-sub num">P1</span>;
  return <span className="w-6" />;
}

export function Kbd({ children }: { children: ReactNode }) {
  return (
    <kbd className="rounded border border-line bg-panel px-1 font-mono text-[11px] text-sub">{children}</kbd>
  );
}

export function TextButton({ children, onClick, title }: { children: ReactNode; onClick: () => void; title?: string }) {
  return (
    <button
      type="button"
      title={title}
      onClick={onClick}
      className="rounded px-1.5 py-0.5 text-sub hover:bg-hover hover:text-ink"
    >
      {children}
    </button>
  );
}
