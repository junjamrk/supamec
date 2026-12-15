import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import {
  runSandboxedCommand,
  type SandboxBinaryResolver,
  type SandboxCommandRunner,
} from '../../core/sdk/index.ts'
import { containsPrivateBrainSegment, resolveSafeWritableRepoPath } from './code-paths.ts'

interface ParsedPatchHunk {
  oldStart: number
  oldCount: number
  newStart: number
  newCount: number
  lines: string[]
}

interface ParsedFilePatch {
  oldPath: string | null
  newPath: string | null
  hunks: ParsedPatchHunk[]
}

function stripDiffPrefix(raw: string): string {
  const trimmed = raw.trim().split('\t')[0]?.trim() ?? ''
  if (trimmed === '/dev/null') return '/dev/null'
  if (trimmed.startsWith('a/') || trimmed.startsWith('b/')) return trimmed.slice(2)
  return trimmed
}

function parseUnifiedDiff(patchText: string): ParsedFilePatch[] {
  const lines = patchText.replace(/\r\n/g, '\n').split('\n')
  const files: ParsedFilePatch[] = []
  let i = 0
  while (i < lines.length) {
    const line = lines[i]!
    if (!line.startsWith('--- ')) {
      i += 1
      continue
    }
    const oldRaw = stripDiffPrefix(line.slice(4))
    const nextLine = lines[i + 1] ?? ''
    if (!nextLine.startsWith('+++ ')) {
      throw new Error(`Malformed unified diff: missing +++ header after --- ${oldRaw}`)
    }
    const newRaw = stripDiffPrefix(nextLine.slice(4))
    const oldPath = oldRaw === '/dev/null' ? null : oldRaw
    const newPath = newRaw === '/dev/null' ? null : newRaw
    i += 2
    const hunks: ParsedPatchHunk[] = []
    while (i < lines.length) {
      const cur = lines[i]!
      if (cur.startsWith('--- ') || cur.startsWith('diff --git ')) break
      if (cur.startsWith('@@ ')) {
        const m = /^@@\s+-(\d+)(?:,(\d+))?\s+\+(\d+)(?:,(\d+))?\s+@@/u.exec(cur)
        if (!m) throw new Error(`Malformed hunk header: ${cur}`)
        const oldStart = Number(m[1])
        const oldCount = m[2] !== undefined ? Number(m[2]) : 1
        const newStart = Number(m[3])
        const newCount = m[4] !== undefined ? Number(m[4]) : 1
        i += 1
        const hunkLines: string[] = []
        let oldSeen = 0
        let newSeen = 0
        while (i < lines.length) {
          const hl = lines[i]!
          if (hl.startsWith('@@ ') || hl.startsWith('--- ') || hl.startsWith('diff --git ')) break
          if (hl.startsWith('\\ No newline at end of file')) {
            i += 1
            continue
          }
          if (oldSeen >= oldCount && newSeen >= newCount && hl === '') {
            i += 1
            break
          }
          const prefix = hl[0]
          if (prefix !== ' ' && prefix !== '+' && prefix !== '-') {
            throw new Error(`Malformed diff line in hunk: '${hl}'`)
          }
          if (prefix === ' ' || prefix === '-') oldSeen += 1
          if (prefix === ' ' || prefix === '+') newSeen += 1
          hunkLines.push(hl)
          i += 1
        }
        hunks.push({ oldStart, oldCount, newStart, newCount, lines: hunkLines })
        continue
      }
      i += 1
    }
    files.push({ oldPath, newPath, hunks })
  }
  if (files.length === 0) {
    throw new Error('No file patches found in unified diff')
  }
  return files
}

function applyHunksToText(original: string | null, hunks: readonly ParsedPatchHunk[], fileLabel: string): string {
  const hadTrailingNewline = original ? original.endsWith('\n') : true
  const sourceLines = original === null || original === ''
    ? []
    : (hadTrailingNewline ? original.slice(0, -1).split('\n') : original.split('\n'))
  const out: string[] = []
  let srcIdx = 0

  for (const hunk of hunks) {
    const targetStartIdx = hunk.oldStart === 0 ? 0 : Math.max(0, hunk.oldStart - 1)
    if (targetStartIdx < srcIdx || targetStartIdx > sourceLines.length) {
      throw new Error(`Patch hunk out of range for ${fileLabel} at line ${hunk.oldStart}`)
    }
    while (srcIdx < targetStartIdx) {
      out.push(sourceLines[srcIdx]!)
      srcIdx += 1
    }
    for (const hl of hunk.lines) {
      const kind = hl[0]
      const text = hl.slice(1)
      if (kind === ' ') {
        if (sourceLines[srcIdx] !== text) {
          throw new Error(`Patch context mismatch in ${fileLabel} near line ${srcIdx + 1}`)
        }
        out.push(text)
        srcIdx += 1
      } else if (kind === '-') {
        if (sourceLines[srcIdx] !== text) {
          throw new Error(`Patch removal mismatch in ${fileLabel} near line ${srcIdx + 1}`)
        }
        srcIdx += 1
      } else if (kind === '+') {
        out.push(text)
      }
    }
  }
  while (srcIdx < sourceLines.length) {
    out.push(sourceLines[srcIdx]!)
    srcIdx += 1
  }
  if (out.length === 0) return ''
  return `${out.join('\n')}${hadTrailingNewline ? '\n' : ''}`
}

