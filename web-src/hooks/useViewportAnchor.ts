import type React from 'react';
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';

export interface ViewportAnchorItem {
  readonly id: string;
  readonly isAtMe?: boolean;
  readonly isSelf?: boolean;
}

export interface UseViewportAnchorOptions {
  readonly sessionKey: string;
  readonly items: readonly ViewportAnchorItem[];
  readonly streamDigest?: string | number;
  readonly layoutTrigger?: string | number | boolean;
}

export interface UseViewportAnchorResult {
  readonly scrollerRef: React.RefObject<HTMLDivElement | null>;
  readonly contentRef: React.RefObject<HTMLDivElement | null>;
  readonly followTail: boolean;
  readonly unreadBelow: number;
  readonly hasAtMeBelow: boolean;
  readonly handleScroll: () => void;
  readonly captureAnchorBeforeUpdate: () => void;
  readonly jumpToBottom: () => void;
  readonly jumpToFirstAtMe: () => string | null;
}

interface StoredSessionAnchor {
  followTail: boolean;
  anchorId: string | null;
  offsetPx: number;
  unreadBelow: number;
  unreadAtMeIds: string[];
  seenIds: Set<string>;
  lastTailId: string | null;
}

const SESSION_ANCHOR_MAP = new Map<string, StoredSessionAnchor>();

function getOrCreateAnchorState(
  sessionKey: string,
  initialItems: readonly ViewportAnchorItem[],
): StoredSessionAnchor {
  const existing = SESSION_ANCHOR_MAP.get(sessionKey);
  if (existing) {
    return existing;
  }
  const fresh: StoredSessionAnchor = {
    followTail: true,
    anchorId: null,
    offsetPx: 0,
    unreadBelow: 0,
    unreadAtMeIds: [],
    seenIds: new Set(initialItems.map((item) => item.id)),
    lastTailId: initialItems.length > 0 ? initialItems[initialItems.length - 1]!.id : null,
  };
  SESSION_ANCHOR_MAP.set(sessionKey, fresh);
  return fresh;
}

function findElementByMsgId(scroller: HTMLElement, msgId: string): HTMLElement | null {
  const nodes = scroller.querySelectorAll<HTMLElement>('[data-msg-id]');
  for (let i = 0; i < nodes.length; i += 1) {
    const el = nodes[i];
    if (el && el.dataset.msgId === msgId) {
      return el;
    }
  }
  return null;
}

function measureFirstVisibleAnchor(
  scroller: HTMLElement,
): { readonly id: string; readonly offsetPx: number } | null {
  const scrollerTop = scroller.getBoundingClientRect().top;
  const nodes = scroller.querySelectorAll<HTMLElement>('[data-msg-id]');
  for (let i = 0; i < nodes.length; i += 1) {
    const el = nodes[i];
    if (!el) continue;
    const msgId = el.dataset.msgId;
    if (!msgId) continue;
    const rect = el.getBoundingClientRect();
    if (rect.bottom > scrollerTop + 4) {
      return {
        id: msgId,
        offsetPx: rect.top - scrollerTop,
      };
    }
  }
  return null;
}

