/**
 * Evaluation of `@earendil-works/pi-agent-core` (`^1.8.0`) in Node 24.15.0 + `core/tsconfig.json`:
 * - ESM resolution and TypeScript `.d.ts` declarations (`strict`, `noUncheckedIndexedAccess`,
 *   `erasableSyntaxOnly`, `verbatimModuleSyntax`, `module: nodenext`) are compatible.
 * - `Agent` provides native tool-calling loop, `beforeToolCall`/`afterToolCall` hooks,
 *   `finishTurn` turn-budget enforcement, `steer()`, `abort()`, and `subscribe()` events.
 * - This module wraps `Agent` behind an SDK-independent interface (`HarnessAgentLoop`) so all
 *   coordinator persistence (`runs`, `sessions`, `events`, `board_messages`, `shared_tasks`) in
 *   SQLite/JSON stays 100% decoupled from `@earendil-works/pi-agent-core`.
 */
import {
  Agent,
  type AgentEvent,
  type AgentTool,
  type AgentToolResult,
  type StreamFn,
} from '@earendil-works/pi-agent-core'
import {
  createAssistantMessageEventStream,
  getCurrentSystemPrompt,
  type AssistantMessage,
  type JsonObject,
  type Message,
  type Model,
  type TextContent,
  type ToolCall,
  type TranscriptContext,
  type Usage,
} from '@earendil-works/pi-ai'
import type { ChatModelPort, ChatTurnMessage, ToolDefinitionSpec } from '../model/aiu-gateway.ts'

export interface HarnessLoopTool {
  readonly name: string
  readonly description: string
  readonly parameters: Record<string, unknown>
  execute(
    params: Record<string, unknown>,
    ctx: { toolCallId: string; signal?: AbortSignal },
  ): Promise<unknown> | unknown
}

export type HarnessLoopEvent =
  | { type: 'turn_start'; turn: number }
  | { type: 'text_delta'; delta: string }
  | { type: 'tool_start'; toolName: string; toolCallId: string; args: unknown }
  | { type: 'tool_end'; toolName: string; toolCallId: string; result: unknown; isError: boolean }
  | { type: 'turn_end'; turn: number; usage: { input: number; output: number; total: number } }
  | { type: 'completed'; text: string; turns: number; totalTokens: number }
  | { type: 'aborted'; reason: string }
  | { type: 'error'; message: string }

export interface HarnessAgentLoopOptions {
  sessionId: string
  model: string
  systemPrompt?: string
  sensitivity?: 'normal' | 'l4' | 'unknown'
  modelPort: ChatModelPort
  tools?: readonly HarnessLoopTool[]
  maxTurns?: number
  budgetTokens?: number
  onEvent?: (event: HarnessLoopEvent) => void | Promise<void>
  beforeToolCall?: (toolName: string, args: unknown) => Promise<{ block?: boolean; reason?: string } | undefined>
}

export interface HarnessAgentLoopResult {
  text: string
  turns: number
  inputTokens: number
  outputTokens: number
  totalTokens: number
  stoppedReason: 'completed' | 'max_turns' | 'budget_exceeded' | 'aborted' | 'error'
  errorMessage?: string
}

function emptyPiUsage(): Usage {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  }
}

function buildPiModel(modelId: string): Model<'openai-completions'> {
  return {
    id: modelId || 'Aiden/aiu-gpt-6-astra',
    name: modelId || 'Aiden/aiu-gpt-6-astra',
    api: 'openai-completions',
    provider: 'aiu-gateway',
    baseUrl: 'http://127.0.0.1:8788/v1',
    reasoning: false,
    input: ['text'],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 128_000,
    maxTokens: 8_192,
  }
}

function extractTextContent(content: Message['content']): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts: string[] = []
  for (const item of content) {
    if (item.type === 'text') {
      parts.push(item.text)
    }
  }
  return parts.join('\n')
}

function toChatTurnMessages(messages: readonly Message[]): ChatTurnMessage[] {
  const out: ChatTurnMessage[] = []
  for (const msg of messages) {
    if (msg.role === 'system') {
      continue
    }
    if (msg.role === 'user') {
      out.push({ role: 'user', content: extractTextContent(msg.content) })
      continue
    }
    if (msg.role === 'assistant') {
      const textParts: string[] = []
      const toolCalls: NonNullable<Extract<ChatTurnMessage, { role: 'assistant' }>['toolCalls']> = []
      for (const block of msg.content) {
        if (block.type === 'text') {
          textParts.push(block.text)
        } else if (block.type === 'toolCall') {
          toolCalls.push({
            callId: block.id,
            name: block.name,
            argumentsJson: JSON.stringify(block.arguments ?? {}),
          })
        }
      }
      out.push({
        role: 'assistant',
        content: textParts.join('\n'),
        ...(toolCalls.length > 0 ? { toolCalls } : {}),
      })
      continue
    }
    if (msg.role === 'toolResult') {
      out.push({
        role: 'tool',
        callId: msg.toolCallId,
        name: msg.toolName,
        output: extractTextContent(msg.content),
      })
    }
  }
  return out
}

