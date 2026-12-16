import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { mkdirSync, readFileSync, existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { StringDecoder } from 'node:string_decoder';
import type {
  CodexExecOptions,
  CodexExecResult,
  CodexResumeOptions,
  CodexRunnerPort,
  CommandResult,
  CommandRunner,
} from '../types.js';
import type { CodexLaunchPlan } from '../providers/types.js';

const DEFAULT_STALL_TIMEOUT_MS = 300_000; // 5 minutes
const DEFAULT_SKILLS_DIR = '~/.gemini/config/plugins/mattpocock-skills/skills';
const FALLBACK_SKILLS_DIRS = [
  '~/.agents/skills',
  '~/.claude/skills',
  '~/.codex/skills',
];
const SKILL_NAME_ALIASES: Record<string, string[]> = {
  'grill-with-docs': ['grilling'],
};
const KILL_GRACE_MS = 5_000;

function isProcessGroupAlive(pid: number | undefined): boolean {
  if (typeof pid !== 'number' || pid <= 0 || process.platform === 'win32') {
    return false;
  }
  try {
    process.kill(-pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === 'EPERM';
  }
}

export function expandHomePath(p: string): string {
  if (p === '~') return homedir();
  if (p.startsWith('~/')) return join(homedir(), p.slice(2));
  return p;
}

/**
 * Walks upward from `dir` looking for a `.git` entry (directory or worktree file).
 * Returns false for non-Git directories such as `~/.supamec/ctx` or `os.tmpdir()`.
 */
export function isInsideGitRepo(dir: string): boolean {
  let current = resolve(dir);
  for (;;) {
    if (existsSync(join(current, '.git'))) {
      return true;
    }
    const parent = dirname(current);
    if (parent === current) {
      return false;
    }
    current = parent;
  }
}

export function createDefaultCommandRunner(): CommandRunner {
  return {
    run(cmd, args, opts = {}): Promise<CommandResult> {
      return new Promise((resolvePromise) => {
        let spawnEnv: NodeJS.ProcessEnv = process.env;
        if (opts.env) {
          spawnEnv = { ...process.env };
          for (const [k, v] of Object.entries(opts.env)) {
            if (v === undefined) {
              delete spawnEnv[k];
            } else {
              spawnEnv[k] = v;
            }
          }
        }
        const useProcessGroup = process.platform !== 'win32';
        const child = spawn(cmd, args, {
          cwd: opts.cwd,
          env: spawnEnv,
          stdio: ['pipe', 'pipe', 'pipe'],
          detached: useProcessGroup,
        });

        const stdoutDecoder = new StringDecoder('utf8');
        const stderrDecoder = new StringDecoder('utf8');
        let stdout = '';
        let stderr = '';
        let timedOut = false;
        let settled = false;
        let timer: NodeJS.Timeout | undefined;
        let killTimer: NodeJS.Timeout | undefined;

        const killTree = (sig: NodeJS.Signals) => {
          if (useProcessGroup && typeof child.pid === 'number' && child.pid > 0) {
            try {
              process.kill(-child.pid, sig);
              return;
            } catch {
              // fall back to direct child signal
            }
          }
          try {
            child.kill(sig);
          } catch {
            // ignore
          }
        };

        const cleanup = (preserveGroupKillEscalation = false) => {
          if (timer) clearTimeout(timer);
          if (killTimer && !preserveGroupKillEscalation) {
            clearTimeout(killTimer);
          }
        };

        const finish = (code: number) => {
          if (settled) return;
          settled = true;
          // R27 P1-1: If timeout fired and the group leader exited while a TERM-ignoring child
          // with redirected stdio is STILL alive in `-child.pid`, keep `killTimer` armed so
          // `SIGKILL` escalates across the entire process group at `KILL_GRACE_MS`!
          const keepKillEscalation =
            timedOut && useProcessGroup && isProcessGroupAlive(child.pid);
          cleanup(keepKillEscalation);
          stdout += stdoutDecoder.end();
          stderr += stderrDecoder.end();
          resolvePromise({ code, stdout, stderr, timedOut });
        };

        if (opts.timeoutMs && opts.timeoutMs > 0) {
          timer = setTimeout(() => {
            timedOut = true;
            killTree('SIGTERM');
            killTimer = setTimeout(() => {
              killTree('SIGKILL');
            }, KILL_GRACE_MS);
            killTimer.unref?.();
          }, opts.timeoutMs);
          timer.unref?.();
        }

        child.stdout?.on('data', (chunk: Buffer | string) => {
          stdout += typeof chunk === 'string' ? chunk : stdoutDecoder.write(chunk);
        });

        child.stderr?.on('data', (chunk: Buffer | string) => {
          stderr += typeof chunk === 'string' ? chunk : stderrDecoder.write(chunk);
        });

        child.on('error', (err) => {
          stderr += (stderr ? '\n' : '') + err.message;
          finish(127);
        });

        child.on('close', (code) => {
          finish(code ?? (timedOut ? 124 : 1));
        });

        child.stdin?.on('error', () => {
          // R28 P1-2: Ignore EPIPE / ERR_STREAM_DESTROYED when child closes stdin early
        });
        if (opts.input !== undefined) {
          child.stdin?.write(opts.input);
        }
        child.stdin?.end();
      });
    },
  };
}

export function parseCodexJsonlLine(line: string): Record<string, unknown> | null {
  const trimmed = line.trim();
  if (!trimmed || !trimmed.startsWith('{')) return null;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // ignore non-JSON log lines
  }
  return null;
}

export function extractThreadId(ev: Record<string, unknown>): string | null {
  const candidates: unknown[] = [
    ev.thread_id,
    ev.session_id,
    (ev.thread as Record<string, unknown> | undefined)?.id,
    (ev.session as Record<string, unknown> | undefined)?.id,
    (ev.data as Record<string, unknown> | undefined)?.thread_id,
    (ev.data as Record<string, unknown> | undefined)?.session_id,
    (ev.payload as Record<string, unknown> | undefined)?.thread_id,
  ];
  for (const c of candidates) {
    if (typeof c === 'string' && c.trim().length > 0) {
      return c.trim();
    }
  }
  return null;
}

export function extractAgentText(ev: Record<string, unknown>): { text: string; isDelta: boolean } | null {
  const type = typeof ev.type === 'string' ? ev.type : '';

  // Delta shapes
  if (
    type === 'response.output_text.delta' ||
    type === 'item.agentMessage.delta' ||
    type === 'agent_message.delta' ||
    type === 'text.delta'
  ) {
    const delta = ev.delta ?? ev.text;
    if (typeof delta === 'string' && delta.length > 0) {
      return { text: delta, isDelta: true };
    }
  }

  // Completed item shapes (codex exec --json)
  const item = ev.item as Record<string, unknown> | undefined;
  if (item && typeof item === 'object') {
    const itemType = typeof item.type === 'string' ? item.type : '';
    if (
      itemType === 'agent_message' ||
      itemType === 'assistant_message' ||
      itemType === 'message' ||
      type === 'item.completed'
    ) {
      if (typeof item.text === 'string' && item.text.length > 0) {
        return { text: item.text, isDelta: false };
      }
      if (Array.isArray(item.content)) {
        const joined = item.content
          .map((part) => {
            if (typeof part === 'string') return part;
            if (part && typeof part === 'object' && typeof (part as Record<string, unknown>).text === 'string') {
              return (part as Record<string, unknown>).text as string;
            }
            return '';
          })
          .filter(Boolean)
          .join('\n');
        if (joined) return { text: joined, isDelta: false };
      }
    }
  }

  // Message / turn completed shapes
  const msg = ev.message as Record<string, unknown> | undefined;
  if (msg && typeof msg === 'object' && typeof msg.content === 'string' && msg.content.length > 0) {
    return { text: msg.content, isDelta: false };
  }

  if (type === 'agent_message' || type === 'message.completed' || type === 'final') {
    const txt = ev.text ?? ev.content ?? ev.output_text;
    if (typeof txt === 'string' && txt.length > 0) {
      return { text: txt, isDelta: false };
    }
  }

  return null;
}

export function tryParseStructuredJson<T>(raw: string): T | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;

  try {
    return JSON.parse(trimmed) as T;
  } catch {
    const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
    if (fenced && fenced[1]) {
      try {
        return JSON.parse(fenced[1].trim()) as T;
      } catch {
        // continue
      }
    }
    const firstBrace = trimmed.indexOf('{');
    const lastBrace = trimmed.lastIndexOf('}');
    if (firstBrace >= 0 && lastBrace > firstBrace) {
      try {
        return JSON.parse(trimmed.slice(firstBrace, lastBrace + 1)) as T;
      } catch {
        return null;
      }
    }
    return null;
  }
}

