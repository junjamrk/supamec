import { type ConceptGroup, extractMatchedConcepts, SUPER_HUB_GENERIC_TOKENS, tokenizeText } from './cjk-fts.ts'

export const VECTOR_DIMS = 256

function fnv1a32(str: string, seed = 0x811c9dc5): number {
  let h = seed >>> 0
  for (let i = 0; i < str.length; i += 1) {
    h ^= str.charCodeAt(i)
    h = Math.imul(h, 0x01000193) >>> 0
  }
  return h >>> 0
}

/**
 * Deterministic 256-dim L2-normalized Signed Feature & Bilingual Concept Projection Embedding.
 * - Zero external native/network dependencies (< 0.08 ms per call).
 * - Projects matched bilingual concepts (`concept:*`) with 3.5x weight across 4 orthogonal basis slots,
 *   down-weights Super-Hub generic tokens (`0.15x`), and hashes domain words/identifiers with 2 signed projections.
 */
export function embedText(text: string, conceptGroups?: readonly ConceptGroup[]): Float32Array {
  const vec = new Float32Array(VECTOR_DIMS)
  const tokens = tokenizeText(text, { forQuery: true, includeBigrams: true, conceptGroups })
  const concepts = extractMatchedConcepts(text, conceptGroups)

  for (const tok of tokens) {
    const isConcept = tok.startsWith('concept:')
    const weight = isConcept ? 2.8 : SUPER_HUB_GENERIC_TOKENS.has(tok) ? 0.15 : 1.0
    const h1 = fnv1a32(tok, 0x811c9dc5)
    const h2 = fnv1a32(tok, 0x9e3779b9)
    const idx1 = h1 % VECTOR_DIMS
    const sign1 = (h1 & 0x100) === 0 ? 1 : -1
    const idx2 = h2 % VECTOR_DIMS
    const sign2 = (h2 & 0x100) === 0 ? 1 : -1
    vec[idx1] = vec[idx1]! + sign1 * weight
    vec[idx2] = vec[idx2]! + sign2 * weight * 0.7
  }

  for (const cid of concepts) {
    for (let k = 0; k < 4; k += 1) {
      const hk = fnv1a32(`${cid}#${k}`, 0x5bd1e995)
      const idx = hk % VECTOR_DIMS
      const sign = (hk & 0x200) === 0 ? 1 : -1
      vec[idx] = vec[idx]! + sign * 3.2
    }
  }

  return normalizeL2(vec)
}

export function normalizeL2(vec: Float32Array): Float32Array {
  let sumSq = 0
  for (let i = 0; i < vec.length; i += 1) {
    const v = vec[i]!
    sumSq += v * v
  }
  if (sumSq <= 1e-12) return vec
  const inv = 1 / Math.sqrt(sumSq)
  const out = new Float32Array(vec.length)
  for (let i = 0; i < vec.length; i += 1) {
    out[i] = vec[i]! * inv
  }
  return out
}

export function cosineSimilarity(a: Float32Array | null | undefined, b: Float32Array | null | undefined): number {
  if (!a || !b || a.length !== b.length || a.length === 0) return 0
  let dot = 0
  let normA = 0
  let normB = 0
  for (let i = 0; i < a.length; i += 1) {
    const va = a[i]!
    const vb = b[i]!
    dot += va * vb
    normA += va * va
    normB += vb * vb
  }
  if (normA <= 1e-12 || normB <= 1e-12) return 0
  return Math.max(-1, Math.min(1, dot / (Math.sqrt(normA) * Math.sqrt(normB))))
}

export function updateExponentialCentroid(current: Float32Array, incoming: Float32Array, alpha = 0.28): Float32Array {
  const next = new Float32Array(current.length)
  const keep = 1 - alpha
  for (let i = 0; i < current.length; i += 1) {
    next[i] = keep * current[i]! + alpha * incoming[i]!
  }
  return normalizeL2(next)
}

export function vectorToBlob(vec: Float32Array): Uint8Array {
  return new Uint8Array(vec.buffer, vec.byteOffset, vec.byteLength)
}

export function blobToVector(blob: unknown): Float32Array | null {
  if (!(blob instanceof Uint8Array)) return null
  if (blob.byteLength !== VECTOR_DIMS * 4) return null
  const copy = new Uint8Array(blob.byteLength)
  copy.set(blob)
  return new Float32Array(copy.buffer)
}
