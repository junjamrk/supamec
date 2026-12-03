import React, { useCallback, useEffect, useState } from 'react';
import { ExternalLink, Image as ImageIcon, ImageOff, X, ZoomIn } from 'lucide-react';

export interface ParsedInlineImage {
  readonly src: string;
  readonly alt: string;
}

const loadedImageSrcSet = new Set<string>();

function canonicalizeFeishuImageUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (trimmed.startsWith('/api/v1/feishu/image/')) {
    return trimmed.split('?')[0] ?? trimmed;
  }
  return trimmed;
}

export function extractInlineImagesAndCleanText(
  rawText: string,
  _msgId?: string,
  explicitUrls?: readonly string[],
): {
  readonly cleanedText: string;
  readonly images: readonly ParsedInlineImage[];
} {
  const seen = new Set<string>();
  const images: ParsedInlineImage[] = [];

  const pushImage = (src: string, alt = '消息图片') => {
    const canonical = canonicalizeFeishuImageUrl(src);
    if (!canonical || seen.has(canonical)) return;
    seen.add(canonical);
    images.push({ src: canonical, alt });
  };

  for (const url of explicitUrls ?? []) {
    pushImage(url, '飞书消息图片');
  }

  let working = rawText.replace(
    /\[Image:\s*(img_(?:v\d+_)?[A-Za-z0-9_-]+)\s*\]/gi,
    (_full, imgKey: string) => {
      pushImage(`/api/v1/feishu/image/${encodeURIComponent(imgKey)}`, imgKey);
      return '';
    },
  );

  working = working.replace(
    /\[图片\]\s*imageKey=(img_(?:v\d+_)?[A-Za-z0-9_-]+)(?:\s*\(\d+x\d+\))?(?:\s*已加密)?/gi,
    (_full, imgKey: string) => {
      pushImage(`/api/v1/feishu/image/${encodeURIComponent(imgKey)}`, imgKey);
      return '';
    },
  );

  working = working.replace(
    /!\[([^\]]*)\]\(([^)\s]+)\)/g,
    (_full, altText: string, url: string) => {
      pushImage(url, altText || '内嵌图片');
      return '';
    },
  );

  working = working.replace(/\[File:\s*file_[^\]]+\]/gi, '[文件附件]');

  return {
    cleanedText: working.replace(/\n{3,}/g, '\n\n').trim(),
    images,
  };
}

export interface InlineChatImageProps {
  readonly src: string;
  readonly alt?: string;
  readonly fallbackUrl?: string;
  readonly onZoom: (src: string, alt?: string) => void;
}

