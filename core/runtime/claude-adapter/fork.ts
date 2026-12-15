import { readMecEnv } from '../../bootstrap/legacy-compat.ts'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import {
  normalizeWorkspacePermission,
  terminateProcessGroup,
  type RuntimeForkResult,
  type RuntimeSessionHandle,
  type RuntimeStartInput,
} from '../adapter.ts'
import {
  buildClaudeSandboxSpec,
  buildLinuxBwrapSandboxSpec,
  type SandboxBinaryResolver,
} from '../sandbox.ts'
import { RuntimeSandboxError } from '../sandbox-error.ts'
import type { ClaudeSpawnFn } from './types.ts'

export async function forkClaudeSession(opts: {
  runtimeId: string
  defaultCommand: string
  wrapWithSeatbelt: boolean
  platformOverride?: NodeJS.Platform
  binaryResolver: SandboxBinaryResolver
  spawnFn: ClaudeSpawnFn
  handle: RuntimeSessionHandle
  baseInput?: RuntimeStartInput
  prompt?: string
}): Promise<RuntimeForkResult> {
  const { handle, baseInput } = opts
  const parentNativeId = handle.nativeSessionId?.trim()
  if (!parentNativeId) {
    return {
      nativeSessionId: `claude_snap_${randomUUID()}`,
      forkMode: 'summary_snapshot',
    }
  }

  const cwd = resolve(baseInput?.worktreePath ?? baseInput?.cwd ?? process.cwd())
  const tempDir = mkdtempSync(join(tmpdir(), 'aiu-claude-fork-'))
  const sessionHomeDir = join(tempDir, 'home')
  const sessionTmpDir = join(tempDir, 'tmp')
  mkdirSync(sessionHomeDir, { recursive: true, mode: 0o700 })
  mkdirSync(sessionTmpDir, { recursive: true, mode: 0o700 })

  try {
    const wrapWithSeatbelt = baseInput?.wrapWithSeatbelt ?? opts.wrapWithSeatbelt
    const platform = opts.platformOverride ?? process.platform
    const outerKernelSandbox = (platform === 'darwin' && wrapWithSeatbelt) || platform === 'linux'
    const egressSessionToken =
      baseInput?.egressSessionToken ??
      readMecEnv(baseInput?.envAllowlist, 'MEC_SESSION_TOKEN') ??
      readMecEnv(baseInput?.envAllowlist, 'MEC_MCP_SESSION_TOKEN')

    const spec = buildClaudeSandboxSpec({
      command: baseInput?.command ?? opts.defaultCommand,
      cwd,
      sandboxTier: handle.sandboxTier,
      workBrainDir: baseInput?.workBrainDir,
      homeDir: baseInput?.homeDir,
      isolatedHomeDir: sessionHomeDir,
      sessionTmpDir,
      udsProxySocketPath: baseInput?.udsProxySocketPath,
      loopbackProxyPort: baseInput?.loopbackProxyPort,
      caCertPath: baseInput?.caCertPath,
      egressSessionToken,
      outerKernelSandbox,
      workspacePermission: normalizeWorkspacePermission(baseInput?.workspacePermission),
      model: baseInput?.model,
      forkSessionId: parentNativeId,
      maxSensitivity: baseInput?.maxSensitivity,
      extraReadAllowlist: baseInput?.extraReadAllowlist,
      baseEnv: baseInput?.baseEnv,
    })

    let forkCmd = spec.command
    let forkArgs = spec.args
    let forkEnv = spec.env
    if (platform === 'linux') {
      const bwrapSpec = buildLinuxBwrapSandboxSpec({
        cwd,
        command: spec.command,
        args: spec.args,
        homeDir: baseInput?.homeDir,
        workBrainDir: baseInput?.workBrainDir,
        isolatedHomeDir: sessionHomeDir,
        sessionTmpDir,
        udsProxySocketPath: baseInput?.udsProxySocketPath,
        loopbackProxyPort: baseInput?.loopbackProxyPort,
        caCertPath: baseInput?.caCertPath,
        egressSessionToken,
        extraReadAllowlist: baseInput?.extraReadAllowlist,
        readOnly: handle.sandboxTier === 'seatbelt_ro' || baseInput?.workspacePermission === 'read_only',
        maxSensitivity: baseInput?.maxSensitivity,
        runtimeId: opts.runtimeId,
        envAllowlist: baseInput?.envAllowlist,
        baseEnv: baseInput?.baseEnv,
        binaryResolver: opts.binaryResolver,
      })
      forkCmd = bwrapSpec.bwrapBinary
      forkArgs = bwrapSpec.args
      forkEnv = { ...spec.env, ...bwrapSpec.env }
    } else if (platform === 'darwin' && wrapWithSeatbelt) {
      const seatbeltPath =
        opts.binaryResolver('/usr/bin/sandbox-exec', baseInput?.baseEnv) ??
        opts.binaryResolver('sandbox-exec', baseInput?.baseEnv)
      if (!seatbeltPath) {
        throw new RuntimeSandboxError('sandbox_unavailable', {
          runtimeId: opts.runtimeId,
          tier: handle.sandboxTier,
          detail: 'macOS sandbox-exec binary is unavailable for Claude fork',
        })
      }
      forkCmd = seatbeltPath
      forkArgs = ['-p', spec.seatbeltProfile, spec.command, ...spec.args]
    }

    // Never use `--resume` for fork; strictly verify `--fork-session` is passed.
    const child = opts.spawnFn(forkCmd, forkArgs, {
      cwd,
      env: forkEnv,
      detached: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    })

    const forkedId = await new Promise<string | null>((resolveFork) => {
      let settled = false
      let buf = ''
      const decoder = new StringDecoder('utf8')
      const finish = (id: string | null) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolveFork(id)
      }
      const timer = setTimeout(() => finish(null), 2_000)
      timer.unref?.()

      child.stdout?.on('data', (chunk: Buffer | string) => {
        buf += typeof chunk === 'string' ? chunk : decoder.write(chunk)
        let nl: number
        while ((nl = buf.indexOf('\n')) !== -1) {
          const line = buf.slice(0, nl).trim()
          buf = buf.slice(nl + 1)
          if (!line) continue
          try {
            const parsed = JSON.parse(line) as Record<string, unknown>
            if (typeof parsed.session_id === 'string' && parsed.session_id) {
              finish(parsed.session_id)
              return
            }
          } catch {
            // ignore non-JSON
          }
        }
      })
      child.on('error', () => finish(null))
      child.on('close', () => finish(null))

      if (child.stdin && !child.stdin.destroyed && child.stdin.writable) {
        child.stdin.write(`${JSON.stringify({
          type: 'user',
          message: { role: 'user', content: opts.prompt ?? 'Fork session checkpoint.' },
        })}\n`)
        child.stdin.end()
      }
    })

    await terminateProcessGroup(child.pid, child.pid, { graceMs: 100 })
    if (forkedId && forkedId !== parentNativeId) {
      return { nativeSessionId: forkedId, forkMode: 'native' }
    }
    return {
      nativeSessionId: `claude_snap_${randomUUID()}`,
      forkMode: 'summary_snapshot',
    }
  } catch {
    return {
      nativeSessionId: `claude_snap_${randomUUID()}`,
      forkMode: 'summary_snapshot',
    }
  } finally {
    rmSync(tempDir, { recursive: true, force: true })
  }
}