export function createChatModelPortStreamFn(
  modelPort: ChatModelPort,
  opts: {
    tools?: readonly HarnessLoopTool[]
    sensitivity?: 'normal' | 'l4' | 'unknown'
    defaultSystemPrompt?: string
  } = {},
): StreamFn {
  const toolSpecs: ToolDefinitionSpec[] = (opts.tools ?? []).map((t) => ({
    name: t.name,
    description: t.description,
    parameters: t.parameters,
  }))

  return (model, transcript: TranscriptContext, streamOptions) => {
    const stream = createAssistantMessageEventStream()

    queueMicrotask(async () => {
      const startedAt = Date.now()
      try {
        if (streamOptions?.signal?.aborted) {
          const abortedMsg: AssistantMessage = {
            role: 'assistant',
            content: [],
            api: model.api,
            provider: model.provider,
            model: model.id,
            usage: emptyPiUsage(),
            stopReason: 'aborted',
            errorMessage: 'Aborted before request',
            timestamp: startedAt,
          }
          stream.push({ type: 'error', reason: 'aborted', error: abortedMsg })
          stream.end(abortedMsg)
          return
        }

        const instructions = getCurrentSystemPrompt(transcript.messages) || opts.defaultSystemPrompt || ''
        const turnMessages = toChatTurnMessages(transcript.messages)

        const response = await modelPort.turn({
          instructions,
          messages: turnMessages,
          tools: toolSpecs,
          sensitivity: opts.sensitivity ?? 'normal',
        })

        const content: Array<TextContent | ToolCall> = []
        if (response.text) {
          content.push({ type: 'text', text: response.text })
        }
        for (const tc of response.toolCalls) {
          let parsedArgs: JsonObject = {}
          try {
            const raw = JSON.parse(tc.argumentsJson || '{}')
            if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
              parsedArgs = raw as JsonObject
            }
          } catch {
            parsedArgs = {}
          }
          content.push({
            type: 'toolCall',
            id: tc.callId,
            name: tc.name,
            arguments: parsedArgs,
          })
        }

        const usage: Usage = {
          input: response.usage.inputTokens,
          output: response.usage.outputTokens,
          cacheRead: response.usage.cachedInputTokens,
          cacheWrite: 0,
          totalTokens: response.usage.totalTokens,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        }

        const stopReason = response.toolCalls.length > 0 ? 'toolUse' : 'stop'
        const assistantMessage: AssistantMessage = {
          role: 'assistant',
          content,
          api: model.api,
          provider: model.provider,
          model: response.model || model.id,
          usage,
          stopReason,
          timestamp: startedAt,
        }

        stream.push({ type: 'start', partial: assistantMessage })
        if (response.text) {
          stream.push({
            type: 'text_delta',
            contentIndex: 0,
            delta: response.text,
            partial: assistantMessage,
          })
        }
        stream.push({ type: 'done', reason: stopReason, message: assistantMessage })
        stream.end(assistantMessage)
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        const errorMsg: AssistantMessage = {
          role: 'assistant',
          content: [],
          api: model.api,
          provider: model.provider,
          model: model.id,
          usage: emptyPiUsage(),
          stopReason: streamOptions?.signal?.aborted ? 'aborted' : 'error',
          errorMessage: message,
          timestamp: startedAt,
        }
        stream.push({
          type: 'error',
          reason: streamOptions?.signal?.aborted ? 'aborted' : 'error',
          error: errorMsg,
        })
        stream.end(errorMsg)
      }
    })

    return stream
  }
}

export class HarnessAgentLoop {
  readonly sessionId: string
  private readonly agent: Agent
  private readonly maxTurns: number
  private readonly budgetTokens: number
  private readonly onEvent?: (event: HarnessLoopEvent) => void | Promise<void>
  private turns = 0
  private inputTokens = 0
  private outputTokens = 0
  private totalTokens = 0
  private stoppedReason: HarnessAgentLoopResult['stoppedReason'] = 'completed'
  private lastText = ''
  private errorMessage: string | undefined

