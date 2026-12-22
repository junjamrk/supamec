import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { z } from 'zod'
import type { UsageContext, UsageLedger, UsageReading, UsageTicket } from '../model/usage.ts'
import { programTable, type ProgramReader } from '../runtime/programs/catalog.ts'
import { ConnectionError } from '../model/connection-types.ts'

const count = z.number().int().nonnegative().safe()
const receipt = z.object({
  input_tokens: count, output_tokens: count, cached_input_tokens: count.optional(),
  cache_read_input_tokens: count.optional(), cache_creation_input_tokens: count.optional(),
})
const claudeFrame = z.object({
  type: z.literal('result'), subtype: z.literal('success'), is_error: z.literal(false).optional(),
  result: z.string().optional(), structured_output: z.unknown().optional(), usage: z.unknown().optional(),
})
// Some hosts forward application-server quota notifications. Observe only events supplied by the CLI.
// A normal exec turn reports token usage, which must never be treated as a subscription percentage.
const windowReport = z.object({
  usedPercent:z.number().min(0).max(100), resetsAt:count, windowDurationMins:z.number().int().positive().max(525600),
})
const quotaNotice = z.object({
  method:z.literal('account/rateLimits/updated'),
  params:z.object({ rateLimits:z.object({
    primary:windowReport.nullish(), secondary:windowReport.nullish(),
  }) }),
})
const codexFrame = z.object({
  type: z.enum(['thread.started', 'turn.started', 'turn.completed', 'item.started', 'item.updated', 'item.completed']),
  usage: z.unknown().optional(),
  item: z.object({ type: z.enum(['agent_message', 'reasoning']), text: z.string().optional() }).optional(),
})

function cliUsage(raw: unknown): UsageReading {
  const result = receipt.safeParse(raw)
  if (!result.success) return { kind: 'unreported' }
  const u = result.data
  const input = u.input_tokens + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0)
  const output = u.output_tokens
  const cached = u.cached_input_tokens ?? u.cache_read_input_tokens ?? 0
  if (!Number.isSafeInteger(input + output) || cached > input) return { kind: 'unreported' }
  return { kind: 'measured', input, output, cached, cacheReported: (u.cached_input_tokens ?? u.cache_read_input_tokens) != null }
}

interface SingleCall<T> {
  reader: ProgramReader
  program: string
  model: string
  prompt: string
  instruction: string
  schema: Record<string, unknown>
  signal: AbortSignal
  context: UsageContext
  ledger: UsageLedger
  decode: (data: unknown) => T
  started?: (id: string) => void
}

function invalid(): never { throw new ConnectionError('provider_invalid', 502) }

/** A fresh working directory, a single prompt on stdin and a single validated final message. */
export async function oneShot<T>(request: SingleCall<T>): Promise<T> {
  const { reader, signal, model, program, context } = request
  if (signal.aborted) throw new ConnectionError('deadline')
  const cwd = mkdtempSync(join(tmpdir(), 'reading-'))
  let ticket: UsageTicket | undefined
  let usage: UsageReading = { kind: 'unreported' }
  let completed = false
  try {
    const args = [...reader.args]
    if (model) args.push(reader.modelFlag, model)
    let prompt = request.prompt
    const schema = JSON.stringify(request.schema)
    if (reader.kind === 'claude') {
      args.push('--system-prompt', request.instruction, reader.schemaFlag, schema)
    } else {
      const path = join(cwd, 'shape.json')
      writeFileSync(path, schema, { mode: 0o600, flag: 'wx' })
      args.push(reader.schemaFlag, path, '-')
      const input = z.record(z.unknown()).parse(JSON.parse(prompt))
      prompt = JSON.stringify({ ...input, instructions: request.instruction })
    }
    // Pass the CLI's own login context, never API keys, proxy secrets or a session token.
    const { HOME, LANG, LC_ALL, TMPDIR } = process.env
    const env = { HOME, PATH: reader.searchPath, LANG, LC_ALL, TMPDIR, NO_COLOR: '1', NO_BROWSER: '1', DISABLE_AUTOUPDATER: '1' }
    // The CLI may choose its own model. Keep this distinguishable from the unfiltered receipt.
    const billedAs = model || (programTable.find(row => row.id === program)?.label ?? program) + ' · CLI'
    ticket = request.ledger.begin({ provider: 'cli', program, model: billedAs, sourceKind: 'subscription', context })
    request.started?.(ticket.id)
    const child = spawn(reader.command, args, {
      cwd, env, shell: false, signal, killSignal: 'SIGKILL', stdio: ['pipe', 'pipe', 'ignore'],
    })
    const exit = new Promise(resolve => {
      child.once('error', () => resolve(-1))
      child.once('close', code => resolve(code))
    })
    child.stdin.on('error', () => {})
    child.stdin.end(prompt)
    let answer: unknown
    let size = 0
    let buffer = ''
    let done = false
    const accept = (line: string) => {
      if (!line.trim()) return
      if (done) invalid()
      const raw: unknown = JSON.parse(line)
      if (reader.kind === 'claude') {
        const frame = claudeFrame.parse(raw)
        usage = cliUsage(frame.usage)
        done = true
        answer = frame.structured_output ?? JSON.parse(frame.result ?? '')
      } else {
        // Reject tool events, refusals and extra or incomplete turns, including mixed messages.
        const notification=quotaNotice.safeParse(raw)
        if(notification.success){
          const limits=notification.data.params.rateLimits
          const windows=(['primary','secondary'] as const).flatMap(period=>{
            const report=limits[period]
            return report ? [{period,...report}] : []
          })
          request.ledger.limits.observe(program,windows)
          return
        }
        const frame = codexFrame.parse(raw)
        if (frame.type.startsWith('item.') && !frame.item) invalid()
        if (frame.type === 'item.completed' && frame.item?.type === 'agent_message') {
          if (answer !== undefined) invalid()
          answer = JSON.parse(frame.item.text ?? '')
        }
        if (frame.type === 'turn.completed') {
          usage = cliUsage(frame.usage)
          done = true
        }
      }
    }
    try {
      for await (const chunk of child.stdout.setEncoding('utf8')) {
        size += Buffer.byteLength(chunk)
        if (size > 2_097_152) invalid()
        buffer += chunk
        for (;;) {
          const eol = buffer.indexOf('\n')
          if (eol < 0) break
          accept(buffer.slice(0, eol))
          buffer = buffer.slice(eol + 1)
        }
      }
      accept(buffer)
    } catch {
      child.kill('SIGKILL')
      await exit
      invalid()
    }
    if (await exit !== 0 || signal.aborted) throw new ConnectionError('provider_error', 502)
    completed = true
    if (!done || answer === undefined) invalid()
    const validated = request.decode(answer)
    ticket.settle('ok', usage)
    return validated
  } catch (error) {
    const bad = completed || error instanceof ConnectionError && error.message === 'provider_invalid'
    ticket?.settle(signal.aborted ? 'interrupted' : bad ? 'invalid' : 'failed', usage)
    if (signal.aborted) throw new ConnectionError('deadline')
    if (!ticket) throw error
    throw new ConnectionError(bad ? 'provider_invalid' : 'provider_error', 502)
  } finally {
    rmSync(cwd, { force: true, recursive: true })
  }
}