export function useViewportAnchor({
  sessionKey,
  items,
  streamDigest,
  layoutTrigger,
}: UseViewportAnchorOptions): UseViewportAnchorResult {
  const scrollerRef = useRef<HTMLDivElement | null>(null);
  const contentRef = useRef<HTMLDivElement | null>(null);

  const initialRecord = getOrCreateAnchorState(sessionKey, items);
  const [followTail, setFollowTail] = useState<boolean>(initialRecord.followTail);
  const [unreadBelow, setUnreadBelow] = useState<number>(initialRecord.unreadBelow);
  const [hasAtMeBelow, setHasAtMeBelow] = useState<boolean>(
    initialRecord.unreadAtMeIds.length > 0,
  );

  const programmaticGuardRef = useRef<boolean>(false);
  const lastScrollTopRef = useRef<number>(0);
  const rafSnapIdRef = useRef<number | null>(null);
  const prevSessionKeyRef = useRef<string>(sessionKey);

  const syncUiFlags = useCallback((record: StoredSessionAnchor) => {
    setFollowTail(record.followTail);
    setUnreadBelow(record.unreadBelow);
    setHasAtMeBelow(record.unreadAtMeIds.length > 0);
  }, []);

  const snapScrollerToBottom = useCallback(() => {
    const scroller = scrollerRef.current;
    if (!scroller) return;
    programmaticGuardRef.current = true;
    scroller.scrollTop = scroller.scrollHeight;
    lastScrollTopRef.current = scroller.scrollTop;

    if (rafSnapIdRef.current !== null) {
      window.cancelAnimationFrame(rafSnapIdRef.current);
    }
    rafSnapIdRef.current = window.requestAnimationFrame(() => {
      rafSnapIdRef.current = null;
      const node = scrollerRef.current;
      if (node) {
        node.scrollTop = node.scrollHeight;
        lastScrollTopRef.current = node.scrollTop;
      }
      programmaticGuardRef.current = false;
    });
  }, []);

  const captureAnchorBeforeUpdate = useCallback(() => {
    const scroller = scrollerRef.current;
    if (!scroller) return;
    const record = getOrCreateAnchorState(sessionKey, items);
    if (record.followTail) return;
    const measured = measureFirstVisibleAnchor(scroller);
    if (measured) {
      record.anchorId = measured.id;
      record.offsetPx = measured.offsetPx;
    }
  }, [items, sessionKey]);

  const handleScroll = useCallback(() => {
    const scroller = scrollerRef.current;
    if (!scroller || programmaticGuardRef.current) return;

    const record = getOrCreateAnchorState(sessionKey, items);
    const currentTop = scroller.scrollTop;
    const gap = scroller.scrollHeight - scroller.clientHeight - currentTop;
    const scrolledUpward = currentTop < lastScrollTopRef.current - 1;
    lastScrollTopRef.current = currentTop;

    if (gap <= 24) {
      if (!record.followTail || record.unreadBelow > 0 || record.unreadAtMeIds.length > 0) {
        record.followTail = true;
        record.anchorId = null;
        record.offsetPx = 0;
        record.unreadBelow = 0;
        record.unreadAtMeIds = [];
        syncUiFlags(record);
      }
      return;
    }

    if (record.followTail && scrolledUpward && gap > 64) {
      record.followTail = false;
      const measured = measureFirstVisibleAnchor(scroller);
      if (measured) {
        record.anchorId = measured.id;
        record.offsetPx = measured.offsetPx;
      }
      syncUiFlags(record);
      return;
    }

    if (!record.followTail) {
      const measured = measureFirstVisibleAnchor(scroller);
      if (measured) {
        record.anchorId = measured.id;
        record.offsetPx = measured.offsetPx;
      }
    }
  }, [items, sessionKey, syncUiFlags]);

  // Reset / hydrate per-session state when sessionKey changes
  useLayoutEffect(() => {
    if (prevSessionKeyRef.current !== sessionKey) {
      prevSessionKeyRef.current = sessionKey;
      const record = getOrCreateAnchorState(sessionKey, items);
      for (const item of items) {
        record.seenIds.add(item.id);
      }
      if (items.length > 0) {
        record.lastTailId = items[items.length - 1]!.id;
      }
      syncUiFlags(record);
      if (record.followTail) {
        snapScrollerToBottom();
      }
    }
  }, [items, sessionKey, snapScrollerToBottom, syncUiFlags]);

  // Core Zero-Jump Scroll Compensation & Tail Snap inside useLayoutEffect
  useLayoutEffect(() => {
    const scroller = scrollerRef.current;
    if (!scroller) return;
    const record = getOrCreateAnchorState(sessionKey, items);

    // Detect newly appended tail items (ignoring prepended older history at head)
    if (items.length > 0) {
      const prevTailIdx = record.lastTailId
        ? items.findIndex((x) => x.id === record.lastTailId)
        : -1;
      const candidateTailSlice =
        prevTailIdx >= 0 ? items.slice(prevTailIdx + 1) : items.filter((x) => !record.seenIds.has(x.id));
      const newTailItems = candidateTailSlice.filter((x) => !record.seenIds.has(x.id));

      for (const item of items) {
        record.seenIds.add(item.id);
      }
      record.lastTailId = items[items.length - 1]!.id;

      if (newTailItems.length > 0) {
        const selfSent = newTailItems.some((x) => x.isSelf);
        if (selfSent) {
          record.followTail = true;
          record.anchorId = null;
          record.offsetPx = 0;
          record.unreadBelow = 0;
          record.unreadAtMeIds = [];
          syncUiFlags(record);
        } else if (!record.followTail) {
          record.unreadBelow += newTailItems.length;
          for (const item of newTailItems) {
            if (item.isAtMe && !record.unreadAtMeIds.includes(item.id)) {
              record.unreadAtMeIds.push(item.id);
            }
          }
          syncUiFlags(record);
        }
      }
    }

    if (record.followTail) {
      snapScrollerToBottom();
      return;
    }

    // User is reading history: restore anchor pixel offset so viewport jumps 0px
    if (record.anchorId) {
      const anchorEl = findElementByMsgId(scroller, record.anchorId);
      if (anchorEl) {
        const scrollerTop = scroller.getBoundingClientRect().top;
        const newOffset = anchorEl.getBoundingClientRect().top - scrollerTop;
        const delta = newOffset - record.offsetPx;
        if (Math.abs(delta) > 0.5) {
          programmaticGuardRef.current = true;
          scroller.scrollTop += delta;
          lastScrollTopRef.current = scroller.scrollTop;
          window.requestAnimationFrame(() => {
            programmaticGuardRef.current = false;
          });
        }
        record.offsetPx = anchorEl.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
      }
    }
  }, [items, layoutTrigger, sessionKey, snapScrollerToBottom, streamDigest, syncUiFlags]);

  // ResizeObserver for token streaming height growth, inline image decode, and inspector resize
  useEffect(() => {
    const contentEl = contentRef.current;
    const scroller = scrollerRef.current;
    if (!contentEl || !scroller || typeof ResizeObserver === 'undefined') return;

    const observer = new ResizeObserver(() => {
      const node = scrollerRef.current;
      if (!node) return;
      const record = SESSION_ANCHOR_MAP.get(sessionKey);
      if (!record) return;

      if (record.followTail) {
        snapScrollerToBottom();
      } else if (record.anchorId) {
        const anchorEl = findElementByMsgId(node, record.anchorId);
        if (anchorEl) {
          const newOffset = anchorEl.getBoundingClientRect().top - node.getBoundingClientRect().top;
          const delta = newOffset - record.offsetPx;
          if (Math.abs(delta) > 0.5) {
            programmaticGuardRef.current = true;
            node.scrollTop += delta;
            lastScrollTopRef.current = node.scrollTop;
            window.requestAnimationFrame(() => {
              programmaticGuardRef.current = false;
            });
          }
        }
      }
    });

    observer.observe(contentEl);
    return () => {
      observer.disconnect();
      if (rafSnapIdRef.current !== null) {
        window.cancelAnimationFrame(rafSnapIdRef.current);
        rafSnapIdRef.current = null;
      }
    };
  }, [sessionKey, snapScrollerToBottom]);

  const jumpToBottom = useCallback(() => {
    const record = getOrCreateAnchorState(sessionKey, items);
    record.followTail = true;
    record.anchorId = null;
    record.offsetPx = 0;
    record.unreadBelow = 0;
    record.unreadAtMeIds = [];
    syncUiFlags(record);
    snapScrollerToBottom();
  }, [items, sessionKey, snapScrollerToBottom, syncUiFlags]);

  const jumpToFirstAtMe = useCallback((): string | null => {
    const scroller = scrollerRef.current;
    const record = getOrCreateAnchorState(sessionKey, items);
    const targetId =
      record.unreadAtMeIds[0] ??
      [...items].reverse().find((x) => x.isAtMe)?.id ??
      null;

    if (!targetId || !scroller) {
      jumpToBottom();
      return null;
    }

    const targetEl = findElementByMsgId(scroller, targetId);
    if (!targetEl) {
      jumpToBottom();
      return targetId;
    }

    record.unreadAtMeIds = record.unreadAtMeIds.filter((id) => id !== targetId);
    targetEl.scrollIntoView({ behavior: 'smooth', block: 'center' });
    syncUiFlags(record);
    return targetId;
  }, [items, jumpToBottom, sessionKey, syncUiFlags]);

  return {
    scrollerRef,
    contentRef,
    followTail,
    unreadBelow,
    hasAtMeBelow,
    handleScroll,
    captureAnchorBeforeUpdate,
    jumpToBottom,
    jumpToFirstAtMe,
  };
}
