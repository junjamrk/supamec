import { isDeepStrictEqual } from 'node:util'
import type { HarnessLoopTool } from './agent-loop/types.ts'
import type { HarnessSession } from './schema.ts'
import type { HarnessStore } from './store.ts'
import type { HarnessCoreState } from './types.ts'

export type JsonSchemaContract = Record<string, unknown>

export interface SessionFinishContractConfig {
  readonly outputSchema: JsonSchemaContract
  /** When true (default), session blocks with `finish_contract_unmet` if it ends without a valid `finish` call. */
  readonly strict?: boolean
  /** Optional `SharedTask` ID bound to this session so a valid `finish` call advances task state atomically. */
  readonly taskId?: string
  /** Reset prior satisfied state when reusing a stateful session for a new structured turn. */
  readonly resetSatisfied?: boolean
}

export interface SessionFinishContractState extends SessionFinishContractConfig {
  readonly strict: boolean
  satisfied: boolean
  validatedOutput?: unknown
  validationAttempts: number
  steerRemindersSent: number
  lastValidationError?: string
}

function matchesPrimitiveType(value: unknown, expected: string): boolean {
  switch (expected) {
    case 'object':
      return typeof value === 'object' && value !== null && !Array.isArray(value)
    case 'array':
      return Array.isArray(value)
    case 'string':
      return typeof value === 'string'
    case 'number':
      return typeof value === 'number' && Number.isFinite(value)
    case 'integer':
      return typeof value === 'number' && Number.isInteger(value)
    case 'boolean':
      return typeof value === 'boolean'
    case 'null':
      return value === null
    default:
      return true
  }
}