export type SpawnFn = (command: string, args: readonly string[], options: SpawnOptions) => ChildProcess;

export interface CodexRunnerOptions {
  codexBin?: string;
  skillsDir?: string;
  defaultModel?: string;
  defaultStallTimeoutMs?: number;
  /** Isolated CODEX_HOME directory (e.g. `~/.supamec/codex-home`) so internal runs never pollute `~/.codex/sessions/`. */
  codexHomeDir?: string;
  /** When true, `exec()` defaults to `--ephemeral` unless explicitly overridden with `ephemeral: false`. */
  defaultEphemeral?: boolean;
  spawnFn?: SpawnFn;
  /** R42 P1-04: Optional budget gate consulted before any automatic timeout retry (`attempt > 0`). */
  beforeRetryAttempt?: (info: { cwd: string }) => { allowed: boolean; error?: string };
}

export class CodexRunner implements CodexRunnerPort {
  private readonly codexBin: string;
  private readonly skillsDir: string;
  private defaultModel?: string;
  private defaultModelProvider?: string;
  private providerEnv?: Record<string, string | undefined>;
  private readonly defaultStallTimeoutMs: number;
  private codexHomeDir?: string;
  private readonly defaultEphemeral: boolean;
  private readonly spawnFn: SpawnFn;
  private readonly beforeRetryAttempt?: (info: { cwd: string }) => { allowed: boolean; error?: string };

