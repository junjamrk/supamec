import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import net from 'node:net'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

/**
 * Real RFC 5321 TCP SMTP server bound to 127.0.0.1 writing accepted messages into
 * `<maildir>/new/<timestamp>-<seq>.eml` (via atomic `tmp -> new` rename) and `<maildir>/cur/`.
 *
 * Supports chaos injection (`simulateCrashDropAfterAcceptOnce`):
 * writes the accepted `.eml` file into `<maildir>/new/` on the server side,
 * then immediately destroys the TCP socket BEFORE transmitting `250 OK` to the client!
 */
export function createLiveSmtpMaildirServer(options = {}) {
  const host = options.host ?? '127.0.0.1'
  const requestedPort = options.port ?? 0
  const maildirPath = resolve(options.maildirPath)
  mkdirSync(join(maildirPath, 'tmp'), { recursive: true })
  mkdirSync(join(maildirPath, 'new'), { recursive: true })
  mkdirSync(join(maildirPath, 'cur'), { recursive: true })

  const state = {
    seq: 0,
    acceptedCount: 0,
    crashDropsTriggered: 0,
    preData550Triggered: 0,
    simulateCrashDropAfterAcceptOnce: Boolean(options.simulateCrashDropAfterAcceptOnce),
    simulatePreData550Once: Boolean(options.simulatePreData550Once),
    onCrashDropAfterAccept: typeof options.onCrashDropAfterAccept === 'function' ? options.onCrashDropAfterAccept : null,
    openSockets: new Set(),
    boundPort: 0,
  }

  function unDotStuff(rawData) {
    return rawData
      .split('\r\n')
      .map((line) => (line.startsWith('..') ? line.slice(1) : line))
      .join('\r\n')
  }

  function commitToMaildir(envelope, rawMessage) {
    state.seq += 1
    const ts = Date.now()
    const baseName = `${ts}-${process.pid}-${state.seq}.eml`
    const tmpFile = join(maildirPath, 'tmp', baseName)
    const newFile = join(maildirPath, 'new', baseName)
    const receivedHeader = [
      `Return-Path: <${envelope.mailFrom}>`,
      `Delivered-To: ${envelope.rcptTo.join(', ')}`,
      `Received: from ${envelope.helo || 'localhost'} (127.0.0.1) by supamec-live-maildir with ESMTP id q${ts}${state.seq}; ${new Date(ts).toUTCString()}`,
    ].join('\r\n')
    const fullEml = `${receivedHeader}\r\n${rawMessage}`
    writeFileSync(tmpFile, fullEml, 'utf8')
    renameSync(tmpFile, newFile)
    if (options.mirrorToCur) {
      copyFileSync(newFile, join(maildirPath, 'cur', `${baseName}:2,`))
    }
    state.acceptedCount += 1
    const sha256 = createHash('sha256').update(fullEml, 'utf8').digest('hex')
    return { queueId: `q${ts}${state.seq}`, fileName: baseName, filePath: newFile, sha256 }
  }

  const server = net.createServer((socket) => {
    state.openSockets.add(socket)
    socket.on('close', () => state.openSockets.delete(socket))
    socket.on('error', () => state.openSockets.delete(socket))

    const session = {
      helo: '',
      authenticated: false,
      inAuthPlainWait: false,
      inData: false,
      mailFrom: '',
      rcptTo: [],
      buffer: '',
    }

    const sendLine = (line) => {
      if (!socket.destroyed && socket.writable) {
        socket.write(`${line}\r\n`, 'utf8')
      }
    }

    sendLine('220 127.0.0.1 ESMTP SupaMecLiveMaildir Ready')

    socket.on('data', (chunk) => {
      session.buffer += typeof chunk === 'string' ? chunk : chunk.toString('utf8')

      for (;;) {
        if (session.inData) {
          let termIdx = -1
          let termLen = 5
          if (session.buffer.startsWith('.\r\n')) {
            termIdx = 0
            termLen = 3
          } else {
            const idx = session.buffer.indexOf('\r\n.\r\n')
            if (idx !== -1) {
              termIdx = idx
              termLen = 5
            }
          }
          if (termIdx === -1) break

          const rawBodyBlock = termIdx === 0 ? '' : session.buffer.slice(0, termIdx)
          session.buffer = session.buffer.slice(termIdx + termLen)
          session.inData = false

          const cleanMessage = unDotStuff(rawBodyBlock)
          const committed = commitToMaildir(
            { helo: session.helo, mailFrom: session.mailFrom, rcptTo: [...session.rcptTo] },
            cleanMessage,
          )
          session.mailFrom = ''
          session.rcptTo = []

          if (state.simulateCrashDropAfterAcceptOnce) {
            state.simulateCrashDropAfterAcceptOnce = false
            state.crashDropsTriggered += 1
            if (state.onCrashDropAfterAccept) {
              try {
                state.onCrashDropAfterAccept(committed)
              } catch {
                // Keep chaos hook non-fatal
              }
            }
            socket.destroy()
            return
          }

          sendLine(`250 2.0.0 OK: queued as ${committed.queueId}`)
          continue
        }

        const nlIdx = session.buffer.indexOf('\n')
        if (nlIdx === -1) break
        const line = session.buffer.slice(0, nlIdx).replace(/\r$/u, '')
        session.buffer = session.buffer.slice(nlIdx + 1)

        if (session.inAuthPlainWait) {
          session.inAuthPlainWait = false
          session.authenticated = true
          sendLine('235 2.7.0 Authentication successful')
          continue
        }

        const upper = line.toUpperCase()
        if (upper.startsWith('EHLO ') || upper === 'EHLO') {
          session.helo = line.slice(4).trim() || 'client.local'
          sendLine('250-127.0.0.1 Hello ' + session.helo)
          sendLine('250-8BITMIME')
          sendLine('250-PIPELINING')
          sendLine('250 AUTH PLAIN LOGIN')
        } else if (upper.startsWith('HELO ') || upper === 'HELO') {
          session.helo = line.slice(4).trim() || 'client.local'
          sendLine('250 127.0.0.1 Hello ' + session.helo)
        } else if (upper.startsWith('AUTH PLAIN')) {
          const inline = line.slice(10).trim()
          if (inline) {
            session.authenticated = true
            sendLine('235 2.7.0 Authentication successful')
          } else {
            session.inAuthPlainWait = true
            sendLine('334 ')
          }
        } else if (upper.startsWith('MAIL FROM:')) {
          const rawAddr = line.slice(10).trim()
          const m = /<([^<>]*)>/u.exec(rawAddr)
          session.mailFrom = (m ? m[1] : rawAddr).trim() || 'unknown@local'
          session.rcptTo = []
          sendLine('250 2.1.0 Sender OK')
        } else if (upper.startsWith('RCPT TO:')) {
          if (!session.mailFrom) {
            sendLine('503 5.5.1 Need MAIL FROM before RCPT TO')
            continue
          }
          const rawAddr = line.slice(8).trim()
          const m = /<([^<>]*)>/u.exec(rawAddr)
          const rcpt = (m ? m[1] : rawAddr).trim()
          if (!rcpt || !rcpt.includes('@')) {
            sendLine('550 5.1.3 Invalid recipient address')
            continue
          }
          if (state.simulatePreData550Once || rcpt.toLowerCase().startsWith('blocked-550@')) {
            state.simulatePreData550Once = false
            state.preData550Triggered += 1
            sendLine(`550 5.1.1 <${rcpt}>: Recipient address rejected: Mailbox unavailable`)
            continue
          }
          session.rcptTo.push(rcpt)
          sendLine('250 2.1.5 Recipient OK')
        } else if (upper === 'DATA') {
          if (!session.mailFrom || session.rcptTo.length === 0) {
            sendLine('503 5.5.1 Need MAIL FROM and RCPT TO before DATA')
            continue
          }
          session.inData = true
          sendLine('354 End data with <CR><LF>.<CR><LF>')
        } else if (upper === 'RSET') {
          session.mailFrom = ''
          session.rcptTo = []
          session.inData = false
          sendLine('250 2.0.0 Reset OK')
        } else if (upper === 'NOOP') {
          sendLine('250 2.0.0 OK')
        } else if (upper === 'QUIT') {
          sendLine('221 2.0.0 Bye')
          socket.end()
          return
        } else {
          sendLine('500 5.5.2 Unrecognized command')
        }
      }
    })
  })

  function listMessages() {
    const out = []
    for (const sub of ['new', 'cur']) {
      const dir = join(maildirPath, sub)
      if (!existsSync(dir)) continue
      for (const name of readdirSync(dir).sort()) {
        if (name.startsWith('.')) continue
        const fullPath = join(dir, name)
        const raw = readFileSync(fullPath, 'utf8')
        const sha256 = createHash('sha256').update(raw, 'utf8').digest('hex')
        const keyMatch = /^X-SupaMec-Idempotency-Key:\s*(.+)$/imu.exec(raw)
        const midMatch = /^Message-ID:\s*(.+)$/imu.exec(raw)
        const subjMatch = /^Subject:\s*(.+)$/imu.exec(raw)
        out.push({
          folder: sub,
          fileName: name,
          filePath: fullPath,
          sha256,
          idempotencyKey: keyMatch ? keyMatch[1].trim() : null,
          messageId: midMatch ? midMatch[1].trim() : null,
          subject: subjMatch ? subjMatch[1].trim() : null,
          raw,
        })
      }
    }
    return out
  }

  return {
    maildirPath,
    get port() {
      return state.boundPort
    },
    get stats() {
      return {
        port: state.boundPort,
        maildirPath,
        acceptedCount: state.acceptedCount,
        crashDropsTriggered: state.crashDropsTriggered,
        preData550Triggered: state.preData550Triggered,
        simulateCrashDropAfterAcceptOnce: state.simulateCrashDropAfterAcceptOnce,
        simulatePreData550Once: state.simulatePreData550Once,
      }
    },
    setSimulateCrashDropAfterAcceptOnce(flag, onDrop) {
      state.simulateCrashDropAfterAcceptOnce = Boolean(flag)
      if (onDrop !== undefined) {
        state.onCrashDropAfterAccept = typeof onDrop === 'function' ? onDrop : null
      }
    },
    setSimulatePreData550Once(flag) {
      state.simulatePreData550Once = Boolean(flag)
    },
    listMessages,
    countByIdempotencyKey(idempotencyKey) {
      return listMessages().filter((m) => m.idempotencyKey === idempotencyKey).length
    },
    async start() {
      await new Promise((resolvePromise, rejectPromise) => {
        const onErr = (err) => {
          server.off('listening', onReady)
          rejectPromise(err)
        }
        const onReady = () => {
          server.off('error', onErr)
          resolvePromise()
        }
        server.once('error', onErr).once('listening', onReady).listen(requestedPort, host)
      })
      const addr = server.address()
      if (!addr || typeof addr === 'string') {
        throw new Error('Failed to bind TCP SMTP server address')
      }
      state.boundPort = addr.port
      return { host, port: state.boundPort, maildirPath }
    },
    async stop() {
      for (const sock of [...state.openSockets]) {
        sock.destroy()
      }
      state.openSockets.clear()
      if (server.listening) {
        await new Promise((resolvePromise) => {
          server.close(() => resolvePromise())
        })
      }
    },
  }
}

async function runCli() {
  const args = process.argv.slice(2)
  const getArg = (flag, fallback) => {
    const idx = args.indexOf(flag)
    return idx >= 0 && args[idx + 1] ? args[idx + 1] : fallback
  }
  const port = Number(getArg('--port', '0'))
  const maildirPath = getArg('--maildir', '/tmp/supamec-live-maildir')
  const crashOnce = args.includes('--crash-once')
  const srv = createLiveSmtpMaildirServer({
    port,
    maildirPath,
    simulateCrashDropAfterAcceptOnce: crashOnce,
  })
  const info = await srv.start()
  console.log(JSON.stringify({ status: 'listening', pid: process.pid, ...info }))
  const shutdown = async () => {
    await srv.stop()
    process.exit(0)
  }
  process.once('SIGINT', () => { void shutdown() })
  process.once('SIGTERM', () => { void shutdown() })
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  runCli().catch((err) => {
    console.error(err)
    process.exit(1)
  })
}
