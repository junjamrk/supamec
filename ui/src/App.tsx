import { useCallback, useEffect, useMemo, useState } from 'react';
import { Badge, Kbd } from './components/bits';
import { Conversation } from './components/Conversation';
import { Detail } from './components/Detail';
import { Ledger, type Row } from './components/Ledger';
import { Palette } from './components/Palette';
import { RuleDryRun } from './components/RuleDryRun';
import { chatMessages, evidenceMessages, items as baseItems, type Group, type Item } from './model';

type Override = { group: Group | 'snoozed' | 'ignored'; note: string };
type View = { mode: 'ledger' } | { mode: 'conversation'; chatId: string; focusId: string };

const GROUPS: { group: Group; label: string }[] = [
  { group: 'pending', label: '需要你' },
  { group: 'waiting', label: '等别人' },
  { group: 'done', label: '已了结' },
  { group: 'life', label: '生活' },
  { group: 'noise', label: '噪音（已过滤）' },
];

export function App() {
  const [overrides, setOverrides] = useState<Record<string, Override>>({});
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({ 'group:done': true, 'group:life': true, 'group:noise': true });
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [selected, setSelected] = useState<string | null>(null);
  const [view, setView] = useState<View>({ mode: 'ledger' });
  const [palette, setPalette] = useState(false);
  const [rule, setRule] = useState<Item | null>(null);
  const [toast, setToast] = useState<{ text: string; undo?: () => void } | null>(null);

  const itemsNow = useMemo(
    () =>
      baseItems.map((it) => {
        const o = overrides[it.id];
        return o ? { ...it, group: o.group as Group, overrideNote: o.note } : { ...it, overrideNote: '' };
      }),
    [overrides],
  );
  const hiddenCount = itemsNow.filter((it) => (it.group as string) === 'snoozed' || (it.group as string) === 'ignored').length;

  const rows = useMemo<Row[]>(() => {
    const out: Row[] = [];
    for (const { group, label } of GROUPS) {
      const list = itemsNow
        .filter((it) => it.group === group)
        .sort((a, b) => a.prio - b.prio || a.category.localeCompare(b.category) || a.id.localeCompare(b.id));
      if (group === 'noise' && list.length === 0) continue;
      const gk = `group:${group}`;
      out.push({ kind: 'group', key: gk, group, label, count: list.length, collapsed: Boolean(collapsed[gk]) });
      if (collapsed[gk]) continue;
      const seen = new Set<string>();
      for (const it of list) {
        const siblings = it.batchKey ? list.filter((x) => x.batchKey === it.batchKey) : [];
        if (group === 'pending' && it.batchKey && siblings.length > 1) {
          if (seen.has(it.batchKey)) continue;
          seen.add(it.batchKey);
          const isOpen = Boolean(expanded[it.batchKey]);
          out.push({ kind: 'batch', key: it.batchKey, items: siblings, expanded: isOpen });
          if (isOpen) for (const s of siblings) out.push({ kind: 'item', key: s.id, item: s, child: true });
          continue;
        }
        out.push({ kind: 'item', key: it.id, item: it, child: false });
      }
    }
    return out;
  }, [itemsNow, collapsed, expanded]);

  const selectable = rows.filter((r) => r.kind !== 'group');
  const selectedRow = rows.find((r) => r.key === selected && r.kind !== 'group');
  const selectedItem =
    selectedRow?.kind === 'item' ? selectedRow.item : selectedRow?.kind === 'batch' ? selectedRow.items[0] : undefined;

  useEffect(() => {
    if (!selected && selectable[0]) setSelected(selectable[0].key);
  }, [selected, selectable]);

  // Prototype deep link: #G018 selects an item, #G018:v opens its first evidence conversation.
  useEffect(() => {
    const [id, mode] = location.hash.slice(1).split(':');
    const it = baseItems.find((x) => x.id === id);
    if (!it) return;
    if (it.batchKey) setExpanded((x) => ({ ...x, [it.batchKey!]: true }));
    setCollapsed((c) => ({ ...c, [`group:${it.group}`]: false }));
    setSelected(it.id);
    const first = evidenceMessages(it)[0];
    if (mode === 'v' && first) setView({ mode: 'conversation', chatId: first.chat, focusId: first.id });
  }, []);

  const move = useCallback(
    (delta: number) => {
      const idx = selectable.findIndex((r) => r.key === selected);
      const next = selectable[Math.max(0, Math.min(selectable.length - 1, idx + delta))];
      if (next) setSelected(next.key);
    },
    [selectable, selected],
  );

  const apply = useCallback(
    (ids: string[], o: Override, text: string) => {
      const prev = Object.fromEntries(ids.map((id) => [id, overrides[id]]));
      const idx = selectable.findIndex((r) => r.key === selected);
      setOverrides((cur) => ({ ...cur, ...Object.fromEntries(ids.map((id) => [id, o])) }));
      const next = selectable.slice(idx + 1).find((r) => !(r.kind === 'item' && ids.includes(r.item.id)));
      setSelected(next?.key ?? null);
      setToast({
        text,
        undo: () =>
          setOverrides((cur) => {
            const copy = { ...cur };
            for (const id of ids) {
              if (prev[id]) copy[id] = prev[id]!;
              else delete copy[id];
            }
            return copy;
          }),
      });
    },
    [overrides, selectable, selected],
  );

  const targetIds = useCallback((): string[] => {
    if (selectedRow?.kind === 'batch') return selectedRow.items.map((i) => i.id);
    if (selectedRow?.kind === 'item') return [selectedRow.item.id];
    return [];
  }, [selectedRow]);

  const done = useCallback(() => {
    const ids = targetIds();
    if (ids.length) apply(ids, { group: 'done', note: '本人手动标记' }, `已了结 ${ids.length} 条`);
  }, [apply, targetIds]);
  const snooze = useCallback(() => {
    const ids = targetIds();
    if (ids.length) apply(ids, { group: 'snoozed', note: '稍后' }, `已推迟 ${ids.length} 条到明早 9:30`);
  }, [apply, targetIds]);
  const ignore = useCallback(() => {
    const ids = targetIds();
    if (ids.length) apply(ids, { group: 'ignored', note: '忽略这条' }, `已忽略 ${ids.length} 条`);
  }, [apply, targetIds]);

  const openFirstEvidence = useCallback(() => {
    const first = selectedItem ? evidenceMessages(selectedItem)[0] : undefined;
    if (first) setView({ mode: 'conversation', chatId: first.chat, focusId: first.id });
  }, [selectedItem]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setPalette((p) => !p);
        return;
      }
      const tag = (e.target as HTMLElement).tagName;
      if (palette || rule || tag === 'INPUT' || tag === 'TEXTAREA' || e.isComposing) return;
      if (e.key === 'Escape' && view.mode === 'conversation') return setView({ mode: 'ledger' });
      if (view.mode !== 'ledger') return;
      const k = e.key.toLowerCase();
      if (k === 'j' || e.key === 'ArrowDown') (e.preventDefault(), move(1));
      else if (k === 'k' || e.key === 'ArrowUp') (e.preventDefault(), move(-1));
      else if (e.key === 'ArrowRight' && selectedRow?.kind === 'batch') setExpanded((x) => ({ ...x, [selectedRow.key]: true }));
      else if (e.key === 'ArrowLeft' && selectedRow?.kind === 'batch') setExpanded((x) => ({ ...x, [selectedRow.key]: false }));
      else if (k === 'e') done();
      else if (k === 'h') snooze();
      else if (k === 'v') openFirstEvidence();
      else if (k === 'z' && toast?.undo) (toast.undo(), setToast(null));
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [palette, rule, view, move, selectedRow, done, snooze, openFirstEvidence, toast]);

  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => setToast(null), 6000);
    return () => clearTimeout(t);
  }, [toast]);

  const pendingCount = itemsNow.filter((i) => i.group === 'pending').length;

  return (
    <div className="flex h-full flex-col">
      <header className="flex h-11 shrink-0 items-center justify-between border-b border-line bg-panel px-4">
        <div className="flex items-baseline gap-3">
          <span className="text-[14px] font-semibold">账本</span>
          <span className="text-[12px] text-sub num">12 月 3 日 15:00 · gold 窗口回放</span>
        </div>
        <div className="flex items-center gap-4 text-[12px] text-sub">
          <span className="flex items-center gap-1.5">
            <span className="h-1.5 w-1.5 rounded-full bg-ok" />
            larkx 在线
          </span>
          <span className="num">今日代发 0</span>
          <button type="button" className="rounded border border-line px-2 py-0.5 hover:bg-hover">
            Stop
          </button>
          <button type="button" onClick={() => setPalette(true)} className="flex items-center gap-1 hover:text-ink">
            搜索与问答 <Kbd>⌘K</Kbd>
          </button>
        </div>
      </header>

      <main className="flex min-h-0 flex-1">
        <section className="w-[640px] shrink-0 border-r border-line">
          <Ledger
            rows={rows}
            selected={selected}
            onSelect={setSelected}
            onToggle={(key) =>
              key.startsWith('group:')
                ? setCollapsed((c) => ({ ...c, [key]: !c[key] }))
                : setExpanded((x) => ({ ...x, [key]: !x[key] }))
            }
            footer={
              <span>
                {pendingCount === 0 ? '没有需要你的事。' : null} 稍后与已忽略 {hiddenCount} 条 · <Kbd>J</Kbd>/<Kbd>K</Kbd> 移动{' '}
                <Kbd>→</Kbd> 展开批次 <Kbd>E</Kbd> 了结 <Kbd>H</Kbd> 稍后 <Kbd>Z</Kbd> 撤销
              </span>
            }
          />
        </section>

        <section className="min-w-0 flex-1 overflow-y-auto bg-panel">
          {view.mode === 'conversation' ? (
            <Conversation
              chatId={view.chatId}
              focusId={view.focusId}
              backLabel={`回到 ${selectedItem?.id ?? '账本'}`}
              onBack={() => setView({ mode: 'ledger' })}
            />
          ) : selectedRow?.kind === 'batch' ? (
            <div className="mx-auto max-w-[680px] px-8 py-7">
              <div className="text-[12px] text-sub">审批 · 批次</div>
              <h1 className="mt-1.5 text-[19px] font-semibold">
                {selectedRow.key} · {selectedRow.items.length} 单等你审批
              </h1>
              <ul className="mt-5 divide-y divide-line border-y border-line">
                {selectedRow.items.map((it) => (
                  <li key={it.id} className="flex items-center gap-3 py-2">
                    <span className="w-28 truncate">{it.counterparty}</span>
                    <span className="min-w-0 flex-1 truncate text-sub">{it.title}</span>
                    <span className="text-[12px]">
                      <Badge v={it.verification} compact />
                    </span>
                    <button
                      type="button"
                      className="text-[12.5px] text-accent hover:underline"
                      onClick={() => {
                        setExpanded((x) => ({ ...x, [selectedRow.key]: true }));
                        setSelected(it.id);
                      }}
                    >
                      逐单处理
                    </button>
                  </li>
                ))}
              </ul>
              <p className="mt-3 text-[12px] text-sub">
                <Kbd>→</Kbd> 展开到左侧逐单处理；<Kbd>E</Kbd> 将整批标为了结。
              </p>
            </div>
          ) : selectedItem ? (
            <Detail
              key={selectedItem.id}
              item={selectedItem}
              onDone={done}
              onSnooze={snooze}
              onIgnore={ignore}
              onRule={() => setRule(selectedItem)}
              onOpenConversation={(chatId, msgId) => setView({ mode: 'conversation', chatId, focusId: msgId })}
            />
          ) : (
            <div className="flex h-full items-center justify-center text-sub">没有需要你的事。</div>
          )}
        </section>
      </main>

      {palette && (
        <Palette
          onClose={() => setPalette(false)}
          onOpenItem={(id) => {
            const it = baseItems.find((x) => x.id === id);
            if (it?.batchKey) setExpanded((x) => ({ ...x, [it.batchKey!]: true }));
            if (it) setCollapsed((c) => ({ ...c, [`group:${it.group}`]: false }));
            setSelected(id);
            setView({ mode: 'ledger' });
            setPalette(false);
          }}
          onOpenChat={(chatId) => {
            const first = chatMessages(chatId)[0];
            if (first) setView({ mode: 'conversation', chatId, focusId: first.id });
            setPalette(false);
          }}
        />
      )}
      {rule && (
        <RuleDryRun
          item={rule}
          onClose={() => setRule(null)}
          onEnable={(ids) => {
            setRule(null);
            apply(ids, { group: 'ignored', note: '规则' }, `规则已启用，隐藏 ${ids.length} 条`);
          }}
        />
      )}
      {toast && (
        <div className="fixed bottom-5 left-1/2 flex -translate-x-1/2 items-center gap-3 rounded-lg bg-ink px-4 py-2 text-[12.5px] text-white">
          {toast.text}
          {toast.undo && (
            <button
              type="button"
              className="text-white/70 hover:text-white"
              onClick={() => {
                toast.undo?.();
                setToast(null);
              }}
            >
              撤销 Z
            </button>
          )}
        </div>
      )}
    </div>
  );
}