  constructor(opts: CodexRunnerOptions = {}) {
    this.codexBin = opts.codexBin ?? process.env.CODEX_BIN ?? 'codex';
    this.skillsDir = expandHomePath(opts.skillsDir ?? DEFAULT_SKILLS_DIR);
    this.defaultModel = opts.defaultModel;
    this.defaultStallTimeoutMs = opts.defaultStallTimeoutMs ?? DEFAULT_STALL_TIMEOUT_MS;
    this.codexHomeDir = opts.codexHomeDir ? expandHomePath(opts.codexHomeDir) : undefined;
    this.defaultEphemeral = opts.defaultEphemeral ?? false;
    this.spawnFn = opts.spawnFn ?? ((cmd, args, options) => spawn(cmd, args, options));
    this.beforeRetryAttempt = opts.beforeRetryAttempt;
  }

  applyProviderLaunchPlan(plan: CodexLaunchPlan): void {
    this.defaultModel = plan.model || undefined;
    this.defaultModelProvider = plan.codexModelProvider || undefined;
    this.codexHomeDir = plan.codexHomeDir;
    this.providerEnv = plan.extraEnv;
  }

  /**
   * Reads each `<skills_dir>/<skill>/SKILL.md` verbatim and wraps it in the prompt
   * so skills with `disable-model-invocation: true` execute deterministically headless.
   */
  inlineSkills(prompt: string, skills?: string[]): string {
    if (!skills || skills.length === 0) return prompt;

    const searchDirs = [
      this.skillsDir,
      ...FALLBACK_SKILLS_DIRS.map((d) => expandHomePath(d)),
    ];
    const blocks: string[] = [];
    for (const rawName of skills) {
      const skill = rawName.trim();
      if (!skill) continue;
      const candidateNames = [skill, ...(SKILL_NAME_ALIASES[skill] ?? [])];
      let resolvedSkillPath: string | null = null;
      for (const dir of searchDirs) {
        for (const cand of candidateNames) {
          const p = join(dir, cand, 'SKILL.md');
          if (existsSync(p)) {
            resolvedSkillPath = p;
            break;
          }
        }
        if (resolvedSkillPath) break;
      }
      if (!resolvedSkillPath) continue;
      try {
        const content = readFileSync(resolvedSkillPath, 'utf8');
        blocks.push(`<inlined_skill name="${skill}">\n${content.trim()}\n</inlined_skill>`);
      } catch {
        // skip unreadable skill file
      }
    }

    if (blocks.length === 0) return prompt;
    return [
      'Follow the inlined skill instructions below verbatim for this headless run.',
      '',
      ...blocks,
      '',
      '---',
      '',
      prompt,
    ].join('\n');
  }