export function validateAgainstJsonSchema(
  value: unknown,
  schema: JsonSchemaContract,
  path = '$',
): { ok: true; normalized: unknown } | { ok: false; errors: string[] } {
  const errors: string[] = []

  if (Array.isArray(schema.anyOf) && schema.anyOf.length > 0) {
    const passed = schema.anyOf.some(
      (sub) => sub && typeof sub === 'object' && validateAgainstJsonSchema(value, sub as JsonSchemaContract, path).ok,
    )
    if (!passed) {
      return { ok: false, errors: [`${path}: did not match any schema in anyOf`] }
    }
  }

  if (Array.isArray(schema.oneOf) && schema.oneOf.length > 0) {
    const matchCount = schema.oneOf.filter(
      (sub) => sub && typeof sub === 'object' && validateAgainstJsonSchema(value, sub as JsonSchemaContract, path).ok,
    ).length
    if (matchCount !== 1) {
      return { ok: false, errors: [`${path}: expected exactly 1 match in oneOf, matched ${matchCount}`] }
    }
  }

  if ('const' in schema && !Object.is(value, schema.const)) {
    errors.push(`${path}: expected constant ${JSON.stringify(schema.const)}`)
    return { ok: false, errors }
  }

  if (Array.isArray(schema.enum) && !schema.enum.some((item) => Object.is(value, item))) {
    errors.push(`${path}: value ${JSON.stringify(value)} not in enum [${schema.enum.map((e) => JSON.stringify(e)).join(', ')}]`)
    return { ok: false, errors }
  }

  const rawType = schema.type
  if (typeof rawType === 'string') {
    if (!matchesPrimitiveType(value, rawType)) {
      return { ok: false, errors: [`${path}: expected type '${rawType}', got ${value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value}`] }
    }
  } else if (Array.isArray(rawType)) {
    const okType = rawType.some((t) => typeof t === 'string' && matchesPrimitiveType(value, t))
    if (!okType) {
      return { ok: false, errors: [`${path}: expected one of types [${rawType.join(', ')}]`] }
    }
  }

  if (typeof value === 'string') {
    if (typeof schema.minLength === 'number' && value.length < schema.minLength) {
      errors.push(`${path}: string length ${value.length} < minLength ${schema.minLength}`)
    }
    if (typeof schema.maxLength === 'number' && value.length > schema.maxLength) {
      errors.push(`${path}: string length ${value.length} > maxLength ${schema.maxLength}`)
    }
    if (typeof schema.pattern === 'string') {
      try {
        const re = new RegExp(schema.pattern, 'u')
        if (!re.test(value)) {
          errors.push(`${path}: string does not match pattern '${schema.pattern}'`)
        }
      } catch {
        // Ignore invalid caller regex syntax
      }
    }
  }

  if (typeof value === 'number') {
    if (typeof schema.minimum === 'number' && value < schema.minimum) {
      errors.push(`${path}: ${value} < minimum ${schema.minimum}`)
    }
    if (typeof schema.maximum === 'number' && value > schema.maximum) {
      errors.push(`${path}: ${value} > maximum ${schema.maximum}`)
    }
  }

  if (Array.isArray(value)) {
    if (typeof schema.minItems === 'number' && value.length < schema.minItems) {
      errors.push(`${path}: array length ${value.length} < minItems ${schema.minItems}`)
    }
    if (typeof schema.maxItems === 'number' && value.length > schema.maxItems) {
      errors.push(`${path}: array length ${value.length} > maxItems ${schema.maxItems}`)
    }
    if (schema.items && typeof schema.items === 'object' && !Array.isArray(schema.items)) {
      const itemSchema = schema.items as JsonSchemaContract
      for (let i = 0; i < value.length; i += 1) {
        const sub = validateAgainstJsonSchema(value[i], itemSchema, `${path}[${i}]`)
        if (!sub.ok) errors.push(...sub.errors)
      }
    }
  }

  if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
    const obj = value as Record<string, unknown>
    const props =
      schema.properties && typeof schema.properties === 'object' && !Array.isArray(schema.properties)
        ? (schema.properties as Record<string, JsonSchemaContract>)
        : undefined
    const required = Array.isArray(schema.required)
      ? schema.required.filter((k): k is string => typeof k === 'string')
      : []

    for (const reqKey of required) {
      if (!(reqKey in obj) || obj[reqKey] === undefined) {
        errors.push(`${path}.${reqKey}: missing required property`)
      }
    }

    if (props) {
      for (const [k, propSchema] of Object.entries(props)) {
        if (k in obj && obj[k] !== undefined && propSchema && typeof propSchema === 'object') {
          const sub = validateAgainstJsonSchema(obj[k], propSchema, `${path}.${k}`)
          if (!sub.ok) errors.push(...sub.errors)
        }
      }
    }

    if (schema.additionalProperties === false && props) {
      for (const key of Object.keys(obj)) {
        if (!(key in props)) {
          errors.push(`${path}.${key}: unexpected additional property`)
        }
      }
    } else if (
      schema.additionalProperties &&
      typeof schema.additionalProperties === 'object' &&
      !Array.isArray(schema.additionalProperties)
    ) {
      const addSchema = schema.additionalProperties as JsonSchemaContract
      for (const [key, val] of Object.entries(obj)) {
        if (props && key in props) continue
        const sub = validateAgainstJsonSchema(val, addSchema, `${path}.${key}`)
        if (!sub.ok) errors.push(...sub.errors)
      }
    }
  }

  if (errors.length > 0) {
    return { ok: false, errors }
  }
  return { ok: true, normalized: value }
}

export function buildFinishToolParameters(outputSchema: JsonSchemaContract): Record<string, unknown> {
  if (outputSchema.type === 'object') {
    return outputSchema
  }
  return {
    type: 'object',
    additionalProperties: false,
    properties: {
      result: outputSchema,
    },
    required: ['result'],
  }
}

function unwrapFinishArguments(rawParams: Record<string, unknown>, outputSchema: JsonSchemaContract): unknown {
  if (outputSchema.type !== 'object') {
    return 'result' in rawParams ? rawParams.result : rawParams
  }
  const direct = validateAgainstJsonSchema(rawParams, outputSchema)
  if (direct.ok) return rawParams
  const props =
    outputSchema.properties && typeof outputSchema.properties === 'object'
      ? (outputSchema.properties as Record<string, unknown>)
      : {}
  for (const wrapperKey of ['output', 'result', 'payload'] as const) {
    if (!(wrapperKey in props) && wrapperKey in rawParams && Object.keys(rawParams).length === 1) {
      return rawParams[wrapperKey]
    }
  }
  return rawParams
}

