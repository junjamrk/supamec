import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { z } from 'zod'
import type { UsageContext, UsageLedger, UsageReading, UsageTicket } from '../model/usage.ts'
import { programTable, type ProgramReader } from '../runtime/programs/catalog.ts'
import { programLaunch } from '../runtime/programs/launch.ts'
import { configureKey, type AgentKey } from '../runtime/programs/key.ts'
import { meterTicket } from '../model/router/accounting.ts'
import { beginRoutedAttempt } from '../model/router/budget.ts'
import { checkProviderOutput } from '../model/router/provider-output.ts'
import { usageCostUsd } from '../model/router/pricing.ts'
import type { BudgetLimits, ModelPricing } from '../model/router/types.ts'
import { piResult } from './pi-result.ts'
import { ConnectionError } from '../model/connection-types.ts'
import { extractJsonText } from '../model/structured.ts'
import type { ReadingPrompt, ResidentReaders } from './resident-reader.ts'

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
const metadataWarning = z.object({
  type: z.literal('item.completed'),
  item: z.object({ id:z.string(), type:z.literal('error'), severity:z.literal('warning'), message:z.string() }).strict(),
}).strict()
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

interface AgentPrompt {
  prompt: string
  instruction: string
  schema?: Record<string, unknown>
}

export function agentBound({ prompt, instruction, schema }: AgentPrompt, output = 4096) {
  return Buffer.byteLength(prompt) + Buffer.byteLength(instruction) + Buffer.byteLength(JSON.stringify(schema ?? {})) + output + 128
}

interface SingleCall<T> extends AgentPrompt {
  key?: AgentKey & { id: string; local: boolean; pricing?: ModelPricing; budget?: { limits: BudgetLimits; runId: string } }
  outputBound?: number
  reader: ProgramReader
  program: string
  model: string
  signal: AbortSignal
  context: UsageContext
  ledger: UsageLedger
  decode: (data: unknown) => T
  started?: (id: string) => void
  /** Asks an agent that is already running. Without it, or when it cannot answer, the program runs once. */
  resident?: (prompt: ReadingPrompt, signal: AbortSignal) => ReturnType<ResidentReaders['ask']>
}

function invalid(): never { throw new ConnectionError('provider_invalid', 502) }

