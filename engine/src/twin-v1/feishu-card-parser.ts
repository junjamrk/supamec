export type FeishuCardToneV1 = 'mint' | 'amber' | 'vermilion' | 'neutral';

export type FeishuCardBlockV1 =
  | {
      readonly kind: 'kv_grid';
      readonly items: ReadonlyArray<{
        readonly key: string;
        readonly value: string;
        readonly isShort?: boolean;
      }>;
    }
  | {
      readonly kind: 'markdown';
      readonly text: string;
    }
  | {
      readonly kind: 'divider';
    }
  | {
      readonly kind: 'note';
      readonly text: string;
    }
  | {
      readonly kind: 'image';
      readonly imageKey: string;
      readonly alt?: string;
    };

export interface FeishuCardActionV1 {
  readonly label: string;
  readonly url?: string;
  readonly primary?: boolean;
}

export interface ParsedFeishuCardV1 {
  readonly title: string;
  readonly subtitle?: string;
  readonly headerTag?: string;
  readonly tone: FeishuCardToneV1;
  readonly isPassiveNotification: boolean;
  readonly blocks: readonly FeishuCardBlockV1[];
  readonly actions: readonly FeishuCardActionV1[];
  readonly imageKeys: readonly string[];
  readonly llmCompactText: string;
  readonly rawJson?: string;
  readonly leadingPrefixText?: string;
}

type JsonRec = Record<string, unknown>;

function asObj(v: unknown): JsonRec | null {
  return typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as JsonRec) : null;
}

function asArr(v: unknown): unknown[] {
  return Array.isArray(v) ? v : [];
}

function unwrapProp(node: JsonRec): JsonRec {
  return asObj(node.property) ?? node;
}

function extractBestUrl(rawUrlObj: unknown): string | undefined {
  if (typeof rawUrlObj === 'string') {
    const s = rawUrlObj.trim();
    return s.startsWith('http://') || s.startsWith('https://') || s.startsWith('lark://')
      ? s
      : undefined;
  }
  const obj = asObj(rawUrlObj);
  if (!obj) return undefined;
  for (const key of [
    'pcURL',
    'pc_url',
    'default_url',
    'url',
    'href',
    'web_url',
    'iosURL',
    'ios_url',
    'androidURL',
    'android_url',
  ]) {
    const val = obj[key];
    if (typeof val === 'string' && val.trim()) {
      return val.trim();
    }
  }
  return undefined;
}

function renderRichInlineElements(elements: unknown[]): string {
  let out = '';
  for (const item of elements) {
    const el = asObj(item);
    if (!el) continue;
    const tag = String(el.tag ?? '');
    const prop = unwrapProp(el);

    if (tag === 'br') {
      out += '\n';
      continue;
    }

    if (tag === 'link' || tag === 'a') {
      const label =
        extractPlainText(prop.content) ||
        extractPlainText(prop.text) ||
        extractPlainText(el.text) ||
        '查看链接';
      const href = extractBestUrl(prop.url) ?? extractBestUrl(prop.href) ?? extractBestUrl(el.href);
      out += href ? `[${label}](${href})` : label;
      continue;
    }

    if (tag === 'at') {
      const name = String(prop.user_name ?? prop.userName ?? prop.content ?? '同事').trim();
      out += name.startsWith('@') ? name : `@${name}`;
      continue;
    }

    if (tag === 'code_span') {
      const c = String(prop.content ?? '').trim();
      if (c) out += `\`${c}\``;
      continue;
    }

    const rawContent =
      typeof prop.content === 'string'
        ? prop.content
        : typeof el.content === 'string'
          ? el.content
          : '';
    if (!rawContent) {
      if (Array.isArray(prop.elements)) {
        out += renderRichInlineElements(prop.elements);
      }
      continue;
    }

    const styleObj = asObj(prop.textStyle);
    const attrs = asArr(styleObj?.attributes).map((a) => String(a));
    if (attrs.includes('code')) {
      out += `\`${rawContent}\``;
    } else if (attrs.includes('bold') && rawContent.trim()) {
      out += `**${rawContent.trim()}**${rawContent.endsWith(' ') ? ' ' : ''}`;
    } else {
      out += rawContent;
    }
  }
  return out;
}

