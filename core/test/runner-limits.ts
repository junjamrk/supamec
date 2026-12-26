import { spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { connect, createServer, type AddressInfo } from 'node:net'
import type { TestContext } from 'node:test'

// A coding agent may run this suite inside a sandbox of its own. A check that cannot run there is reported as skipped.

/** Seatbelt cannot be applied inside another Seatbelt. A profile that allows everything is let through, so this one denies something. */
export const noSandbox = spawnSync('/usr/bin/sandbox-exec',
  ['-p', '(version 1)(allow default)(deny file-write* (literal "/nowhere"))', '/usr/bin/true']).status !== 0
  && 'no sandbox can be started here, so nothing would be checked'

export async function noLoopback(t: TestContext): Promise<boolean> {
  const server = createServer(socket => socket.destroy())
  try {
    await once(server.listen(0, '127.0.0.1'), 'listening')
    const socket = connect((server.address() as AddressInfo).port, '127.0.0.1')
    await once(socket, 'connect')
    socket.destroy()
    return false
  } catch (error) {
    if (!['EPERM', 'EACCES'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error
    t.skip('local connections are not allowed here, so nothing would be checked')
    return true
  } finally { server.close() }
}
