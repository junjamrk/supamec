import { homedir } from 'node:os'
import { join } from 'node:path'

/**
 * Embedding-Free Compatibility Shim for `apple-nl-embedder.ts` (v3 Plane B #1).
 *
 * SuperAgent v3 supersedes Apple `NLEmbedding` (`nl-embed.swift`) with an
 * embedding-free retrieval pipeline (PageIndex + CJK Bigram FTS5 + [[wikilink]] graph).
 * This module preserves existing exports as zero-subprocess no-op shims until
 * `M3-INT` removes external callers in `core/main.ts` and `core/engine.ts`.
 */

export type AsyncLocalEmbedder = (text: string) => Promise<Float32Array>

export interface AppleNlEmbedderProbe {
  available: boolean
  binaryPath: string
  dim: number
  zhDim: number
  enDim: number
  reason: string
}

export interface AppleNlEmbedderOptions {
  binaryPath?: string
  sourcePath?: string
  autoCompile?: boolean
  maxCacheEntries?: number
  requestTimeoutMs?: number
}

export function defaultNlEmbedBinaryPath(stateDir?: string): string {
  const root = stateDir ?? join(homedir(), '.supamec', 'v2')
  return join(root, 'bin', 'nl-embed')
}

export function ensureNlEmbedBinary(options: {
  sourcePath?: string
  binaryPath?: string
  autoCompile?: boolean
} = {}): { ok: boolean, binaryPath: string, reason: string } {
  const binaryPath = options.binaryPath ?? defaultNlEmbedBinaryPath()
  return { ok: false, binaryPath, reason: 'disabled_embedding_free_v3' }
}

export function probeAppleNlEmbedder(options: AppleNlEmbedderOptions = {}): AppleNlEmbedderProbe {
  const binaryPath = options.binaryPath ?? defaultNlEmbedBinaryPath()
  return {
    available: false,
    binaryPath,
    dim: 0,
    zhDim: 0,
    enDim: 0,
    reason: 'disabled_embedding_free_v3',
  }
}

export class AppleNlEmbedder {
  readonly binaryPath: string
  readonly dim: number
  readonly zhDim: number
  readonly enDim: number

  constructor(probe: { binaryPath: string, dim: number, zhDim: number, enDim: number }, _options: {
    maxCacheEntries?: number
    requestTimeoutMs?: number
  } = {}) {
    this.binaryPath = probe.binaryPath
    this.dim = probe.dim
    this.zhDim = probe.zhDim
    this.enDim = probe.enDim
  }

  embed = async (_rawText: string): Promise<Float32Array> => {
    return new Float32Array(this.dim)
  }

  close(): void {
    // Zero-subprocess no-op
  }
}

export function createAppleNlEmbedderIfAvailable(options: AppleNlEmbedderOptions = {}): {
  embedder: AppleNlEmbedder | null
  probe: AppleNlEmbedderProbe
} {
  return {
    embedder: null,
    probe: probeAppleNlEmbedder(options),
  }
}
