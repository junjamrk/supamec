import { createHash, randomUUID } from 'node:crypto'
import { readFileSync, mkdirSync, writeFileSync, linkSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import { zodToJsonSchema } from 'zod-to-json-schema'
import type { ModelPort, ModelRequest } from '../ports.ts'

export function extractJsonText(raw: string): string {
  const trimmed = raw.trim()
  // Try raw JSON first (objects, arrays, and JSON scalars/strings) so valid JSON containing
  // embedded markdown code fences is never corrupted.
  if (trimmed.length > 0) {
    try {
      JSON.parse(trimmed)
      return trimmed
    } catch { /* inspect fenced blocks below */ }
  }
  const fenced = /^```(?:json)?\s*([\s\S]*?)```$/i.exec(trimmed)
  if (fenced?.[1]) return fenced[1].trim()
  const embeddedFence = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed)
  if (embeddedFence?.[1]) {
    const candidate = embeddedFence[1].trim()
    if (candidate.startsWith('{') || candidate.startsWith('[')) return candidate
  }
  return trimmed
}

export class ModelFailure extends Error {
  readonly kind: 'route' | 'transport' | 'invalid_output' | 'missing_record' | 'refused'
  readonly httpStatus?: number
  readonly quotaExhausted?: boolean
  constructor(
    kind: ModelFailure['kind'],
    detail?: { readonly httpStatus?: number; readonly quotaExhausted?: boolean },
  ) {
    super('Structured model: ' + kind)
    this.kind = kind
    if (detail?.httpStatus !== undefined) this.httpStatus = detail.httpStatus
    if (detail?.quotaExhausted !== undefined) this.quotaExhausted = detail.quotaExhausted
  }
}

export class ModelPolicyViolationError extends ModelFailure {
  readonly code = 'policy_violation' as const
  readonly providerId?: string
  readonly model?: string
  readonly sensitivity: ModelRequest<unknown>['sensitivity']

  constructor(
    message: string,
    details: { providerId?: string, model?: string, sensitivity: ModelRequest<unknown>['sensitivity'] },
  ) {
    super('route')
    this.name = 'ModelPolicyViolationError'
    this.message = message
    this.providerId = details.providerId
    this.model = details.model
    this.sensitivity = details.sensitivity
  }
}

function schemaOf<T>(req: ModelRequest<T>) {
  if (
    !/^[a-zA-Z0-9_-]{1,64}$/.test(req.schemaName) ||
    !req.promptVersion.trim() ||
    !req.instructions.trim() ||
    !['classify', 'decision', 'knowledge', 'chief', 'draft', 'rule'].includes(req.purpose) ||
    !['normal', 'unknown', 'l4'].includes(req.sensitivity)
  ) {
    throw new ModelFailure('route')
  }
  return zodToJsonSchema(req.output, { $refStrategy: 'none', target: 'jsonSchema7' })
}

export function modelRecordKey<T>(model: string, req: ModelRequest<T>) {
  return createHash('sha256').update(JSON.stringify([
    model, req.purpose, req.promptVersion, req.sensitivity,
    req.instructions, req.context, req.schemaName, schemaOf(req),
  ])).digest('hex')
}

export class RecordedModel implements ModelPort {
  readonly model: string
  private records: ReadonlyMap<string, unknown> | string
  constructor(model: string, records: ReadonlyMap<string, unknown> | string) {
    this.model = model
    this.records = records
  }
  async generate<T>(req: ModelRequest<T>): Promise<T> {
    const key = modelRecordKey(this.model, req)
    let raw: unknown
    if (typeof this.records === 'string') {
      try {
        raw = JSON.parse(readFileSync(join(this.records, key + '.json'), 'utf8'))
      } catch (error) {
        throw new ModelFailure((error as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing_record' : 'invalid_output')
      }
    } else {
      if (!this.records.has(key)) throw new ModelFailure('missing_record')
      raw = this.records.get(key)
    }
    const value = req.output.safeParse(raw)
    if (!value.success) throw new ModelFailure('invalid_output')
    return value.data
  }
}

// Recording is explicit. Files contain the validated response, never the input conversation or credential.
export function recordingModel(source: ModelPort, directory: string): ModelPort {
  const replay = new RecordedModel(source.model, directory)
  return {
    model: source.model,
    async generate<T>(req: ModelRequest<T>) {
      try {
        return await replay.generate(req)
      } catch (e) {
        if (!(e instanceof ModelFailure) || e.kind !== 'missing_record') throw e
      }
      const value = req.output.parse(await source.generate(req))
      mkdirSync(directory, { recursive: true, mode: 0o700 })
      const dest = join(directory, modelRecordKey(source.model, req) + '.json')
      const tmp = dest + '.' + randomUUID()
      try {
        writeFileSync(tmp, JSON.stringify(value), { flag: 'wx', mode: 0o600 })
        try {
          linkSync(tmp, dest)
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e
        }
      } finally {
        try {
          unlinkSync(tmp)
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e
        }
      }
      return replay.generate(req)
    },
  }
}