/** A fresh working directory, a single prompt on stdin and a single validated final message. */
export async function oneShot<T>(request: SingleCall<T>): Promise<T> {
  const { reader, signal, model, program, context, key } = request
  if (signal.aborted) throw new ConnectionError('deadline')
  const cwd = mkdtempSync(join(tmpdir(), 'reading-'))
  let ticket: UsageTicket | undefined
  let usage: UsageReading = { kind: 'unreported' }
  let completed = false
  let reported: unknown
  let output: string | undefined
  // 回答无法采纳也已消耗这次调用。先收齐程序回执，按同一份单价结算，不能因校验失败丢掉分项。
  function settle(outcome: Parameters<UsageTicket['settle']>[0]) {
    if (!ticket) return
    // Pi 在上游未报用量时会补两个零。没有回答、也没有计数时保留未知。
    if (usage.kind === 'measured' && !usage.input && !usage.output) usage = { kind: 'unreported' }
    if (key && (reported !== undefined || (usage.kind === 'unreported' && output !== undefined))) {
      const meter = meterTicket(ticket, JSON.stringify([request.instruction, request.prompt, request.schema]), key.pricing)
      if (reported !== undefined) meter.wire(reported)
      if (output !== undefined) meter.output(output)
      meter.finish(outcome)
    } else {
      if (key && usage.kind !== 'unreported') usage = { ...usage, costUsd: usageCostUsd(key.pricing, usage) }
      ticket.settle(outcome, usage)
    }
  }

  try {
    const args = [...reader.args]
    if (model && !key) args.push(reader.modelFlag, model)
    let prompt = request.prompt
    const schema = JSON.stringify(request.schema ?? {})
    // 订阅只继承登录目录。密钥模式使用单独的空目录，程序退出即清理。
    const { HOME, LANG, LC_ALL, TMPDIR } = process.env
    const subscribedCodex = !key && reader.kind === 'codex'
    const env = key ? configureKey(cwd, reader, key, model, args) : {
      ...(reader.kind === 'pi' && { PI_OFFLINE:'1', PI_SKIP_VERSION_CHECK:'1' }),
      HOME, PATH: reader.searchPath, LANG, LC_ALL, TMPDIR, NO_COLOR:'1', NO_BROWSER:'1', DISABLE_AUTOUPDATER:'1',
    }
    if (key) {
      const instruction = request.instruction + (request.schema ? '\n仅返回符合以下结构的 JSON。\n' + schema : '')
      if (reader.kind === 'codex') {
        prompt = instruction + '\n\n' + prompt
        args.push('-')
      } else args.push('--system-prompt', instruction)
    } else if (reader.kind === 'pi') {
      args.push('--system-prompt', request.instruction + '\n仅返回符合以下结构的 JSON。\n' + schema)
    } else if (reader.kind === 'claude') {
      args.push('--system-prompt', request.instruction, reader.schemaFlag, schema)
    } else {
      const path = join(cwd, 'shape.json')
      writeFileSync(path, schema, { mode: 0o600, flag: 'wx' })
      args.push(reader.schemaFlag, path, '-')
      const input = z.record(z.unknown()).parse(JSON.parse(prompt))
      prompt = JSON.stringify({ ...input, instructions: request.instruction })
    }
    // The CLI may choose its own model. Keep this distinguishable from the unfiltered receipt.
    const billedAs = model || (programTable.find(row => row.id === program)?.label ?? program) + ' · CLI'
    if (key?.secret) {
      checkProviderOutput(key.secret, [args, prompt])
    }
    const begin = () => {
      if (key) {
        const attempt = {
          provider: key.id, model, program, context, bound: agentBound(request, request.outputBound),
          sourceKind: key.local ? 'local' as const : 'metered' as const,
        }
        ticket = key.budget ? beginRoutedAttempt(request.ledger, key.budget.limits, key.budget.runId, attempt)
          : request.ledger.begin(attempt)
      } else {
        ticket = request.ledger.begin({ provider: 'cli', program, model: billedAs, sourceKind: 'subscription', context })
      }
      request.started?.(ticket.id)
    }
    begin()
    if (request.resident) {
      const answered = await request.resident(request, signal).catch(error => {
        if (signal.aborted) throw error
        return undefined
      })
      if (answered) {
        usage = answered.usage
        output = answered.text
        completed = true
        try {
          if (answered.toolUsed) invalid()
          if (key?.secret) checkProviderOutput(key.secret, output)
          const validated = request.decode(request.schema ? JSON.parse(extractJsonText(output)) : output)
          settle('ok')
          return validated
        } catch {
          // The answer was paid for but does not fit. A single run can hold the program to the schema.
          settle('invalid')
          usage = { kind: 'unreported' }
          output = undefined
          completed = false
          begin()
        }
      }
    }
    // Codex 自带沙盒，外套会被 macOS 拒绝；订阅直接用它自己的登录目录。
    const launch = subscribedCodex ? { command: reader.command, args } : programLaunch(reader.command, args, HOME)
    const child = spawn(launch.command, launch.args, {
      cwd, env, shell: false, signal, killSignal: 'SIGKILL', stdio: ['pipe', 'pipe', 'ignore'],
    })
    const exit = new Promise(resolve => {
      child.once('error', () => resolve(-1))
      child.once('close', code => resolve(code))
    })
    child.stdin.on('error', () => {})
    child.stdin.end(prompt)
    let structured: unknown
    let size = 0
    let buffer = ''
    let done = false
    let started = false
    let warned = false
    const pi = reader.kind === 'pi' ? piResult(key?.wireApi === 'chat') : undefined
    const accept = (line: string) => {
      if (!line.trim()) return
      if (done) invalid()
      const raw: unknown = JSON.parse(line)
      if (key?.secret) checkProviderOutput(key.secret, raw)
      if (pi) return pi.accept(raw)
      if (reader.kind === 'claude') {
        const frame = claudeFrame.parse(raw)
        usage = cliUsage(frame.usage)
        done = true
        structured = frame.structured_output
        output = structured == null ? frame.result ?? '' : JSON.stringify(structured)
      } else {
        // Reject tool events, refusals and extra or incomplete turns, including mixed messages.
        const notification=quotaNotice.safeParse(raw)
        if(notification.success){
          if (key) return
          const limits=notification.data.params.rateLimits
          const windows=(['primary','secondary'] as const).flatMap(period=>{
            const report=limits[period]
            return report ? [{period,...report}] : []
          })
          request.ledger.limits.observe(program,windows)
          return
        }
        if (key && !started && !warned) {
          const info = metadataWarning.safeParse(raw)
          if (info.success && info.data.item.message === 'Model metadata for `' + model +
            '` not found. Defaulting to fallback metadata; this can degrade performance and cause issues.') {
            warned = true
            return
          }
        }
        const frame = codexFrame.parse(raw)
        if (frame.type === 'turn.started') {
          if (started) invalid()
          started = true
        }
        if (frame.type.startsWith('item.') && !frame.item) invalid()
        if (frame.type === 'item.completed' && frame.item?.type === 'agent_message') {
          if (output !== undefined) invalid()
          output = frame.item.text ?? ''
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
      if (pi) {
        const result = pi.result()
        usage = result.usage
        reported = result.wire
        if (key?.secret) checkProviderOutput(key.secret, result.text)
        output = result.text
        done = true
      }
    } catch {
      child.kill('SIGKILL')
      await exit
      invalid()
    }
    if (await exit !== 0 || signal.aborted) throw new ConnectionError('provider_error', 502)
    completed = true
    if (!done || output === undefined) invalid()
    const answer: unknown = structured ?? (request.schema ? JSON.parse(output) : output)
    if (key?.secret) checkProviderOutput(key.secret, answer)
    const validated = request.decode(answer)
    if (key?.secret) checkProviderOutput(key.secret, validated)
    settle('ok')
    return validated
  } catch (error) {
    const bad = completed || error instanceof ConnectionError && error.message === 'provider_invalid'
    settle(signal.aborted ? 'interrupted' : bad ? 'invalid' : 'failed')
    if (signal.aborted) throw new ConnectionError('deadline')
    if (!ticket) throw error
    throw new ConnectionError(bad ? 'provider_invalid' : 'provider_error', 502)
  } finally {
    rmSync(cwd, { force: true, recursive: true })
  }
}