  constructor(options: HarnessAgentLoopOptions) {
    this.sessionId = options.sessionId
    this.maxTurns = Math.max(1, options.maxTurns ?? 8)
    this.budgetTokens = Math.max(0, options.budgetTokens ?? 64_000)
    this.onEvent = options.onEvent

    const tools = options.tools ?? []
    const agentTools: AgentTool<Record<string, unknown>, unknown>[] = tools.map((tool) => ({
      name: tool.name,
      label: tool.name,
      description: tool.description,
      parameters: tool.parameters,
      execute: async (toolCallId, params, signal): Promise<AgentToolResult<unknown>> => {
        const raw = await tool.execute((params ?? {}) as Record<string, unknown>, {
          toolCallId,
          signal,
        })
        const serialized = typeof raw === 'string' ? raw : JSON.stringify(raw ?? {})
        return {
          content: [{ type: 'text', text: serialized }],
          details: raw,
        }
      },
    }))

    const streamFn = createChatModelPortStreamFn(options.modelPort, {
      tools,
      sensitivity: options.sensitivity ?? 'normal',
      defaultSystemPrompt: options.systemPrompt,
    })

    this.agent = new Agent({
      sessionId: options.sessionId,
      initialState: {
        systemPrompt: options.systemPrompt ?? '',
        model: buildPiModel(options.model),
        tools: agentTools,
      },
      streamFn,
      beforeToolCall: options.beforeToolCall
        ? async (ctx) => options.beforeToolCall!(ctx.toolCall.name, ctx.args)
        : undefined,
      finishTurn: async (turn) => {
        this.turns += 1
        this.inputTokens += turn.message.usage.input
        this.outputTokens += turn.message.usage.output
        this.totalTokens += turn.message.usage.totalTokens

        const text = extractTextContent(turn.message.content)
        if (text) this.lastText = text

        await this.emit({
          type: 'turn_end',
          turn: this.turns,
          usage: {
            input: turn.message.usage.input,
            output: turn.message.usage.output,
            total: turn.message.usage.totalTokens,
          },
        })

        if (this.budgetTokens > 0 && this.totalTokens >= this.budgetTokens) {
          this.stoppedReason = 'budget_exceeded'
          return { action: 'end' }
        }
        if (this.turns >= this.maxTurns && turn.toolResults.length > 0) {
          this.stoppedReason = 'max_turns'
          return { action: 'end' }
        }
        return undefined
      },
    })

    this.agent.subscribe(async (event: AgentEvent) => {
      if (event.type === 'turn_start') {
        await this.emit({ type: 'turn_start', turn: this.turns + 1 })
      } else if (event.type === 'message_update' && event.assistantMessageEvent.type === 'text_delta') {
        await this.emit({ type: 'text_delta', delta: event.assistantMessageEvent.delta })
      } else if (event.type === 'tool_execution_start') {
        await this.emit({
          type: 'tool_start',
          toolName: event.toolName,
          toolCallId: event.toolCallId,
          args: event.args,
        })
      } else if (event.type === 'tool_execution_end') {
        await this.emit({
          type: 'tool_end',
          toolName: event.toolName,
          toolCallId: event.toolCallId,
          result: event.result,
          isError: event.isError,
        })
      } else if (event.type === 'message_end' && event.message.role === 'assistant') {
        if (event.message.stopReason === 'aborted') {
          this.stoppedReason = 'aborted'
          this.errorMessage = event.message.errorMessage ?? 'Aborted'
        } else if (event.message.stopReason === 'error') {
          this.stoppedReason = 'error'
          this.errorMessage = event.message.errorMessage ?? 'Model error'
        }
      }
    })
  }

  private async emit(event: HarnessLoopEvent): Promise<void> {
    if (this.onEvent) {
      await this.onEvent(event)
    }
  }

  steer(message: string): void {
    this.agent.steer({
      role: 'user',
      content: message,
      timestamp: Date.now(),
    })
  }

  abort(): void {
    this.stoppedReason = 'aborted'
    this.agent.abort()
  }

  switchModel(modelId: string): void {
    this.agent.state.model = buildPiModel(modelId)
  }

  private readStoppedReason(): HarnessAgentLoopResult['stoppedReason'] {
    return this.stoppedReason
  }

  async run(prompt: string): Promise<HarnessAgentLoopResult> {
    this.turns = 0
    this.inputTokens = 0
    this.outputTokens = 0
    this.totalTokens = 0
    this.stoppedReason = 'completed'
    this.lastText = ''
    this.errorMessage = undefined

    await this.agent.prompt(prompt)
    await this.agent.waitForIdle()

    if (this.agent.state.errorMessage && this.stoppedReason === 'completed') {
      this.stoppedReason = 'error'
      this.errorMessage = this.agent.state.errorMessage
    }

    const finalReason = this.readStoppedReason()
    if (finalReason === 'aborted') {
      await this.emit({ type: 'aborted', reason: this.errorMessage ?? 'Aborted' })
    } else if (finalReason === 'error') {
      await this.emit({ type: 'error', message: this.errorMessage ?? 'Model error' })
    } else {
      await this.emit({
        type: 'completed',
        text: this.lastText,
        turns: this.turns,
        totalTokens: this.totalTokens,
      })
    }

    return {
      text: this.lastText,
      turns: this.turns,
      inputTokens: this.inputTokens,
      outputTokens: this.outputTokens,
      totalTokens: this.totalTokens,
      stoppedReason: finalReason,
      ...(this.errorMessage !== undefined ? { errorMessage: this.errorMessage } : {}),
    }
  }
}