export const InlineChatImage: React.FC<InlineChatImageProps> = ({
  src: rawSrc,
  alt = '飞书消息图片',
  fallbackUrl,
  onZoom,
}) => {
  const src = canonicalizeFeishuImageUrl(rawSrc);
  const [status, setStatus] = useState<'loading' | 'loaded' | 'error'>(() =>
    loadedImageSrcSet.has(src) ? 'loaded' : 'loading',
  );

  useEffect(() => {
    setStatus(loadedImageSrcSet.has(src) ? 'loaded' : 'loading');
  }, [src]);

  const handleImgRef = useCallback(
    (node: HTMLImageElement | null) => {
      if (node && node.complete && node.naturalWidth > 0) {
        loadedImageSrcSet.add(src);
        setStatus((prev) => (prev === 'loaded' ? prev : 'loaded'));
      }
    },
    [src],
  );

  if (status === 'error') {
    const targetHref = fallbackUrl || src;
    return (
      <a
        href={targetHref}
        target="_blank"
        rel="noreferrer"
        className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-paper-hover/80 dark:bg-graphite-hover/80 border border-hairline-light dark:border-white/10 font-mono text-[11.5px] text-ink-muted dark:text-muted-pewter hover:text-ink-strong dark:hover:text-chalk-ink transition-colors w-fit"
      >
        <ImageOff
          className="w-3.5 h-3.5 text-amber-ink dark:text-safety-amber shrink-0"
          strokeWidth={1.5}
        />
        <span>图片加载失败 · 在飞书查看</span>
        <ExternalLink className="w-3 h-3 shrink-0" strokeWidth={1.5} />
      </a>
    );
  }

  return (
    <div className="relative inline-flex flex-col max-w-sm">
      {status === 'loading' ? (
        <div className="w-56 h-36 rounded-xl bg-paper-hover dark:bg-graphite-hover border border-hairline-light dark:border-white/10 animate-pulse flex items-center justify-center gap-2 font-mono text-[11px] text-ink-muted dark:text-muted-pewter">
          <ImageIcon className="w-4 h-4 shrink-0" strokeWidth={1.5} />
          <span>图片加载中...</span>
        </div>
      ) : null}

      <button
        type="button"
        onClick={() => onZoom(src, alt)}
        aria-label="点击放大查看原图"
        className={`group/img relative overflow-hidden rounded-xl focus:outline-none cursor-zoom-in w-fit ${
          status === 'loading' ? 'opacity-0 absolute inset-0 pointer-events-none' : 'inline-block'
        }`}
      >
        <img
          ref={handleImgRef}
          src={src}
          alt={alt}
          decoding="async"
          onLoad={() => {
            loadedImageSrcSet.add(src);
            setStatus('loaded');
          }}
          onError={() => setStatus('error')}
          className="max-h-64 max-w-sm rounded-xl border border-hairline-light dark:border-white/10 object-cover cursor-zoom-in transition-transform duration-200 hover:scale-[1.01]"
        />
        <span className="opacity-0 group-hover/img:opacity-100 transition-opacity absolute right-2 bottom-2 px-2 py-1 rounded-md bg-obsidian-canvas/80 backdrop-blur-xs border border-white/12 text-chalk-ink font-mono text-[10.5px] inline-flex items-center gap-1 pointer-events-none">
          <ZoomIn className="w-3 h-3" strokeWidth={1.5} />
          <span>放大</span>
        </span>
      </button>
    </div>
  );
};

export interface ImageLightboxProps {
  readonly src: string | null;
  readonly alt?: string;
  readonly onClose: () => void;
}

export const ImageLightbox: React.FC<ImageLightboxProps> = ({ src, alt, onClose }) => {
  useEffect(() => {
    if (!src) return;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', handleKeyDown);

    return () => {
      document.body.style.overflow = prevOverflow;
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [src, onClose]);

  if (!src) return null;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={alt || '消息原图预览'}
      onClick={onClose}
      className="fixed inset-0 z-50 bg-obsidian-canvas/88 backdrop-blur-md flex flex-col items-center justify-center p-4 sm:p-8 select-none"
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-5xl flex items-center justify-between gap-3 mb-3 px-1"
      >
        <span className="font-mono text-[12px] text-chalk-ink/90 truncate">
          {alt || '飞书原图预览'}
        </span>

        <div className="flex items-center gap-2 shrink-0">
          <a
            href={src}
            target="_blank"
            rel="noreferrer"
            className="h-8 px-3 rounded-lg bg-slate-pill hover:bg-graphite-hover border border-white/12 text-chalk-ink font-mono text-[11.5px] inline-flex items-center gap-1.5 transition-colors"
          >
            <span>新标签页打开</span>
            <ExternalLink className="w-3.5 h-3.5" strokeWidth={1.5} />
          </a>

          <button
            type="button"
            onClick={onClose}
            className="h-8 px-2.5 rounded-lg bg-slate-pill hover:bg-graphite-hover border border-white/12 text-chalk-ink font-mono text-[11.5px] inline-flex items-center gap-1 transition-colors cursor-pointer"
          >
            <X className="w-3.5 h-3.5" strokeWidth={1.5} />
            <span>Esc</span>
          </button>
        </div>
      </div>

      <div
        onClick={(e) => e.stopPropagation()}
        className="relative flex items-center justify-center max-h-[82vh] max-w-[92vw]"
      >
        <img
          src={src}
          alt={alt || '飞书原图预览'}
          className="max-h-[82vh] max-w-[92vw] rounded-xl border border-white/12 object-contain shadow-2xl"
        />
      </div>
    </div>
  );
};

export default ImageLightbox;
