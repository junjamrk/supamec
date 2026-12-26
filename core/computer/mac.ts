import { spawn } from 'node:child_process'
import { isAbsolute } from 'node:path'
import { computerActionSchema, type ComputerAction, type ComputerProvider } from './provider.ts'
import { bundleId, computerState, decodeSnapshot, inputCommand, isTargetStable, type Command, type Snapshot } from './protocol.ts'

const maxResponseBytes = 4 * 1024 * 1024

function openSession(executable: string, appId: string) {
  const child = spawn(executable, [], {
    env: { MEC_COMPUTER_APP_ID: appId }, stdio: ['pipe', 'pipe', 'ignore'], shell: false,
  })
  let stopped = false
  let sequence = 0
  let pending: ((line?: Buffer) => void) | undefined
  let last: Snapshot | undefined
  let size = 0
  const chunks: Buffer[] = []
  const lifetime = setTimeout(stop, 120_000).unref()
  const idle = setTimeout(stop, 30_000).unref()
  const closed = new Promise<void>(resolve => child.once('close', () => {
    stop()
    resolve()
  }))

  function stop() {
    if (stopped) return
    stopped = true
    clearTimeout(idle)
    clearTimeout(lifetime)
    last = undefined
    chunks.length = 0
    const interrupt = !!pending
    pending?.()
    if (!child.pid || child.exitCode !== null || child.signalCode !== null) return
    if (interrupt) {
      child.kill('SIGKILL')
    } else {
      child.stdin.end()
      const force = setTimeout(() => child.kill('SIGKILL'), 500).unref()
      child.once('close', () => clearTimeout(force))
    }
  }

  child.on('error', stop)
  child.stdin.on('error', stop)
  child.stdout.on('error', stop)
  child.stdout.on('end', stop)
  child.stdout.on('data', (chunk: Buffer) => {
    size += chunk.length
    if (!pending || size > maxResponseBytes) return stop()
    const end = chunk.indexOf(10)
    chunks.push(chunk)
    if (end < 0) return
    if (end !== chunk.length - 1) return stop()
    const line = Buffer.concat(chunks, size)
    chunks.length = 0
    size = 0
    pending(line)
  })

  async function request(command: Command, signal: AbortSignal, target?: Snapshot): Promise<Snapshot> {
    signal.throwIfAborted()
    if (stopped || pending) throw new Error('Computer session unavailable.')
    const { method, ...args } = command
    const params = {
      app: appId, noScreenshot: true, windowId: target?.view.window.id, snapshotId: target?.snapshotId, ...args,
    }
    const id = ++sequence
    const line = JSON.stringify({ id, method, params })
    if (Buffer.byteLength(line) > 65_536) throw new Error('Computer request too large.')
    const bytes = await new Promise<Buffer>((resolve, reject) => {
      pending = data => {
        signal.removeEventListener('abort', stop)
        pending = undefined
        if (data) resolve(data)
        else reject(signal.reason ?? new Error('Computer session unavailable.'))
      }
      signal.addEventListener('abort', stop, { once: true })
      child.stdin.write(line + '\n')
    })
    return decodeSnapshot(bytes, id, appId, method)
  }

  return {
    appId,
    get available() { return !stopped },
    close() {
      stop()
      return closed
    },
    async run(action: ComputerAction, signal: AbortSignal) {
      if (action.kind === 'observe') {
        last = await request({ method: 'getAppState' }, signal)
      } else {
        if (!last) throw new Error('Observe the target window first.')
        const command = inputCommand(action, last)
        // An unpinned read detects a switch that explicitly selecting the old window would hide,
        // checking target element frame/role/identity stability instead of full-window deep equality.
        const current = await request({ method: 'getAppState' }, signal)
        if (!isTargetStable(action, last, current)) {
          throw new Error('Computer target changed.')
        }
        const after = await request(command, signal, current)
        if (after.snapshotId === current.snapshotId || after.view.app.pid !== current.view.app.pid ||
            after.view.window.id !== current.view.window.id) {
          throw new Error('Computer target changed.')
        }
        last = after
      }
      signal.throwIfAborted()
      if (stopped) throw new Error('Computer session unavailable.')
      idle.refresh()
      return computerState(last)
    },
  }
}

export function createMacProvider({ executable }: { executable: string }): ComputerProvider {
  if (!isAbsolute(executable) || executable.includes('\0')) throw new Error('Expected an absolute helper path.')
  let session: ReturnType<typeof openSession> | undefined
  let busy = false
  let closed = false
  return {
    async execute(appId, input, parent) {
      parent?.throwIfAborted()
      if (closed || busy) throw new Error('Computer provider unavailable.')
      const action = computerActionSchema.parse(input)
      if (!bundleId.safeParse(appId).success) throw new Error('Expected a bundle ID.')
      const timeout = AbortSignal.timeout(10_000)
      const signal = parent ? AbortSignal.any([parent, timeout]) : timeout
      busy = true
      try {
        if (!session?.available || session.appId !== appId) {
          if (action.kind !== 'observe') throw new Error('Observe the target application first.')
          await session?.close()
          signal.throwIfAborted()
          if (closed) throw new Error('Computer provider closed.')
          session = openSession(executable, appId)
        }
        return await session.run(action, signal)
      } catch (error) {
        await session?.close()
        throw error
      } finally { busy = false }
    },
    async close() {
      closed = true
      await session?.close()
    },
  }
}