  async exec<T = unknown>(opts: CodexExecOptions): Promise<CodexExecResult<T>> {
    const args: string[] = ['exec', '--json', '-C', opts.cwd, '-s', opts.sandbox];
    if (opts.sandbox === 'workspace-write' && opts.networkAccess) {
      args.push('-c', 'sandbox_workspace_write.network_access=true');
    }
    if (opts.configOverrides) {
      for (const ov of opts.configOverrides) {
        if (ov && ov.trim()) {
          args.push('-c', ov.trim());
        }
      }
    }
    if (opts.skipGitRepoCheck || !isInsideGitRepo(opts.cwd)) {
      args.push('--skip-git-repo-check');
    }
    if (opts.outputSchemaPath) {
      args.push('--output-schema', opts.outputSchemaPath);
    }
    if (opts.outputFilePath) {
      mkdirSync(dirname(opts.outputFilePath), { recursive: true });
      args.push('-o', opts.outputFilePath);
    }
    if (this.defaultModelProvider) {
      args.push('-c', `model_provider=${JSON.stringify(this.defaultModelProvider)}`);
    }
    const model = opts.model ?? this.defaultModel;
    if (model) {
      args.push('-m', model);
    }
    if (opts.ephemeral ?? this.defaultEphemeral) {
      args.push('--ephemeral');
    }
    if (Array.isArray(opts.imagePaths)) {
      for (const imgPath of opts.imagePaths.slice(0, 4)) {
        if (imgPath && existsSync(imgPath)) {
          args.push('-i', imgPath);
        }
      }
    }
    args.push('-');

    const fullPrompt = this.inlineSkills(opts.prompt, opts.skills);
    // P0-05: disableRetry MUST prevent silent uncounted retries on workspace-write mutations
    const maxRetries = opts.disableRetry ? 0 : (opts.maxRetries ?? 1);
    const stallTimeoutMs = opts.stallTimeoutMs ?? this.defaultStallTimeoutMs;

    let lastResult: CodexExecResult<T> | null = null;
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      if (attempt > 0 && this.beforeRetryAttempt) {
        const retryGate = this.beforeRetryAttempt({ cwd: opts.cwd });
        if (!retryGate.allowed) {
          return {
            ok: false,
            threadId: lastResult?.threadId ?? null,
            output: null,
            rawText: lastResult?.rawText ?? '',
            timedOut: true,
            error: retryGate.error ?? lastResult?.error ?? 'daily_codex_cap_reached_on_retry',
          };
        }
      }
      const result = await this.runOnce<T>({
        args,
        cwd: opts.cwd,
        prompt: fullPrompt,
        outputFilePath: opts.outputFilePath,
        stallTimeoutMs,
        env: opts.env,
        signal: opts.signal,
        onEvent: opts.onEvent,
      });
      lastResult = result;
      if (result.ok || !result.timedOut || opts.signal?.aborted) {
        return result;
      }
    }

