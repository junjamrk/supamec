import { useState } from 'react';
import {
  categoryName,
  chats,
  evidenceMessages,
  formatTime,
  primaryAction,
  stripEmoji,
  type Item,
  type Msg,
} from '../model';
import { Badge, Kbd, TextButton } from './bits';

function verdict(item: Item): string {
  const who = item.counterparty && item.counterparty !== '—' ? item.counterparty : '';
  if (item.category === 'approval' && item.group === 'pending' && who) return `${who} 的「${item.title}」等你审批`;
  return item.title;
}

function MsgPreview({ m, onOpen }: { m: Msg; onOpen: () => void }) {
  const chat = chats[m.chat];
  const text = m.body.kind === 'card' ? stripEmoji(m.body.title) : m.body.text;
  return (
    <button
      type="button"
      onClick={onOpen}
      className="group flex w-full items-baseline gap-3 rounded px-2 py-1.5 text-left hover:bg-hover"
    >
      <span className="w-[84px] shrink-0 whitespace-nowrap text-sub num">{formatTime(m.at)}</span>
      <span className="w-28 shrink-0 truncate text-sub">{m.self ? '我' : m.sender}</span>
      <span className="min-w-0 flex-1 truncate">{text}</span>
      <span className="w-32 shrink-0 truncate text-right text-faint group-hover:text-sub">{chat?.name}</span>
    </button>
  );
}

export function Detail({
  item,
  onDone,
  onSnooze,
  onIgnore,
  onRule,
  onOpenConversation,
}: {
  item: Item;
  onDone: () => void;
  onSnooze: () => void;
  onIgnore: () => void;
  onRule: () => void;
  onOpenConversation: (chatId: string, msgId: string) => void;
}) {
  const [drafting, setDrafting] = useState(false);
  const evidence = evidenceMessages(item);
  const action = primaryAction(item);
  const draftChat = evidence[0] ? chats[evidence[0].chat] : undefined;

  return (
    <article className="mx-auto max-w-[680px] px-8 py-7">
      <div className="text-[12px] text-sub">
        {categoryName(item.category)}
        <span className="mx-1.5 text-faint">·</span>
        <span className="font-mono text-[11px]">{item.id}</span>
      </div>
      <h1 className="mt-1.5 text-[19px] leading-snug font-semibold">{verdict(item)}</h1>

      <div className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-1 text-[12.5px]">
        <Badge v={item.verification} />
        {item.group === 'pending' && item.prio <= 1 && (
          <span className={item.prio === 0 ? 'font-semibold text-urgent' : 'text-sub'}>P{item.prio}</span>
        )}
        <span className="text-sub num">首次出现 {item.firstSeen}</span>
      </div>

      <div className="mt-5 flex flex-wrap items-center gap-2">
        {action.kind === 'link' && (
          <a
            href={item.link ?? '#'}
            target="_blank"
            rel="noreferrer"
            className={`rounded-md px-3 py-1.5 text-[13px] font-medium text-white ${item.link ? 'bg-accent hover:opacity-90' : 'pointer-events-none bg-faint'}`}
          >
            {action.label} ↗
          </a>
        )}
        {action.kind === 'draft' && (
          <button
            type="button"
            onClick={() => setDrafting(true)}
            className="rounded-md bg-accent px-3 py-1.5 text-[13px] font-medium text-white hover:opacity-90"
          >
            {action.label}
          </button>
        )}
        {action.kind === 'done' && (
          <button
            type="button"
            onClick={onDone}
            className="rounded-md bg-accent px-3 py-1.5 text-[13px] font-medium text-white hover:opacity-90"
          >
            {action.label}
          </button>
        )}
        <span className="mx-1 h-4 w-px bg-line" />
        <TextButton onClick={onDone}>
          了结 <Kbd>E</Kbd>
        </TextButton>
        <TextButton onClick={onSnooze}>
          稍后 <Kbd>H</Kbd>
        </TextButton>
        <TextButton onClick={onIgnore}>忽略这条</TextButton>
        <TextButton onClick={onRule}>以后这类不用管…</TextButton>
      </div>

      {drafting && (
        <section className="mt-6 rounded-lg border border-line bg-panel p-4">
          <div className="flex items-baseline justify-between text-[12px] text-sub">
            <span>
              以我的身份回复到 <span className="text-ink">{draftChat?.name ?? '原会话'}</span>
            </span>
            {draftChat && draftChat.type !== 1 && <span className="text-warn">群聊 · 所有成员可见</span>}
          </div>
          <textarea
            className="mt-2 h-24 w-full resize-none rounded border border-line bg-paper p-2 text-[13px] outline-none focus:border-accent"
            defaultValue=""
            placeholder="分身起草的回复会出现在这里（P1 接入）"
          />
          <div className="mt-2 flex items-center justify-end gap-2">
            <TextButton onClick={() => setDrafting(false)}>取消</TextButton>
            <button type="button" disabled className="rounded-md bg-faint px-3 py-1.5 text-[13px] text-white">
              以我的身份发送（原型不发送）
            </button>
          </div>
        </section>
      )}

      <section className="mt-8">
        <h2 className="mb-1.5 text-[12px] font-semibold text-sub">
          证据 <span className="font-normal text-faint num">{evidence.length || '无本地消息'}</span>
          <span className="ml-2 font-normal text-faint">
            <Kbd>V</Kbd> 打开第一条
          </span>
        </h2>
        <div className="-mx-2">
          {evidence.map((m) => (
            <MsgPreview key={m.id} m={m} onOpen={() => onOpenConversation(m.chat, m.id)} />
          ))}
        </div>
      </section>

      <section className="mt-6">
        <h2 className="mb-1.5 text-[12px] font-semibold text-sub">查证记录</h2>
        <p className="rounded bg-hover px-3 py-2 font-mono text-[11.5px] leading-relaxed break-all text-ink/80">
          {item.verified || '—'}
        </p>
        {item.sor && <p className="mt-1.5 text-[12px] break-all text-sub">记录系统：{item.sor}</p>}
      </section>

      <section className="mt-6 border-t border-dashed border-line pt-4 text-[12px] text-sub">
        <h2 className="mb-1.5 font-semibold">仅原型可见</h2>
        <div className="flex flex-wrap gap-x-5 gap-y-1">
          <span>豆包：{item.inDoubao.startsWith('Y') ? '列出' : '未列出'}</span>
          <span>旧分身：{item.inOld.startsWith('Y') ? '列出' : '漏报'}</span>
          <span>你已回复：{item.replied || '—'}</span>
        </div>
        {item.label && (
          <div className="mt-2 rounded bg-hover px-3 py-2">
            <div>
              gold 预标注：<span className="text-ink">{item.label}</span> {item.priority} · 把握 {item.confidence || '—'}
            </div>
            {item.evidence && <div className="mt-1 text-ink/80">{item.evidence}</div>}
          </div>
        )}
      </section>
    </article>
  );
}