export function configureSessionFinishContract(
  core: HarnessCoreState,
  sessionId: string,
  config: SessionFinishContractConfig,
): SessionFinishContractState {
  const map = core.finishContracts
  const existing = getSessionFinishContract(core, sessionId)
  const reset = config.resetSatisfied === true || Boolean(existing && (
    (config.taskId !== undefined && config.taskId !== existing.taskId) ||
    !isDeepStrictEqual(existing.outputSchema, config.outputSchema)
  ))
  const next: SessionFinishContractState = {
    outputSchema: config.outputSchema,
    strict: config.strict !== false,
    ...(config.taskId ?? existing?.taskId ? { taskId: config.taskId ?? existing?.taskId } : {}),
    satisfied: reset ? false : (existing?.satisfied ?? false),
    ...(!reset && existing?.validatedOutput !== undefined ? { validatedOutput: existing.validatedOutput } : {}),
    validationAttempts: reset ? 0 : (existing?.validationAttempts ?? 0),
    steerRemindersSent: reset ? 0 : (existing?.steerRemindersSent ?? 0),
    ...(!reset && existing?.lastValidationError ? { lastValidationError: existing.lastValidationError } : {}),
  }
  map.set(sessionId, next)

  const sess = core.store.getSession(sessionId)
  if (sess) {
    core.emitAndRecordEvent({
      runId: sess.runId,
      sessionId,
      kind: 'session.finish_contract_configured',
      taintTags: sess.taintTags,
      payload: {
        strict: next.strict,
        taskId: next.taskId ?? null,
        outputSchema: next.outputSchema,
        ...(next.satisfied ? { carriedOutput: next.validatedOutput } : {}),
      },
      nowMs: core.nowMs(),
    })
  }
  return next
}

export function getSessionFinishContract(
  core: HarnessCoreState,
  sessionId: string,
): SessionFinishContractState | undefined {
  const cached = core.finishContracts.get(sessionId)
  if (cached) return cached

  const reconstructed = readPersistedContract(core.store, sessionId)
  if (!reconstructed) return undefined
  core.finishContracts.set(sessionId, reconstructed)
  return reconstructed
}

export function isSessionBlockedByUnmetFinishContract(
  core: HarnessCoreState,
  sessionId: string | undefined,
): boolean {
  if (!sessionId) return false
  const contract = getSessionFinishContract(core, sessionId)
  return Boolean(contract && contract.strict && !contract.satisfied)
}

export function getSessionFinishedOutput<T = unknown>(
  coreOrStore: HarnessCoreState | HarnessStore,
  sessionId: string,
): T | undefined {
  const contract = 'lcmManagers' in coreOrStore
    ? getSessionFinishContract(coreOrStore, sessionId)
    : readPersistedContract(coreOrStore, sessionId)
  return contract?.satisfied ? contract.validatedOutput as T : undefined
}

function readPersistedContract(store: HarnessStore, sessionId: string): SessionFinishContractState | undefined {
  const session = store.getSession(sessionId)
  if (!session) return undefined
  const configured = store.latestSessionEvent(session.runId, sessionId, 'session.finish_contract_configured')
  const cfg = configured?.payload as { outputSchema?: JsonSchemaContract; strict?: boolean; taskId?: string; carriedOutput?: unknown } | undefined
  if (!configured || !cfg?.outputSchema) return undefined
  const finished = store.latestSessionEvent(session.runId, sessionId, 'session.finish_contract_satisfied')
  const output = finished && finished.seq > configured.seq
    ? (finished.payload as { output?: unknown }).output
    : cfg.carriedOutput
  return {
    outputSchema: cfg.outputSchema, strict: cfg.strict !== false, ...(cfg.taskId ? { taskId: cfg.taskId } : {}),
    satisfied: output !== undefined, validatedOutput: output, validationAttempts: output !== undefined ? 1 : 0,
    steerRemindersSent: 0,
  }
}

export function formatFinishContractSystemInstruction(contract: SessionFinishContractState): string {
  return [
    '<finish_output_contract>',
    'You MUST conclude your work by calling the `finish` tool with a JSON payload strictly conforming to this JSON Schema:',
    JSON.stringify(contract.outputSchema),
    'Do not finish with plain text alone; your task will remain blocked until `finish` validates and succeeds.',
    '</finish_output_contract>',
  ].join('\n')
}