export interface ApplyPatchResult {
  ok: true
  appliedFiles: string[]
  created: string[]
  modified: string[]
  deleted: string[]
}

export function applyPatch(
  workspaceRoot: string,
  opts: { patch: string },
): ApplyPatchResult {
  const rootReal = realpathSync(resolve(workspaceRoot))
  if (containsPrivateBrainSegment(rootReal)) {
    throw new Error(`Access to private-brain is strictly forbidden: '${workspaceRoot}'`)
  }
  const parsed = parseUnifiedDiff(opts.patch)
  const planned: Array<{
    action: 'create' | 'modify' | 'delete'
    relPath: string
    fullPath: string
    nextContent?: string
  }> = []

  for (const filePatch of parsed) {
    if (filePatch.oldPath === null && filePatch.newPath !== null) {
      const fullPath = resolveSafeWritableRepoPath(rootReal, filePatch.newPath, { allowCreate: true })
      if (existsSync(fullPath)) {
        throw new Error(`Cannot create file that already exists: ${filePatch.newPath}`)
      }
      const nextContent = applyHunksToText(null, filePatch.hunks, filePatch.newPath)
      planned.push({
        action: 'create',
        relPath: relative(rootReal, fullPath).replace(/\\/g, '/'),
        fullPath,
        nextContent,
      })
    } else if (filePatch.oldPath !== null && filePatch.newPath === null) {
      const fullPath = resolveSafeWritableRepoPath(rootReal, filePatch.oldPath, { allowCreate: false })
      const current = readFileSync(fullPath, 'utf8')
      applyHunksToText(current, filePatch.hunks, filePatch.oldPath)
      planned.push({
        action: 'delete',
        relPath: relative(rootReal, fullPath).replace(/\\/g, '/'),
        fullPath,
      })
    } else if (filePatch.oldPath !== null && filePatch.newPath !== null) {
      if (filePatch.oldPath !== filePatch.newPath) {
        resolveSafeWritableRepoPath(rootReal, filePatch.oldPath, { allowCreate: false })
      }
      const rel = filePatch.newPath
      const fullPath = resolveSafeWritableRepoPath(rootReal, rel, { allowCreate: false })
      const current = readFileSync(fullPath, 'utf8')
      if (current.includes('\0')) {
        throw new Error(`Binary file cannot be patched: ${rel}`)
      }
      const nextContent = applyHunksToText(current, filePatch.hunks, rel)
      planned.push({
        action: 'modify',
        relPath: relative(rootReal, fullPath).replace(/\\/g, '/'),
        fullPath,
        nextContent,
      })
    } else {
      throw new Error('Invalid patch entry with both /dev/null paths')
    }
  }

  const created: string[] = []
  const modified: string[] = []
  const deleted: string[] = []
  for (const item of planned) {
    if (item.action === 'create') {
      mkdirSync(dirname(item.fullPath), { recursive: true })
      writeFileSync(item.fullPath, item.nextContent ?? '', 'utf8')
      created.push(item.relPath)
    } else if (item.action === 'modify') {
      writeFileSync(item.fullPath, item.nextContent ?? '', 'utf8')
      modified.push(item.relPath)
    } else {
      unlinkSync(item.fullPath)
      deleted.push(item.relPath)
    }
  }

  return {
    ok: true,
    appliedFiles: planned.map(p => p.relPath),
    created,
    modified,
    deleted,
  }
}

export interface RunInSandboxResult {
  ok: boolean
  exitCode: number | null
  passed: boolean
  stdout: string
  stderr: string
  sandbox: 'seatbelt' | 'bwrap'
}