    return (
      lastResult ?? {
        ok: false,
        threadId: null,
        output: null,
        rawText: '',
        timedOut: true,
        error: 'codex exec stalled after retry',
      }
    );
  }

  async resume<T = unknown>(opts: CodexResumeOptions): Promise<CodexExecResult<T>> {
    const args: string[] = ['exec', 'resume', opts.threadId, '--json'];
    if (opts.sandbox) {
      args.push('-c', `sandbox_mode="${opts.sandbox}"`);
    }
    if (opts.sandbox === 'workspace-write' && opts.networkAccess) {
      args.push('-c', 'sandbox_workspace_write.network_access=true');
    }
    if (opts.configOverrides) {
      for (const ov of opts.configOverrides) {
        if (ov && ov.trim()) {
          args.push('-c', ov.trim());
        }
      }
    }
    if (opts.skipGitRepoCheck || !isInsideGitRepo(opts.cwd)) {
      args.push('--skip-git-repo-check');
    }
    if (opts.outputSchemaPath) {
      args.push('--output-schema', opts.outputSchemaPath);
    }
    if (opts.outputFilePath) {
      mkdirSync(dirname(opts.outputFilePath), { recursive: true });
      args.push('-o', opts.outputFilePath);
    }
    if (this.defaultModelProvider) {
      args.push('-c', `model_provider=${JSON.stringify(this.defaultModelProvider)}`);
    }
    const model = opts.model ?? this.defaultModel;
    if (model) {
      args.push('-m', model);
    }
    if (Array.isArray(opts.imagePaths)) {
      for (const imgPath of opts.imagePaths.slice(0, 4)) {
        if (imgPath && existsSync(imgPath)) {
          args.push('-i', imgPath);
        }
      }
    }
    args.push('-');

    const fullPrompt = this.inlineSkills(opts.prompt, opts.skills);
    const stallTimeoutMs = opts.stallTimeoutMs ?? this.defaultStallTimeoutMs;

    let result = await this.runOnce<T>({
      args,
      cwd: opts.cwd,
      prompt: fullPrompt,
      outputFilePath: opts.outputFilePath,
      stallTimeoutMs,
      initialThreadId: opts.threadId,
      env: opts.env,
      signal: opts.signal,
      onEvent: opts.onEvent,
    });

    // P0-05 & R42 P1-04: honor disableRetry AND consult beforeRetryAttempt before any timeout retry
    if (!result.ok && result.timedOut && !opts.disableRetry && !opts.signal?.aborted) {
      if (this.beforeRetryAttempt) {
        const retryGate = this.beforeRetryAttempt({ cwd: opts.cwd });
        if (!retryGate.allowed) {
          return {
            ...result,
            error: retryGate.error ?? result.error ?? 'daily_codex_cap_reached_on_retry',
          };
        }
      }
      result = await this.runOnce<T>({
        args,
        cwd: opts.cwd,
        prompt: fullPrompt,
        outputFilePath: opts.outputFilePath,
        stallTimeoutMs,
        initialThreadId: opts.threadId,
        env: opts.env,
        signal: opts.signal,
        onEvent: opts.onEvent,
      });
    }

    return result;
  }

  private runOnce<T>(params: {
    args: string[];
    cwd: string;
    prompt: string;
    outputFilePath?: string;
    stallTimeoutMs: number;
    initialThreadId?: string;
    env?: Record<string, string | undefined>;
    signal?: AbortSignal;
    onEvent?: (ev: Record<string, unknown>) => void;
  }): Promise<CodexExecResult<T>> {
    return new Promise((resolvePromise) => {
      if (params.signal?.aborted) {
        resolvePromise({
          ok: false,
          threadId: params.initialThreadId ?? null,
          output: null,
          rawText: '',
          error: 'interrupted',
        });
        return;
      }
      const useProcessGroup = process.platform !== 'win32';
      let spawnEnv: NodeJS.ProcessEnv | undefined;
      if (params.env || this.codexHomeDir || this.providerEnv) {
        spawnEnv = { ...process.env };
        if (this.codexHomeDir) {
          spawnEnv.CODEX_HOME = this.codexHomeDir;
        }
        for (const src of [this.providerEnv, params.env]) {
          if (!src) continue;
          for (const [k, v] of Object.entries(src)) {
            if (v === undefined) delete spawnEnv[k];
            else spawnEnv[k] = v;
          }
        }
      }
      let child: ChildProcess;
      try {
        child = this.spawnFn(this.codexBin, params.args, {
          cwd: params.cwd,
          ...(spawnEnv ? { env: spawnEnv } : {}),
          stdio: ['pipe', 'pipe', 'pipe'],
          detached: useProcessGroup,
        });
      } catch (err) {
        resolvePromise({
          ok: false,
          threadId: params.initialThreadId ?? null,
          output: null,
          rawText: '',
          error: err instanceof Error ? err.message : String(err),
        });
        return;
      }

      const stdoutDecoder = new StringDecoder('utf8');
      const stderrDecoder = new StringDecoder('utf8');
      let threadId: string | null = params.initialThreadId ?? null;
      let stdoutBuf = '';
      let stderrText = '';
      let deltaAccum = '';
      let lastCompletedMessage = '';
      let stalled = false;
      let aborted = false;
      let settled = false;
      let stallTimer: NodeJS.Timeout | undefined;
      let killTimer: NodeJS.Timeout | undefined;

      const killCodexTree = (sig: NodeJS.Signals) => {
        if (useProcessGroup && typeof child.pid === 'number' && child.pid > 0) {
          try {
            process.kill(-child.pid, sig);
            return;
          } catch {
            // fall back to direct child signal
          }
        }
        try {
          child.kill(sig);
        } catch {
          // ignore
        }
      };

      const onAbort = () => {
        if (settled || aborted) return;
        aborted = true;
        killCodexTree('SIGTERM');
        killTimer = setTimeout(() => {
          killCodexTree('SIGKILL');
        }, 1500);
        killTimer.unref?.();
      };
      params.signal?.addEventListener('abort', onAbort, { once: true });

      const clearTimers = (preserveGroupKillEscalation = false) => {
        params.signal?.removeEventListener('abort', onAbort);
        if (stallTimer) clearTimeout(stallTimer);
        if (killTimer && !preserveGroupKillEscalation) {
          clearTimeout(killTimer);
        }
      };

      const resetStallTimer = () => {
        if (stallTimer) clearTimeout(stallTimer);
        if (params.stallTimeoutMs <= 0) return;
        stallTimer = setTimeout(() => {
          stalled = true;
          killCodexTree('SIGTERM');
          killTimer = setTimeout(() => {
            killCodexTree('SIGKILL');
          }, KILL_GRACE_MS);
          killTimer.unref?.();
        }, params.stallTimeoutMs);
        stallTimer.unref?.();
      };

      const processLine = (line: string) => {
        const ev = parseCodexJsonlLine(line);
        if (!ev) return;

        const tid = extractThreadId(ev);
        if (tid) threadId = tid;

        const extracted = extractAgentText(ev);
        if (extracted) {
          if (extracted.isDelta) {
            deltaAccum += extracted.text;
          } else {
            lastCompletedMessage = extracted.text;
          }
        }

        params.onEvent?.(ev);
      };

      resetStallTimer();

      child.stdout?.on('data', (chunk: Buffer | string) => {
        resetStallTimer();
        stdoutBuf += typeof chunk === 'string' ? chunk : stdoutDecoder.write(chunk);
        let idx: number;
        while ((idx = stdoutBuf.indexOf('\n')) !== -1) {
          const line = stdoutBuf.slice(0, idx);
          stdoutBuf = stdoutBuf.slice(idx + 1);
          processLine(line);
        }
      });

      child.stderr?.on('data', (chunk: Buffer | string) => {
        resetStallTimer();
        stderrText += typeof chunk === 'string' ? chunk : stderrDecoder.write(chunk);
      });

      child.on('error', (err) => {
        if (settled) return;
        settled = true;
        clearTimers();
        stdoutBuf += stdoutDecoder.end();
        stderrText += stderrDecoder.end();
        resolvePromise({
          ok: false,
          threadId,
          output: null,
          rawText: lastCompletedMessage || deltaAccum,
          timedOut: stalled,
          error: err.message,
        });
      });

      child.on('close', (code) => {
        if (settled) return;
        settled = true;
        const keepKillEscalation = (stalled || aborted) && useProcessGroup && isProcessGroupAlive(child.pid);
        clearTimers(keepKillEscalation);

        stdoutBuf += stdoutDecoder.end();
        stderrText += stderrDecoder.end();
        if (stdoutBuf.trim()) {
          processLine(stdoutBuf);
        }

        const rawText = lastCompletedMessage || deltaAccum;

        if (aborted) {
          resolvePromise({
            ok: false,
            threadId,
            output: null,
            rawText,
            timedOut: false,
            error: 'interrupted',
          });
          return;
        }

        if (stalled) {
          resolvePromise({
            ok: false,
            threadId,
            output: null,
            rawText,
            timedOut: true,
            error: `codex stalled without output for ${params.stallTimeoutMs}ms`,
          });
          return;
        }

        let output: T | null = null;
        if (params.outputFilePath && existsSync(params.outputFilePath)) {
          try {
            const fileRaw = readFileSync(params.outputFilePath, 'utf8');
            output = tryParseStructuredJson<T>(fileRaw);
          } catch {
            // fallback to stdout rawText
          }
        }
        if (output === null && rawText) {
          output = tryParseStructuredJson<T>(rawText);
        }

        const ok = code === 0;
        resolvePromise({
          ok,
          threadId,
          output,
          rawText,
          timedOut: false,
          error: ok ? undefined : stderrText.trim() || `codex exited with code ${code ?? 'null'}`,
        });
      });

      child.stdin?.on('error', () => {
        // R28 P1-2: Ignore EPIPE / ERR_STREAM_DESTROYED when child exits before consuming prompt
      });
      child.stdin?.write(params.prompt);
      child.stdin?.end();
    });
  }
}

