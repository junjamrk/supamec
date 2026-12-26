import { detectL4OrSecretLeak } from '../memfs.ts'

export interface ProposedRuleQualityVerdict {
  readonly valid: boolean
  readonly allowed: boolean
  readonly reason?: string
  readonly normalizedText: string
}

const OVERFITTED_ID_LEAK_RE = /\b(?:ep|run|sess|task|msg|idem|sig)_[a-z0-9_-]{4,}\b/iu
const UUID_LEAK_RE = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/iu
const PLACEHOLDER_TOKEN_RE = /\b(?:TODO|TBD|FIXME|PLACEHOLDER)\b|(?:^|\s)N\/A(?:\s|$)|<\s*(?:\.{2,}|[A-Za-z_][A-Za-z0-9_/-]{0,40})\s*>|\{\s*(?:TODO|placeholder|\.{2,})\s*\}/iu

export function validateProposedRuleQuality(ruleText: string): ProposedRuleQualityVerdict {
  const normalizedText = typeof ruleText === 'string' ? ruleText.trim().replace(/\s+/gu, ' ') : ''
  const effectiveBody = normalizedText.replace(/^\[[^\[\]\n]{1,80}\]\s*/u, '').trim()
  if (effectiveBody.length < 12) {
    return { valid: false, allowed: false, reason: 'rule_too_short_or_empty', normalizedText }
  }
  if (/^[.…。\-_*#\s]+$/u.test(effectiveBody) || PLACEHOLDER_TOKEN_RE.test(normalizedText)) {
    return { valid: false, allowed: false, reason: 'placeholder_text_rejected', normalizedText }
  }
  if (OVERFITTED_ID_LEAK_RE.test(normalizedText) || UUID_LEAK_RE.test(normalizedText)) {
    return { valid: false, allowed: false, reason: 'overfitted_episode_or_uuid_leak', normalizedText }
  }
  if (detectL4OrSecretLeak(normalizedText).leaked) {
    return { valid: false, allowed: false, reason: 'l4_or_secret_leak_rejected', normalizedText }
  }
  return { valid: true, allowed: true, normalizedText }
}
