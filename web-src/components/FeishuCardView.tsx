import React, { useState } from 'react';
import { Check, Code2, Copy, ExternalLink, Layers } from 'lucide-react';
import type { ParsedFeishuCard } from '../utils/feishuCardParser';
import { InlineChatImage } from './ImageLightbox';

export interface FeishuCardViewProps {
  readonly card: ParsedFeishuCard;
  readonly feishuDeepLink?: string;
  readonly onOpenImage?: (src: string, alt?: string) => void;
}

function renderCardMarkdownInline(text: string): React.ReactNode[] {
  const nodes: React.ReactNode[] = [];
  const re =
    /(`[^`\n]+`|\[([^\]]+)\]\((https?:\/\/[^\s)]+|lark:\/\/[^\s)]+)\)|\*\*([^*\n]+)\*\*|https?:\/\/[^\s<>()]+)/g;
  let last = 0;
  let match: RegExpExecArray | null = null;
  let seq = 0;

  while ((match = re.exec(text)) !== null) {
    if (match.index > last) {
      nodes.push(text.slice(last, match.index));
    }
    const full = match[0];
    if (full.startsWith('`') && full.endsWith('`')) {
      nodes.push(
        <code
          key={`ck_${seq++}`}
          className="px-1.5 py-0.5 rounded bg-paper-hover dark:bg-graphite-hover border border-hairline-light dark:border-white/10 font-mono text-[11.5px] text-ink-strong dark:text-chalk-ink"
        >
          {full.slice(1, -1)}
        </code>,
      );
    } else if (match[2] && match[3]) {
      nodes.push(
        <a
          key={`cl_${seq++}`}
          href={match[3]}
          target="_blank"
          rel="noreferrer"
          className="inline-flex items-center gap-0.5 text-mint-ink dark:text-calibrated-mint hover:underline underline-offset-2"
        >
          <span>{match[2]}</span>
          <ExternalLink className="w-3 h-3 shrink-0 inline" strokeWidth={1.5} />
        </a>,
      );
    } else if (match[4]) {
      nodes.push(
        <strong
          key={`cb_${seq++}`}
          className="font-semibold text-ink-strong dark:text-chalk-ink"
        >
          {match[4]}
        </strong>,
      );
    } else {
      nodes.push(
        <a
          key={`cu_${seq++}`}
          href={full}
          target="_blank"
          rel="noreferrer"
          className="inline-flex items-center gap-0.5 font-mono text-[11.5px] text-mint-ink dark:text-calibrated-mint hover:underline break-all"
        >
          <span>{full.length > 42 ? `${full.slice(0, 40)}...` : full}</span>
          <ExternalLink className="w-3 h-3 shrink-0 inline" strokeWidth={1.5} />
        </a>,
      );
    }
    last = match.index + full.length;
  }
  if (last < text.length) {
    nodes.push(text.slice(last));
  }
  return nodes;
}

export const FeishuCardView: React.FC<FeishuCardViewProps> = ({
  card,
  feishuDeepLink,
  onOpenImage,
}) => {
  const [showRawJson, setShowRawJson] = useState(false);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  const headerStripeCls =
    card.tone === 'vermilion'
      ? 'bg-vermilion-ink/10 dark:bg-muted-vermilion/14 border-b border-vermilion-ink/20 dark:border-muted-vermilion/25 text-vermilion-ink dark:text-muted-vermilion'
      : card.tone === 'amber'
        ? 'bg-amber-ink/10 dark:bg-safety-amber/14 border-b border-amber-ink/20 dark:border-safety-amber/25 text-amber-ink dark:text-safety-amber'
        : card.tone === 'mint'
          ? 'bg-mint-ink/10 dark:bg-calibrated-mint/14 border-b border-mint-ink/20 dark:border-calibrated-mint/25 text-mint-ink dark:text-calibrated-mint'
          : 'bg-paper-hover/80 dark:bg-white/4 border-b border-hairline-light dark:border-white/8 text-ink-strong dark:text-chalk-ink';

  const handleCopyValue = (key: string, val: string) => {
    void navigator.clipboard?.writeText(val);
    setCopiedKey(key);
    window.setTimeout(() => {
      setCopiedKey((prev) => (prev === key ? null : prev));
    }, 1400);
  };

  return (
    <div className="w-full max-w-[520px] rounded-xl border border-hairline-light dark:border-white/10 bg-paper-well/65 dark:bg-obsidian-canvas/55 overflow-hidden flex flex-col">
      {/* Card Header */}
      <div className={`px-3.5 py-2 flex items-center justify-between gap-2 ${headerStripeCls}`}>
        <div className="flex items-center gap-1.5 min-w-0">
          <Layers className="w-3.5 h-3.5 shrink-0" strokeWidth={1.5} />
          <span className="text-[12.5px] font-semibold truncate">{card.title}</span>
          {card.subtitle ? (
            <span className="font-mono text-[10.5px] opacity-80 truncate">
              · {card.subtitle}
            </span>
          ) : null}
        </div>

        {card.rawJson ? (
          <button
            type="button"
            title="切换查看原始卡片 JSON"
            onClick={() => setShowRawJson((prev) => !prev)}
            className="px-1.5 py-0.5 rounded font-mono text-[10px] opacity-70 hover:opacity-100 bg-paper-pill/60 dark:bg-slate-pill/60 inline-flex items-center gap-1 transition-opacity cursor-pointer shrink-0"
          >
            <Code2 className="w-2.5 h-2.5" strokeWidth={1.5} />
            <span>{showRawJson ? '收起 JSON' : 'JSON'}</span>
          </button>
        ) : null}
      </div>

      {/* Card Body */}
      {card.blocks.length > 0 || card.actions.length > 0 ? (
        <div className="p-3.5 flex flex-col gap-2.5">
          {card.blocks.map((block, idx) => {
            if (block.kind === 'divider') {
              return (
                <hr
                  key={`div_${idx}`}
                  className="border-0 border-t border-hairline-light dark:border-white/8 my-0.5"
                />
              );
            }

            if (block.kind === 'kv_grid') {
              const useTwoCols = block.items.length >= 2 && block.items.every((i) => i.value.length <= 28);
              return (
                <div
                  key={`kv_${idx}`}
                  className={`grid gap-2 ${useTwoCols ? 'grid-cols-1 sm:grid-cols-2' : 'grid-cols-1'}`}
                >
                  {block.items.map((item, kIdx) => {
                    const copyId = `${idx}_${kIdx}`;
                    const isCodeLike = /^[A-Za-z0-9_#-]{5,40}$/.test(item.value);
                    return (
                      <div
                        key={copyId}
                        className="group/kv rounded-lg bg-paper-pill/90 dark:bg-slate-pill/80 border border-hairline-light/80 dark:border-white/6 px-2.5 py-1.5 flex items-center justify-between gap-2"
                      >
                        <div className="flex flex-col min-w-0">
                          <span className="font-mono text-[10.5px] text-ink-muted dark:text-muted-pewter">
                            {item.key}
                          </span>
                          <span
                            className={`text-[12.5px] text-ink-strong dark:text-chalk-ink break-all ${
                              isCodeLike ? 'font-mono tabular-nums font-medium' : ''
                            }`}
                          >
                            {renderCardMarkdownInline(item.value)}
                          </span>
                        </div>
                        <button
                          type="button"
                          title={`复制 ${item.key}`}
                          onClick={() => handleCopyValue(copyId, item.value)}
                          className="opacity-0 group-hover/kv:opacity-100 p-1 rounded text-ink-muted dark:text-muted-pewter hover:text-mint-ink dark:hover:text-calibrated-mint transition-opacity cursor-pointer shrink-0"
                        >
                          {copiedKey === copyId ? (
                            <Check className="w-3 h-3 text-mint-ink dark:text-calibrated-mint" strokeWidth={1.5} />
                          ) : (
                            <Copy className="w-3 h-3" strokeWidth={1.5} />
                          )}
                        </button>
                      </div>
                    );
                  })}
                </div>
              );
            }

            if (block.kind === 'markdown') {
              return (
                <div
                  key={`md_${idx}`}
                  className="text-[13px] leading-relaxed text-ink-body dark:text-on-surface whitespace-pre-wrap break-words"
                >
                  {renderCardMarkdownInline(block.text)}
                </div>
              );
            }

            if (block.kind === 'note') {
              return (
                <div
                  key={`nt_${idx}`}
                  className="font-mono text-[11px] text-ink-muted dark:text-muted-pewter bg-paper-hover/60 dark:bg-white/3 rounded-md px-2.5 py-1.5"
                >
                  {block.text}
                </div>
              );
            }

            if (block.kind === 'image') {
              const src = `/api/v1/feishu/image/${encodeURIComponent(block.imageKey)}`;
              return (
                <InlineChatImage
                  key={`im_${idx}`}
                  src={src}
                  alt={block.alt}
                  fallbackUrl={feishuDeepLink}
                  onZoom={(s, a) => onOpenImage?.(s, a)}
                />
              );
            }

            return null;
          })}

          {card.actions.length > 0 ? (
            <div className="pt-1 flex flex-wrap items-center gap-2">
              {card.actions.map((act, aIdx) => {
                const href = act.url || feishuDeepLink;
                const cls = act.primary
                  ? 'bg-mint-ink dark:bg-calibrated-mint text-paper-canvas dark:text-obsidian-canvas font-medium border-transparent'
                  : 'bg-paper-pill dark:bg-slate-pill hover:bg-paper-hover dark:hover:bg-graphite-hover text-ink-strong dark:text-chalk-ink border-hairline-light dark:border-white/10';
                return href ? (
                  <a
                    key={`act_${aIdx}`}
                    href={href}
                    target="_blank"
                    rel="noreferrer"
                    className={`h-7 px-3 rounded-lg border text-[12px] inline-flex items-center gap-1.5 transition-opacity hover:opacity-90 ${cls}`}
                  >
                    <span>{act.url ? act.label : `${act.label} · 飞书内操作`}</span>
                    <ExternalLink className="w-3 h-3 shrink-0" strokeWidth={1.5} />
                  </a>
                ) : (
                  <span
                    key={`act_${aIdx}`}
                    className="h-7 px-3 rounded-lg border border-hairline-light dark:border-white/10 bg-paper-pill dark:bg-slate-pill text-[12px] text-ink-muted dark:text-muted-pewter inline-flex items-center"
                  >
                    {act.label}
                  </span>
                );
              })}
            </div>
          ) : null}
        </div>
      ) : null}

      {showRawJson && card.rawJson ? (
        <pre className="p-3 border-t border-hairline-light dark:border-white/8 bg-paper-well dark:bg-surface-lowest font-mono text-[10.5px] leading-relaxed text-ink-muted dark:text-muted-pewter max-h-48 overflow-auto whitespace-pre-wrap break-all">
          {card.rawJson}
        </pre>
      ) : null}
    </div>
  );
};

export default FeishuCardView;