function extractPlainText(node: unknown): string {
  if (typeof node === 'string') return node;
  const obj = asObj(node);
  if (!obj) return '';
  if (obj.fallback) {
    const fb = extractPlainText(obj.fallback);
    if (fb.trim()) return fb;
  }
  const prop = unwrapProp(obj);
  if (Array.isArray(prop.elements) && prop.elements.length > 0) {
    return renderRichInlineElements(prop.elements);
  }
  if (typeof prop.content === 'string') return prop.content;
  if (typeof obj.content === 'string') return obj.content;
  if (prop.text) return extractPlainText(prop.text);
  if (prop.i18n_content) {
    const i18n = asObj(prop.i18n_content);
    const zh = i18n?.zh_cn ?? i18n?.en_us;
    if (typeof zh === 'string') return zh;
  }
  return '';
}

function splitSingleKeyValue(line: string): { key: string; value: string } | null {
  const clean = line.replace(/\*\*([^*]+)\*\*/g, '$1').trim();
  if (!clean || clean.includes('\n') || clean.length > 120) return null;
  const m = clean.match(/^([\u4e00-\u9fa5A-Za-z0-9_/\s()-]{2,16})\s*[：:]\s*(.{1,95})$/);
  if (!m?.[1] || !m[2]) return null;
  const key = m[1].trim();
  const value = m[2].trim();
  if (!key || !value || /^(?:http|https|lark)$/i.test(key)) return null;
  return { key, value };
}

function detectCardTone(headerTemplate: string, title: string, fullText: string): FeishuCardToneV1 {
  const tpl = headerTemplate.toLowerCase();
  if (tpl.includes('red') || tpl.includes('carmine') || tpl.includes('orange')) return 'vermilion';
  if (tpl.includes('yellow') || tpl.includes('amber') || tpl.includes('wathet')) return 'amber';
  if (tpl.includes('green') || tpl.includes('turquoise')) return 'mint';

  const combined = `${title} ${fullText}`;
  if (/(?:漏洞|SOC|高危|告警|失败|异常|崩溃|拦截|风险)/i.test(combined)) return 'vermilion';
  if (/(?:待合入|待审批|提醒|授权|超时|阻塞)/i.test(combined)) return 'amber';
  if (/(?:通过|成功|已恢复|已完成|查清了)/i.test(combined)) return 'mint';
  return 'neutral';
}

const PASSIVE_NOTIFICATION_CARD_RE =
  /(?:小邮局|取件提醒|扫码取件|你收到了一张新卡片|请升级至最新版本客户端|活动报名|海报|考勤|打卡|日报|周报|月报|订阅号|福利|班车|餐补|行政通知|节日)/i;

const ACTIONABLE_WORK_CARD_RE =
  /(?:\bsoc\b|漏洞|argus|供应链|安全修复|\bmr\b|\bpr\b|待合入|待你审批|报错|panic|oom|死锁|阻塞|工单)/i;