export function createFinishContractLoopTool(opts: {
  core: HarnessCoreState
  session: HarnessSession
  contract: SessionFinishContractState
  onSatisfied?: (validatedOutput: unknown, serializedJson: string) => void
}): HarnessLoopTool {
  const { core, session, contract, onSatisfied } = opts
  return {
    name: 'finish',
    description:
      'Validate and submit the final structured deliverable required by this session outputSchema contract.',
    parameters: buildFinishToolParameters(contract.outputSchema),
    replay: 'safe',
    execute: (rawParams) => {
      contract.validationAttempts += 1
      const candidate = unwrapFinishArguments(rawParams ?? {}, contract.outputSchema)
      const check = validateAgainstJsonSchema(candidate, contract.outputSchema)
      if (!check.ok) {
        const errText = `Output schema validation failed: ${check.errors.join('; ')}. Fix the fields and call finish again.`
        contract.lastValidationError = errText
        return {
          ok: false,
          error: errText,
          errors: check.errors,
        }
      }

      const serialized = JSON.stringify(check.normalized)
      contract.satisfied = true
      contract.validatedOutput = check.normalized
      contract.lastValidationError = undefined

      const now = core.nowMs()
      const latestSess = core.store.getSession(session.sessionId) ?? session
      core.emitAndRecordEvent({
        runId: session.runId,
        sessionId: session.sessionId,
        kind: 'session.finish_contract_satisfied',
        taintTags: latestSess.taintTags,
        payload: {
          taskId: contract.taskId ?? null,
          output: check.normalized,
          attempts: contract.validationAttempts,
        },
        nowMs: now,
      })

      // Automatically advance any bound or claimed SharedTask once schema validation succeeds
      const tasks = core.store.listTasks(session.runId)
      const targetTask = contract.taskId
        ? tasks.find((t) => t.taskId === contract.taskId)
        : tasks.find((t) => t.claimedBySessionId === session.sessionId && t.status === 'claimed')

      let advancedTaskStatus: string | undefined
      if (targetTask && targetTask.status === 'claimed' && targetTask.claimedBySessionId === session.sessionId) {
        const isReadOnly =
          latestSess.sandboxTier === 'seatbelt_ro'
          || latestSess.desiredPermission === 'read_only'
          || Boolean(core.sessionToolsDeny.get(latestSess.sessionId)?.has('__READ_ONLY__'))
        const deferWritableToHostFacts =
          !targetTask.requiresVerification
          && !isReadOnly
          && (latestSess.workspaceMode === 'worktree' || latestSess.sandboxTier === 'seatbelt_rw' || latestSess.sandboxTier === 'srt')
        if (deferWritableToHostFacts) {
          // Persist validated summary while keeping status='claimed' so settleClaimedSessionTasksOnSuccess
          // runs the affirmative HOST_FACTS gate before marking 'done' or unlocking downstream tasks.
          core.store.updateTask({
            runId: session.runId,
            sessionId: session.sessionId,
            taskId: targetTask.taskId,
            expectedVersion: targetTask.version,
            status: 'claimed',
            resultSummary: serialized.slice(0, 4_000),
            nowMs: now,
          })
          advancedTaskStatus = 'claimed'
        } else {
          const nextStatus = targetTask.requiresVerification ? 'ready_for_verification' : 'done'
          const updated = core.store.updateTask({
            runId: session.runId,
            sessionId: session.sessionId,
            taskId: targetTask.taskId,
            expectedVersion: targetTask.version,
            status: nextStatus,
            resultSummary: serialized.slice(0, 4_000),
            nowMs: now,
          })
          if (updated.updated && updated.task) {
            advancedTaskStatus = updated.task.status
            core.emitAndRecordEvent({
              runId: session.runId,
              sessionId: session.sessionId,
              kind: 'task.updated',
              taintTags: latestSess.taintTags,
              payload: {
                taskId: updated.task.taskId,
                status: updated.task.status,
                version: updated.task.version,
                viaFinishContract: true,
              },
              nowMs: now,
              canonicalSse: {
                event: 'task.updated',
                payload: {
                  taskId: updated.task.taskId,
                  status: updated.task.status,
                  version: updated.task.version,
                },
              },
            })
            if (updated.task.status === 'done') core.onTaskCompleted?.(updated.task, session.sessionId, now)
          }
        }
      }

      onSatisfied?.(check.normalized, serialized)
      return {
        ok: true,
        finished: true,
        ...(advancedTaskStatus ? { taskStatus: advancedTaskStatus } : {}),
        output: check.normalized,
      }
    },
  }
}