export async function runInSandbox(
  workspaceRoot: string,
  opts: {
    command: string
    args?: readonly string[]
    timeoutMs?: number
    readOnly?: boolean
    loopbackProxyPort?: number
    caCertPath?: string
    egressSessionToken?: string
    binaryResolver?: SandboxBinaryResolver
    /** Test-only injectable command runner exclusively for NESTED_SEATBELT test environments. */
    commandRunner?: SandboxCommandRunner
  },
): Promise<RunInSandboxResult> {
  if (!opts.command || opts.command.includes('\0')) {
    throw new Error('Invalid command for run_in_sandbox')
  }
  const rootReal = realpathSync(resolve(workspaceRoot))
  if (containsPrivateBrainSegment(rootReal)) {
    throw new Error(`Access to private-brain is strictly forbidden: '${workspaceRoot}'`)
  }
  let effectiveCommand = opts.command.trim()
  let effectiveArgs: readonly string[] | undefined = opts.args
  if (
    (!effectiveArgs || effectiveArgs.length === 0)
    && !effectiveCommand.includes('/')
    && effectiveCommand.includes(' ')
    && !/[;&|<>`$()\\\r\n'"*?\[]/u.test(effectiveCommand)
  ) {
    const parts = effectiveCommand.split(/\s+/u).filter(Boolean)
    if (parts.length > 1) {
      effectiveCommand = parts[0]!
      effectiveArgs = parts.slice(1)
    }
  }
  if (effectiveCommand === 'test') {
    throw new Error(
      "Invalid command 'test' (resolves to POSIX /bin/test, not a test runner). Read the project manifest and pass the actual runtime or package-manager binary (for example command='npm' with args=['test']).",
    )
  }
  if (!opts.binaryResolver && !opts.commandRunner) {
    if (effectiveCommand === 'node' && existsSync(process.execPath)) {
      effectiveCommand = process.execPath
    } else if (effectiveCommand === 'npm') {
      const siblingNpm = join(dirname(process.execPath), 'npm')
      if (existsSync(siblingNpm)) effectiveCommand = siblingNpm
    }
  }
  const timeoutMs = Math.max(500, Math.min(120_000, Math.floor(opts.timeoutMs ?? 30_000)))
  const readOnly = opts.readOnly === true
  const res = await runSandboxedCommand({
    cwd: rootReal,
    command: effectiveCommand,
    args: effectiveArgs,
    timeoutMs,
    readOnly,
    writableRoots: readOnly ? [] : [rootReal],
    allowNetwork: false,
    loopbackProxyPort: opts.loopbackProxyPort,
    caCertPath: opts.caCertPath,
    egressSessionToken: opts.egressSessionToken,
    runtimeId: 'coding-sandbox',
    binaryResolver: opts.binaryResolver,
    commandRunner: opts.commandRunner,
  })
  return {
    ok: res.ok,
    exitCode: res.exitCode,
    passed: res.ok,
    stdout: res.stdout,
    stderr: res.stderr,
    sandbox: res.sandbox,
  }
}

export function stripOuterMarkdownCodeFence(block: string): { text: string; stripped: boolean } {
  const normalized = !block.includes('\n') && block.includes('\\n')
    ? block.replace(/\\n/g, '\n')
    : block
  const trimmed = normalized.trim()
  const openMatch = /^```[A-Za-z0-9_+-]*[ \t]*\r?\n/u.exec(trimmed)
  if (!openMatch) {
    return { text: block, stripped: false }
  }
  const bodyAndClose = trimmed.slice(openMatch[0].length)
  const closeMatch = /\r?\n```[ \t]*$/u.exec(bodyAndClose)
  if (!closeMatch) {
    return { text: block, stripped: false }
  }
  const inner = bodyAndClose.slice(0, bodyAndClose.length - closeMatch[0].length)
  if (inner.includes('\n```')) {
    return { text: block, stripped: false }
  }
  return { text: inner, stripped: true }
}

export function stripSequentialLineNumberPrefixes(block: string): { text: string; stripped: boolean } {
  const normalized = !block.includes('\n') && block.includes('\\n')
    ? block.replace(/\\n/g, '\n')
    : block
  const lines = normalized.replace(/\r\n/g, '\n').split('\n')
  const nonEmptyIndices = lines
    .map((line, idx) => ({ line, idx }))
    .filter(item => item.line.trim().length > 0)
  if (nonEmptyIndices.length < 1) {
    return { text: block, stripped: false }
  }
  const lineNumRe = /^\s*(\d+):(?:\s|$)(.*)$/u
  const firstMatches = lineNumRe.test(nonEmptyIndices[0]!.line)
  const startOffset = firstMatches ? 0 : 1
  const numberedCandidates = nonEmptyIndices.slice(startOffset)
  if (numberedCandidates.length === 0) {
    return { text: block, stripped: false }
  }
  if (!firstMatches && numberedCandidates.length === 1 && !/^\d+:(?:\s|$)/u.test(numberedCandidates[0]!.line)) {
    return { text: block, stripped: false }
  }

  let prevNum: number | null = null
  let prevIdx: number | null = null
  const strippedLines = [...lines]
  for (const { line, idx } of numberedCandidates) {
    const m = lineNumRe.exec(line)
    if (!m) {
      return { text: block, stripped: false }
    }
    const num = Number(m[1])
    if (!Number.isSafeInteger(num) || num < 1) {
      return { text: block, stripped: false }
    }
    if (prevNum !== null && prevIdx !== null) {
      const numDelta = num - prevNum
      const idxDelta = idx - prevIdx
      if (numDelta !== 1 && numDelta !== idxDelta) {
        return { text: block, stripped: false }
      }
    } else if (!firstMatches && num < 2) {
      return { text: block, stripped: false }
    }
    prevNum = num
    prevIdx = idx
    const prefixMatch = /^\s*\d+:\s?/u.exec(line)
    strippedLines[idx] = prefixMatch ? line.slice(prefixMatch[0].length) : (m[2] ?? '')
  }
  return { text: strippedLines.join('\n'), stripped: true }
}

export function stripResidualColumnZeroLineNumbers(block: string): string {
  const lines = block.replace(/\r\n/g, '\n').split('\n')
  if (!lines.some(line => /^\d+:(?:\s|$)/u.test(line))) {
    return block
  }
  return lines
    .map((line) => {
      const prefix = /^\d+:\s?/u.exec(line)
      return prefix ? line.slice(prefix[0].length) : line
    })
    .join('\n')
}

export function findUniqueTrimmedLineSpan(raw: string, candidateOld: string): string | null {
  const normalizedCandidate = !candidateOld.includes('\n') && candidateOld.includes('\\n')
    ? candidateOld.replace(/\\n/g, '\n')
    : candidateOld
  const needleNonEmpty = normalizedCandidate
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map(l => l.trim())
    .filter(l => l.length > 0)
  if (needleNonEmpty.length === 0) return null

  const lineRegex = /[^\r\n]*(\r?\n|$)/gu
  const nonEmptyRawLines: Array<{ trimmed: string; start: number; endContent: number }> = []
  let m: RegExpExecArray | null
  while ((m = lineRegex.exec(raw)) !== null) {
    if (m[0].length === 0) break
    const lineBreakLen = m[1]?.length ?? 0
    const contentText = m[0].slice(0, m[0].length - lineBreakLen)
    const trimmed = contentText.trim()
    if (trimmed.length > 0) {
      nonEmptyRawLines.push({
        trimmed,
        start: m.index,
        endContent: m.index + contentText.length,
      })
    }
  }
  if (needleNonEmpty.length > nonEmptyRawLines.length) return null

  const matchedSpans: Array<{ start: number; end: number }> = []
  for (let i = 0; i <= nonEmptyRawLines.length - needleNonEmpty.length; i += 1) {
    let allMatch = true
    for (let j = 0; j < needleNonEmpty.length; j += 1) {
      if (nonEmptyRawLines[i + j]!.trimmed !== needleNonEmpty[j]) {
        allMatch = false
        break
      }
    }
    if (allMatch) {
      matchedSpans.push({
        start: nonEmptyRawLines[i]!.start,
        end: nonEmptyRawLines[i + needleNonEmpty.length - 1]!.endContent,
      })
    }
  }
  if (matchedSpans.length !== 1) return null
  return raw.slice(matchedSpans[0]!.start, matchedSpans[0]!.end)
}

export function validateJavaScriptSyntaxBeforeWrite(
  filePath: string,
  nextContent: string,
  prevContent: string,
): string | null {
  const lower = filePath.toLowerCase()
  const isMjs = lower.endsWith('.mjs')
  const isCjs = lower.endsWith('.cjs')
  const isJs = lower.endsWith('.js')
  if (!isMjs && !isCjs && !isJs) return null
  if (!existsSync(process.execPath)) return null

  const checkMode = (inputType: 'module' | 'commonjs') =>
    spawnSync(process.execPath, [`--input-type=${inputType}`, '--check'], {
      input: nextContent,
      encoding: 'utf8',
      timeout: 3000,
    })

  const prevWasEsm = /^\s*(?:export|import)\b/mu.test(prevContent)
  if (isMjs || (isJs && prevWasEsm)) {
    const res = checkMode('module')
    if (res.status !== 0) {
      return (res.stderr ?? '').trim().slice(0, 500) || 'Invalid ES module syntax'
    }
    if (prevWasEsm && !/^\s*export\b/mu.test(nextContent) && /^\s*export\b/mu.test(prevContent)) {
      return 'Accidental full-file overwrite removed all `export` declarations; pass only the target lines in oldText'
    }
    return null
  }
  if (isCjs) {
    const res = checkMode('commonjs')
    return res.status === 0 ? null : (res.stderr ?? '').trim().slice(0, 500) || 'Invalid CommonJS syntax'
  }
  const esmRes = checkMode('module')
  if (esmRes.status === 0) return null
  const cjsRes = checkMode('commonjs')
  if (cjsRes.status === 0) return null
  return (esmRes.stderr ?? cjsRes.stderr ?? '').trim().slice(0, 500) || 'Invalid JavaScript syntax'
}