export async function streamCodexResume(
  threadId: string,
  text: string,
  cwd: string,
  onChunk: (chunk: string) => void,
  opts: {
    codexBin?: string;
    model?: string;
    stallTimeoutMs?: number;
    skipGitRepoCheck?: boolean;
    runner?: CodexRunnerPort;
  } = {},
): Promise<CodexExecResult<unknown>> {
  const runner =
    opts.runner ??
    new CodexRunner({
      codexBin: opts.codexBin,
      defaultModel: opts.model,
      defaultStallTimeoutMs: opts.stallTimeoutMs,
    });

  let emittedAnyDelta = false;
  let emittedAnyText = false;
  const result = await runner.resume({
    threadId,
    cwd,
    prompt: text,
    model: opts.model,
    skipGitRepoCheck: opts.skipGitRepoCheck ?? !isInsideGitRepo(cwd),
    stallTimeoutMs: opts.stallTimeoutMs,
    onEvent: (ev) => {
      const extracted = extractAgentText(ev);
      if (!extracted) return;
      if (extracted.isDelta) {
        emittedAnyDelta = true;
        emittedAnyText = true;
        onChunk(extracted.text);
      } else if (!emittedAnyDelta) {
        emittedAnyText = true;
        onChunk(extracted.text);
      }
    },
  });

  // P2-02: Never emit rawText a second time if any assistant text (delta OR completed item) was already streamed!
  if (!emittedAnyText && result.rawText) {
    onChunk(result.rawText);
  }
  return result;
}
