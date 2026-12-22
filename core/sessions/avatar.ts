import { immutableSet } from '../sdk/collections.ts'
import { createHash } from 'node:crypto'
import { z } from 'zod'

export const sessionAvatarSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('monogram'), text: z.string().min(1).max(2), color: z.string().regex(/^#[0-9a-f]{6}$/u) }).strict(),
  /** A picture the clients ship: a file name without extension. */
  z.object({ kind: z.literal('image'), asset: z.string().regex(/^[a-z0-9][a-z0-9-]*$/u) }).strict(),
])
export type SessionAvatar = z.infer<typeof sessionAvatarSchema>

/** The six group pictures the clients ship. */
const groupPictures = ['group-launch', 'group-q4', 'group-hiring', 'group-news', 'group-pair', 'group-seed'] as const

function hash(identity: string) {
  return createHash('sha256').update(identity).digest().readUInt32BE(0)
}

/** A dark colour that white text reads on, from the identity alone: a rename or another person never changes it. */
function colorOf(identity: string) {
  const hue = hash(identity) % 360
  const s = 0.45, l = 0.38
  const k = (n: number) => (n + hue / 30) % 12
  const channel = (n: number) => l - s * Math.min(l, 1 - l) * Math.max(-1, Math.min(k(n) - 3, 9 - k(n), 1))
  return '#' + [0, 8, 4].map(n => Math.round(channel(n) * 255).toString(16).padStart(2, '0')).join('')
}

const familiar = immutableSet(['小', '老', '阿'])
const han = /\p{Script=Han}/u

/** The character that tells this name apart: a Chinese given name after a familiar prefix (小林 → 林), else the
 * surname (陈默 → 陈); Latin initials (Su Qing → SQ); otherwise the first character. */
export function monogramText(name: string) {
  const chars = [...name.replace(/^[#@\s]+/u, '').trim()]
  if (!chars.length) return '?'
  if (han.test(chars[0]!)) return familiar.has(chars[0]!) && chars[1] && han.test(chars[1]) ? chars[1] : chars[0]!
  const words = chars.join('').split(/[\s._-]+/u).filter(word => /^\p{L}/u.test(word))
  if (words.length >= 2) return (words[0]![0]! + words[1]![0]!).toUpperCase()
  return chars[0]!.toUpperCase()
}

type AvatarSource = { id: string; kind: string; title: string; key: readonly string[]; avatar?: string | null }

export function sessionAvatar(seed: AvatarSource): SessionAvatar {
  if ((seed.kind === 'assistant' || seed.kind === 'superagent') && seed.avatar &&
      sessionAvatarSchema.safeParse({ kind: 'image', asset: seed.avatar }).success) {
    return { kind: 'image', asset: seed.avatar }
  }
  // A conversation's key ends with the account-qualified participant (person) or conversation (group) reference.
  const ref = (seed.kind === 'person' || seed.kind === 'group') ? seed.key.at(-1) ?? seed.id : seed.id
  if (seed.kind === 'group') return { kind: 'image', asset: groupPictures[hash(ref) % groupPictures.length]! }
  return { kind: 'monogram', text: monogramText(seed.title), color: colorOf(ref) }
}
