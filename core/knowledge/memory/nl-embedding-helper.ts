import { execFile } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { chmodSync, existsSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { resolveVerifiedPrivateHelperDir } from '../ingest/pdf.ts'
import type { NLEmbeddingRerankCandidate, NLEmbeddingReranker } from './types.ts'

const execFileAsync = promisify(execFile)

export function createNoopNlEmbeddingReranker(): NLEmbeddingReranker {
  return {
    name: 'noop',
    isAvailable: () => false,
    expandSynonyms: () => [],
    rerank: () => new Map(),
  }
}

export const SWIFT_NL_BATCH_HELPER_SOURCE = `
import Foundation
import NaturalLanguage

let stopWords: Set<String> = [
  "the", "and", "for", "with", "that", "this", "from", "what", "when", "where", "which",
  "how", "who", "whom", "why", "are", "was", "were", "been", "have", "has", "had", "does",
  "did", "can", "could", "will", "would", "should", "into", "onto", "upon", "over", "under",
  "after", "before", "their", "there", "they", "them", "then", "than", "your", "ours", "stop"
]

func unitVec(_ v: [Double]) -> [Double]? {
  var sumSq = 0.0
  for x in v { sumSq += x * x }
  let norm = sumSq.squareRoot()
  guard norm > 0 && norm.isFinite else { return nil }
  return v.map { $0 / norm }
}

func dotCos(_ a: [Double], _ b: [Double]) -> Double {
  guard a.count == b.count && !a.isEmpty else { return 0.0 }
  var s = 0.0
  for i in 0..<a.count { s += a[i] * b[i] }
  return s.isFinite ? max(0.0, s) : 0.0
}

func tokenizeContent(_ text: String, hasCjk: Bool) -> [String] {
  let lower = text.lowercased()
  var out: [String] = []
  var seen = Set<String>()
  if !hasCjk {
    let tagger = NLTagger(tagSchemes: [.lemma])
    tagger.string = lower
    tagger.enumerateTags(in: lower.startIndex..<lower.endIndex, unit: .word, scheme: .lemma, options: [.omitWhitespace, .omitPunctuation]) { tag, range in
      let raw = String(lower[range])
      let lem = (tag?.rawValue ?? raw).lowercased()
      for cand in [raw, lem] {
        if cand.count >= 4 && !stopWords.contains(cand) && !seen.contains(cand) {
          seen.insert(cand)
          out.append(cand)
        }
      }
      return true
    }
    if !out.isEmpty { return out }
  }
  for tok in lower.components(separatedBy: CharacterSet.alphanumerics.inverted) {
    let clean = tok.trimmingCharacters(in: .whitespacesAndNewlines)
    if clean.isEmpty || stopWords.contains(clean) || seen.contains(clean) { continue }
    let isCjkTok = clean.unicodeScalars.contains { $0.value >= 0x3400 && $0.value <= 0x9FFF }
    if (isCjkTok ? clean.count >= 2 : clean.count >= 4) {
      seen.insert(clean)
      out.append(clean)
    }
  }
  return out
}

let args = CommandLine.arguments
guard args.count >= 3 else {
  print("[]")
  exit(0)
}
let mode = args[1]
let payload = args[2]

if mode == "expand" {
  let maxTerms = args.count >= 4 ? (Int(args[3]) ?? 4) : 4
  let hasCjk = payload.unicodeScalars.contains { $0.value >= 0x3400 && $0.value <= 0x9FFF }
  let lang: NLLanguage = hasCjk ? .simplifiedChinese : .english
  guard let emb = NLEmbedding.wordEmbedding(for: lang) ?? NLEmbedding.wordEmbedding(for: .english) else {
    print("[]")
    exit(0)
  }
  let tokens = tokenizeContent(payload, hasCjk: hasCjk)
  var seen = Set<String>(tokens)
  var results: [String] = []
  for tok in tokens.prefix(4) {
    guard let uTok = emb.vector(for: tok).flatMap(unitVec) else { continue }
    let neighbors = emb.neighbors(for: tok, maximumCount: 5, distanceType: .cosine)
    for (word, _) in neighbors {
      let clean = word.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
      guard clean.count >= 3 && !stopWords.contains(clean) && !seen.contains(clean),
            let uWord = emb.vector(for: clean).flatMap(unitVec) else { continue }
      if dotCos(uTok, uWord) >= 0.56 {
        seen.insert(clean)
        results.append(clean)
        if results.count >= maxTerms { break }
      }
    }
    if results.count >= maxTerms { break }
  }
  let data = (try? JSONSerialization.data(withJSONObject: results)) ?? Data("[]".utf8)
  print(String(data: data, encoding: .utf8) ?? "[]")
  exit(0)
}

if mode == "rerank" {
  guard let data = payload.data(using: .utf8),
        let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
        let query = obj["query"] as? String,
        let docs = obj["docs"] as? [[String: String]] else {
    print("{}")
    exit(0)
  }
  let hasCjk = query.unicodeScalars.contains { $0.value >= 0x3400 && $0.value <= 0x9FFF }
  let sentenceEmb = (hasCjk ? NLEmbedding.sentenceEmbedding(for: .simplifiedChinese) : NLEmbedding.sentenceEmbedding(for: .english))
    ?? NLEmbedding.sentenceEmbedding(for: .english)
    ?? NLEmbedding.sentenceEmbedding(for: .simplifiedChinese)
  let wordEmb = (hasCjk ? NLEmbedding.wordEmbedding(for: .simplifiedChinese) : NLEmbedding.wordEmbedding(for: .english))
    ?? NLEmbedding.wordEmbedding(for: .english)

  var wordVecCache: [String: [Double]] = [:]
  func cachedWordVec(_ tok: String) -> [Double]? {
    if let existing = wordVecCache[tok] { return existing }
    guard let v = wordEmb?.vector(for: tok).flatMap(unitVec) else { return nil }
    wordVecCache[tok] = v
    return v
  }

  let qSentVec = sentenceEmb?.vector(for: query).flatMap(unitVec)
  let qTokVecs: [(String, [Double])] = tokenizeContent(query, hasCjk: hasCjk)
    .prefix(12)
    .compactMap { t in cachedWordVec(t).map { (t, $0) } }

  var res: [String: Double] = [:]
  if qTokVecs.count >= 2 || (hasCjk && qSentVec != nil) {
    for d in docs {
      guard let key = d["key"], let text = d["text"], !text.isEmpty else { continue }
      var sentSim = 0.0
      if let qv = qSentVec, let dv = sentenceEmb?.vector(for: text).flatMap(unitVec) {
        sentSim = dotCos(qv, dv)
      }
      var wordSim = 0.0
      if !qTokVecs.isEmpty {
        let dTokVecs: [(String, [Double])] = tokenizeContent(text, hasCjk: hasCjk)
          .prefix(40)
          .compactMap { t in cachedWordVec(t).map { (t, $0) } }
        if !dTokVecs.isEmpty {
          var sims: [Double] = []
          for (qt, qu) in qTokVecs {
            var best = 0.0
            for (dt, du) in dTokVecs {
              if qt == dt { best = 1.0; break }
              best = max(best, dotCos(qu, du))
            }
            sims.append(best)
          }
          sims.sort(by: >)
          let topK = sims.prefix(min(4, sims.count))
          wordSim = topK.reduce(0.0, +) / Double(topK.count)
        }
      }
      let score = !qTokVecs.isEmpty ? (0.75 * wordSim + 0.25 * sentSim) : sentSim
      if score > 0.0 { res[key] = score }
    }
  }
  let out = (try? JSONSerialization.data(withJSONObject: res)) ?? Data("{}".utf8)
  print(String(data: out, encoding: .utf8) ?? "{}")
  exit(0)
}

print("{}")
`

async function ensureCompiledMacOsNlBinaryAsync(): Promise<string | null> {
  if (process.platform !== 'darwin') return null
  const dir = resolveVerifiedPrivateHelperDir('nlembedding')
  if (!dir) return null
  const hash = createHash('sha256').update(SWIFT_NL_BATCH_HELPER_SOURCE).digest('hex').slice(0, 12)
  const binPath = join(dir, `nlembedding-batch-${hash}`)
  if (existsSync(binPath)) return binPath
  const nonce = `${process.pid}-${randomUUID().slice(0, 8)}`
  const srcPath = join(dir, `nlembedding-batch-${hash}-${nonce}.swift`)
  const tmpBin = join(dir, `nlembedding-batch-${hash}-${nonce}.tmp`)
  try {
    writeFileSync(srcPath, SWIFT_NL_BATCH_HELPER_SOURCE, { encoding: 'utf8', mode: 0o600 })
    await execFileAsync('xcrun', ['swiftc', '-O', srcPath, '-o', tmpBin], {
      timeout: 15_000,
      env: { ...process.env, NO_PROXY: '*' },
    })
    chmodSync(tmpBin, 0o700)
    renameSync(tmpBin, binPath)
    return existsSync(binPath) ? binPath : null
  } catch {
    return existsSync(binPath) ? binPath : null
  } finally {
    rmSync(srcPath, { force: true })
    rmSync(tmpBin, { force: true })
  }
}

export function createMacOsNlEmbeddingReranker(opts: {
  enabled?: boolean
  runner?: (script: string, args: readonly string[], timeoutMs: number) => Promise<string>
} = {}): NLEmbeddingReranker {
  const canUse = opts.enabled === true && (process.platform === 'darwin' || typeof opts.runner === 'function')
  if (!canUse) return createNoopNlEmbeddingReranker()

  let compiledBinary: string | null | undefined
  let compilePromise: Promise<string | null> | null = null
  let compileFailed = false

  const resolveBinary = async (): Promise<string | null> => {
    if (compiledBinary !== undefined) return compiledBinary
    compilePromise ??= ensureCompiledMacOsNlBinaryAsync().then((bin) => {
      compiledBinary = bin
      if (!bin) compileFailed = true
      return bin
    })
    return compilePromise
  }

  const runBatch = async (mode: 'expand' | 'rerank', payload: string, extraArgs: readonly string[], timeoutMs: number): Promise<string> => {
    if (opts.runner) {
      return opts.runner(SWIFT_NL_BATCH_HELPER_SOURCE, mode === 'expand' ? [payload, ...extraArgs] : [payload], timeoutMs)
    }
    if (compileFailed) return mode === 'expand' ? '[]' : '{}'
    const bin = await resolveBinary()
    if (!bin) return mode === 'expand' ? '[]' : '{}'
    const { stdout } = await execFileAsync(bin, [mode, payload, ...extraArgs], {
      encoding: 'utf8',
      timeout: timeoutMs,
      env: { ...process.env, NO_PROXY: '*' },
    })
    return stdout
  }

  return {
    name: 'macos_nl_embedding',
    isAvailable: () => Boolean(opts.runner) || !compileFailed,
    async expandSynonyms(query: string, expandOpts?: { maxTerms?: number; timeoutMs?: number }): Promise<string[]> {
      const clean = query.trim()
      if (!clean || (!opts.runner && compileFailed)) return []
      const maxTerms = Math.max(1, Math.min(8, expandOpts?.maxTerms ?? 4))
      const timeoutMs = Math.max(150, Math.min(2_500, expandOpts?.timeoutMs ?? 900))
      try {
        const raw = await runBatch('expand', clean, [String(maxTerms)], timeoutMs)
        const parsed = JSON.parse(raw.trim()) as unknown
        return Array.isArray(parsed)
          ? parsed.filter((x): x is string => typeof x === 'string' && x.trim().length > 0).slice(0, maxTerms)
          : []
      } catch {
        return []
      }
    },
    async rerank(
      query: string,
      candidates: readonly NLEmbeddingRerankCandidate[],
      rerankOpts?: { timeoutMs?: number },
    ): Promise<Record<string, number>> {
      const clean = query.trim()
      if (!clean || candidates.length === 0 || (!opts.runner && compileFailed)) return {}
      const timeoutMs = Math.max(150, Math.min(2_500, rerankOpts?.timeoutMs ?? 900))
      const payload = JSON.stringify({
        query: clean,
        docs: candidates.slice(0, 64).map(c => ({
          key: `${c.brain}:${c.slug}`,
          text: `${c.title}\n${c.sectionContent.slice(0, 320)}`,
        })),
      })
      try {
        const raw = await runBatch('rerank', payload, [], timeoutMs)
        const parsed = JSON.parse(raw.trim()) as unknown
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
        const out: Record<string, number> = {}
        for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
          if (typeof v === 'number' && Number.isFinite(v)) out[k] = v
        }
        return out
      } catch {
        return {}
      }
    },
  }
}
