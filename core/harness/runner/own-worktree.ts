import { basename, isAbsolute, join, resolve } from 'node:path'
import type { RuntimePermissionRequest } from '../../runtime/adapter.ts'
import { isAcpMutationKind, resolveInsideRoot } from '../../runtime/acp-adapter/client-policy.ts'
import { immutableSet } from '../../sdk/collections.ts'

/** Programs that only read or change the files named on their command line, and never reach the network. */
const READERS = immutableSet([
  '[', 'basename', 'cat', 'cd', 'cmp', 'column', 'comm', 'cut', 'diff', 'dirname', 'du', 'echo', 'egrep', 'false', 'fgrep',
  'file', 'grep', 'head', 'hexdump', 'jq', 'ls', 'nl', 'od', 'paste', 'printf', 'pwd', 'realpath', 'rg', 'sort', 'stat',
  'tail', 'test', 'tr', 'tree', 'true', 'uniq', 'wc', 'xxd',
])
const FILE_WRITERS = immutableSet(['cp', 'mkdir', 'mv', 'rm', 'rmdir', 'touch'])
const GIT_LOCAL = immutableSet(['add', 'blame', 'diff', 'log', 'ls-files', 'rev-parse', 'show', 'status'])
/** Options that hand the work to another program or name a file in a way the path check cannot see. */
const UNSAFE_OPTIONS = /^(?:--pre(?:$|[=-])|--compress-program|--files0-from|--ext-diff|--textconv|--output|--exec-path|--from-file|--rawfile|--slurpfile|--hostname-bin)/u

type Word = { text: string; glob: boolean }
type Command = { words: Word[]; files: Word[] }

/** Splits a command line into simple commands. Anything it does not fully understand yields undefined. */
function parse(line: string): Command[] | undefined {
  const commands: Command[] = []
  let command: Command = { words: [], files: [] }
  let word: Word | undefined
  let redirect = false
  const endWord = () => {
    if (!word) return
    if (redirect) command.files.push(word)
    else command.words.push(word)
    word = undefined
    redirect = false
  }
  const endCommand = () => {
    endWord()
    if (redirect) return false
    if (command.words.length) commands.push(command)
    else if (command.files.length) return false
    command = { words: [], files: [] }
    return true
  }
  for (let i = 0; i < line.length; i++) {
    const c = line[i]!
    if (c === "'" || c === '"') {
      const end = line.indexOf(c, i + 1)
      if (end === -1) return undefined
      const quoted = line.slice(i + 1, end)
      if (c === '"' && /[$`\\]/u.test(quoted)) return undefined
      word = { text: (word?.text ?? '') + quoted, glob: word?.glob ?? false }
      i = end
    } else if (c === ' ' || c === '\t') {
      endWord()
    } else if (c === ';' || c === '\n') {
      if (!endCommand()) return undefined
    } else if (c === '|' || c === '&') {
      if (c === '&' && line[i + 1] !== '&') return undefined
      if (line[i + 1] === c) i++
      if (!endCommand()) return undefined
    } else if (c === '>' || c === '<') {
      const fd = word && /^[012]$/u.test(word.text) ? word : undefined
      if (fd) word = undefined
      endWord()
      if (redirect) return undefined
      if (c === '>' && line.startsWith('>&1', i) && fd?.text === '2') { i += 2; continue }
      if (c === '>' && line[i + 1] === '>') i++
      if (/[<>(&|]/u.test(line[i + 1] ?? '')) return undefined
      redirect = true
    } else if (/[$`\\(){}!#]/u.test(c)) {
      return undefined
    } else {
      word = { text: (word?.text ?? '') + c, glob: (word?.glob ?? false) || /[*?[]/u.test(c) }
    }
  }
  return endCommand() ? commands : undefined
}

function commandStays(line: string, root: string): boolean {
  const commands = parse(line)
  if (!commands?.length) return false
  let cwd = root
  const inside = (text: string): string | undefined => {
    if (text.startsWith('~') || text.split('/').includes('..')) return undefined
    try {
      return resolveInsideRoot(root, isAbsolute(text) ? resolve(text) : join(cwd, text))
    } catch {
      return undefined
    }
  }
  for (const { words, files } of commands) {
    if (files.some(file => file.glob || (file.text !== '/dev/null' && !inside(file.text)))) return false
    const [program, ...args] = words
    const name = program!.text
    const git = name === 'git'
    if (program!.glob && name !== '[') return false
    if (git ? !GIT_LOCAL.has(args[0]?.text ?? '') : !READERS.has(name) && !FILE_WRITERS.has(name)) return false
    for (const { text, glob } of git ? args.slice(1) : args) {
      if (text === '--' || text === '-') continue
      const value = text.startsWith('-') ? (text.includes('=') ? text.slice(text.indexOf('=') + 1) : '') : text
      if (text.startsWith('-') && (UNSAFE_OPTIONS.test(text) || (!value && text.includes('/')))) return false
      if (value && value !== '/dev/null' && !inside(value)) return false
      if (glob && FILE_WRITERS.has(name) && name !== 'rm') return false
    }
    if (name === 'cd') {
      if (args.length !== 1 || args[0]!.glob || args[0]!.text.startsWith('-')) return false
      cwd = inside(args[0]!.text)!
    }
  }
  return true
}

/**
 * Whether a tool call only reads and writes files of the worktree that was made for this session. The adapter has
 * already refused files outside it. A command counts only when every part of it is a plain file program working on
 * paths in the worktree: a script, a build or anything that could use the network still asks.
 */
export function staysInOwnWorktree(request: RuntimePermissionRequest, worktree: string): boolean {
  if (request.kind === 'read' || request.kind === 'search') return true
  if (isAcpMutationKind(request.kind)) {
    try {
      return request.locations.length > 0 && request.locations.every(({ path }) =>
        resolveInsideRoot(worktree, isAbsolute(path) ? path : join(worktree, path)))
    } catch {
      return false
    }
  }
  if (request.kind !== 'execute') return false
  const input = request.rawInput as { command?: unknown } | null | undefined
  const command = input && typeof input === 'object' ? input.command : undefined
  if (typeof command === 'string') return commandStays(command, worktree)
  // Codex names the shell and passes the line as its last argument.
  if (Array.isArray(command) && command.length === 3 && /^(?:ba|z)?sh$/u.test(basename(String(command[0])))
    && /^-l?c$/u.test(String(command[1]))) return commandStays(String(command[2]), worktree)
  return false
}