export function parseFeishuCardFromText(rawText: string): ParsedFeishuCardV1 | null {
  const trimmed = (rawText ?? '').trim();
  if (!trimmed) return null;

  const isExplicitCardPrefix = trimmed.startsWith('[卡片]');
  const firstBrace = trimmed.indexOf('{');

  // Case A: Title-only `[卡片] 标题` with no JSON body
  if (isExplicitCardPrefix && firstBrace < 0) {
    const onlyTitle = trimmed.replace(/^\[卡片\]\s*/, '').trim() || '飞书卡片';
    if (onlyTitle.length > 160) return null;
    const isPassive =
      PASSIVE_NOTIFICATION_CARD_RE.test(onlyTitle) && !ACTIONABLE_WORK_CARD_RE.test(onlyTitle);
    return {
      title: onlyTitle,
      tone: detectCardTone('', onlyTitle, ''),
      isPassiveNotification: isPassive,
      blocks: [],
      actions: [],
      imageKeys: [],
      llmCompactText: `[飞书卡片] ${onlyTitle}`,
    };
  }

  if (firstBrace < 0) return null;
  const prefixPart = trimmed.slice(0, firstBrace).trim();
  if (!isExplicitCardPrefix && !trimmed.startsWith('{"body":') && !trimmed.startsWith('{"header":') && !trimmed.startsWith('{"elements":')) {
    return null;
  }

  const lastBrace = trimmed.lastIndexOf('}');
  let parsedJson: JsonRec | null = null;
  if (lastBrace > firstBrace) {
    const jsonCandidate = trimmed.slice(firstBrace, lastBrace + 1);
    try {
      parsedJson = asObj(JSON.parse(jsonCandidate));
    } catch {
      parsedJson = null;
    }
  }
  if (!parsedJson) {
    if (!isExplicitCardPrefix) return null;
    const fallbackTitle = prefixPart.replace(/^\[卡片\]\s*/, '').trim() || '飞书卡片';
    const isPassive =
      PASSIVE_NOTIFICATION_CARD_RE.test(`${fallbackTitle} ${trimmed}`) &&
      !ACTIONABLE_WORK_CARD_RE.test(`${fallbackTitle} ${trimmed}`);
    return {
      title: fallbackTitle,
      tone: detectCardTone('', fallbackTitle, trimmed),
      isPassiveNotification: isPassive,
      blocks: [],
      actions: [],
      imageKeys: [],
      llmCompactText: `[飞书卡片] ${fallbackTitle}`,
    };
  }
  const jsonCandidate = trimmed.slice(firstBrace, lastBrace + 1);

  const bodyObj = asObj(parsedJson.body);
  const rootElements = asArr(bodyObj?.elements ?? parsedJson.elements);
  const headerObj = asObj(parsedJson.header);
  const configObj = asObj(parsedJson.config);
  if (rootElements.length === 0 && !headerObj) return null;

  const prefixTitle = prefixPart.replace(/^\[卡片\]\s*/, '').trim();
  const headerProp = headerObj ? unwrapProp(headerObj) : null;
  const headerTitle = headerProp ? extractPlainText(headerProp.title).trim() : '';
  const headerSubtitle = headerProp ? extractPlainText(headerProp.subtitle).trim() : '';
  const headerTemplate = String(headerProp?.template ?? headerObj?.template ?? '');
  const summaryTitle = extractPlainText(asObj(configObj?.summary)?.content).trim();

  const title = headerTitle || prefixTitle || summaryTitle || '飞书交互卡片';

  const blocks: FeishuCardBlockV1[] = [];
  const actions: FeishuCardActionV1[] = [];
  const imageKeys: string[] = [];
  let pendingKv: Array<{ key: string; value: string; isShort?: boolean }> = [];

  const flushKv = () => {
    if (pendingKv.length > 0) {
      blocks.push({ kind: 'kv_grid', items: pendingKv });
      pendingKv = [];
    }
  };

  const pushMarkdownOrKv = (rawMd: string, isShort = false) => {
    const cleaned = rawMd
      .replace(/\r\n/g, '\n')
      .replace(/[ \t]+\n/g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
    if (!cleaned) return;
    if (/^请升级至最新版本客户端[，,]?以查看内容$/.test(cleaned)) {
      flushKv();
      blocks.push({ kind: 'note', text: '该卡片含飞书新版专属交互组件，可在飞书客户端内查看完整视图' });
      return;
    }

    const lines = cleaned.split('\n').map((l) => l.trim()).filter(Boolean);
    if (lines.length === 1) {
      const kv = splitSingleKeyValue(lines[0]!);
      if (kv) {
        pendingKv.push({ ...kv, isShort });
        return;
      }
    } else if (lines.length >= 2 && lines.length <= 8 && lines.every((l) => Boolean(splitSingleKeyValue(l)))) {
      for (const l of lines) {
        const kv = splitSingleKeyValue(l)!;
        pendingKv.push({ ...kv, isShort: false });
      }
      return;
    }

    flushKv();
    blocks.push({ kind: 'markdown', text: cleaned });
  };

  const extractButtonAction = (btnNode: JsonRec) => {
    const prop = unwrapProp(btnNode);
    const label =
      extractPlainText(prop.text).trim() ||
      extractPlainText(btnNode.text).trim() ||
      '查看详情';
    const btnType = String(prop.type ?? btnNode.type ?? '');
    let url =
      extractBestUrl(prop.multi_url) ??
      extractBestUrl(prop.url) ??
      extractBestUrl(btnNode.multi_url) ??
      extractBestUrl(btnNode.url);

    if (!url) {
      for (const act of asArr(prop.actions ?? btnNode.actions ?? prop.behaviors ?? btnNode.behaviors)) {
        const actObj = asObj(act);
        if (!actObj) continue;
        url =
          extractBestUrl(actObj.action) ??
          extractBestUrl(actObj.open_url) ??
          extractBestUrl(actObj);
        if (url) break;
      }
    }

    actions.push({
      label,
      ...(url ? { url } : {}),
      primary: btnType === 'primary',
    });
  };

  const walkElement = (rawEl: unknown) => {
    const el = asObj(rawEl);
    if (!el) return;

    if (el.fallback) {
      walkElement(el.fallback);
      return;
    }

    const tag = String(el.tag ?? '');
    const prop = unwrapProp(el);

    if (tag === 'hr') {
      flushKv();
      if (blocks.length > 0 && blocks[blocks.length - 1]?.kind !== 'divider') {
        blocks.push({ kind: 'divider' });
      }
      return;
    }

    if (tag === 'markdown' || tag === 'lark_md' || tag === 'plain_text') {
      pushMarkdownOrKv(extractPlainText(el));
      return;
    }

    if (tag === 'div') {
      const textPart = extractPlainText(prop.text);
      if (textPart.trim()) {
        pushMarkdownOrKv(textPart);
      }
      const fields = asArr(prop.fields ?? el.fields);
      for (const f of fields) {
        const fObj = asObj(f);
        if (!fObj) continue;
        const fProp = unwrapProp(fObj);
        const isShort = Boolean(fProp.isShort ?? fProp.is_short ?? fObj.isShort ?? fObj.is_short);
        const ft = extractPlainText(fProp.text ?? fObj.text);
        if (ft.trim()) {
          pushMarkdownOrKv(ft, isShort);
        }
      }
      if (prop.extra) walkElement(prop.extra);
      return;
    }

    if (tag === 'column_set') {
      for (const col of asArr(prop.columns ?? el.columns)) {
        const colObj = asObj(col);
        if (!colObj) continue;
        const colProp = unwrapProp(colObj);
        for (const child of asArr(colProp.elements ?? colObj.elements)) {
          walkElement(child);
        }
      }
      return;
    }

    if (tag === 'note') {
      flushKv();
      const parts: string[] = [];
      for (const child of asArr(prop.elements ?? el.elements)) {
        const t = extractPlainText(child).trim();
        if (t) parts.push(t);
      }
      if (parts.length > 0) {
        blocks.push({ kind: 'note', text: parts.join(' · ') });
      }
      return;
    }

    if (tag === 'img' || tag === 'image') {
      const imgKey = String(prop.img_key ?? prop.image_key ?? prop.imgKey ?? el.img_key ?? '').trim();
      if (imgKey && /^img_[A-Za-z0-9_-]{6,}$/.test(imgKey)) {
        flushKv();
        imageKeys.push(imgKey);
        const alt = extractPlainText(prop.alt ?? el.alt).trim() || title;
        blocks.push({ kind: 'image', imageKey: imgKey, alt });
      }
      return;
    }

    if (tag === 'action') {
      flushKv();
      for (const act of asArr(prop.actions ?? el.actions)) {
        const actObj = asObj(act);
        if (actObj && String(actObj.tag ?? '') === 'button') {
          extractButtonAction(actObj);
        }
      }
      return;
    }

    if (tag === 'button') {
      flushKv();
      extractButtonAction(el);
      return;
    }

    if (tag === 'interactive_container' || tag === 'collapsible_panel' || tag === 'form') {
      for (const child of asArr(prop.elements ?? el.elements)) {
        walkElement(child);
      }
    }
  };

  for (const el of rootElements) {
    walkElement(el);
  }
  flushKv();

  // Remove trailing divider if last block
  while (blocks.length > 0 && blocks[blocks.length - 1]?.kind === 'divider') {
    blocks.pop();
  }

  const textLines: string[] = [`[飞书卡片 · ${title}]`];
  if (headerSubtitle) textLines.push(headerSubtitle);
  for (const b of blocks) {
    if (b.kind === 'kv_grid') {
      textLines.push(b.items.map((kv) => `${kv.key}: ${kv.value}`).join(' | '));
    } else if (b.kind === 'markdown') {
      textLines.push(b.text);
    } else if (b.kind === 'note') {
      textLines.push(`(${b.text})`);
    }
  }
  if (actions.length > 0) {
    const actSummary = actions
      .map((a) => (a.url ? `[${a.label}](${a.url})` : a.label))
      .join(' / ');
    textLines.push(`操作: ${actSummary}`);
  }

  const llmCompactText = textLines.join('\n').slice(0, 900);
  const tone = detectCardTone(headerTemplate, title, llmCompactText);
  const isPassiveNotification =
    PASSIVE_NOTIFICATION_CARD_RE.test(`${title} ${llmCompactText}`) &&
    !ACTIONABLE_WORK_CARD_RE.test(`${title} ${llmCompactText}`);

  return {
    title,
    ...(headerSubtitle ? { subtitle: headerSubtitle } : {}),
    tone,
    isPassiveNotification,
    blocks,
    actions,
    imageKeys,
    llmCompactText,
    rawJson: jsonCandidate,
  };
}

/**
 * Projects raw message content for LLM consumption: converts verbose Feishu card JSON
 * into compact 3–8 line semantic Markdown while leaving ordinary messages untouched.
 */
export function projectMessageForLlm(rawText: string): string {
  const card = parseFeishuCardFromText(rawText);
  if (!card) return rawText;
  return card.llmCompactText;
}
