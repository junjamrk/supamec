import { lookup as dnsLookupCallback } from 'node:dns'
import http, { type IncomingMessage } from 'node:http'
import https from 'node:https'
import net, { isIP } from 'node:net'
import type { Duplex } from 'node:stream'
import type { UpstreamForwardRequest, UpstreamForwardResponse } from './types.ts'

export function buildPinnedLookup(pinnedIps: readonly string[]) {
  return (
    _hostname: string,
    lookupOpts: unknown,
    cb?: (...args: unknown[]) => void,
  ) => {
    const callback = (typeof lookupOpts === 'function' ? lookupOpts : cb) as
      | ((err: Error | null, address: unknown, family?: number) => void)
      | undefined
    if (!callback) return
    const optsObj = (typeof lookupOpts === 'object' && lookupOpts !== null ? lookupOpts : {}) as {
      all?: boolean
      family?: number
    }
    const candidates =
      optsObj.family === 4 || optsObj.family === 6
        ? pinnedIps.filter((ip) => isIP(ip) === optsObj.family)
        : pinnedIps
    const chosen = candidates.length > 0 ? candidates : pinnedIps
    if (chosen.length === 0) {
      callback(new Error('No pinned IP available for outbound connection'), undefined)
      return
    }
    if (optsObj.all) {
      callback(
        null,
        chosen.map((ip) => ({ address: ip, family: isIP(ip) === 6 ? 6 : 4 })),
      )
      return
    }
    const first = chosen[0]!
    callback(null, first, isIP(first) === 6 ? 6 : 4)
  }
}

export function defaultDnsResolver(hostname: string): Promise<string[]> {
  return new Promise((resolvePromise, rejectPromise) => {
    dnsLookupCallback(hostname, { all: true }, (err, addresses) => {
      if (err) {
        rejectPromise(err)
        return
      }
      resolvePromise(addresses.map((a) => a.address))
    })
  })
}

export async function defaultUpstreamRequest(
  req: UpstreamForwardRequest,
  timeoutMs: number,
): Promise<UpstreamForwardResponse> {
  const parsedUrl = new URL(req.url)
  const transport = parsedUrl.protocol === 'https:' ? https : http
  const pinnedLookup = req.pinnedIps && req.pinnedIps.length > 0
    ? buildPinnedLookup(req.pinnedIps)
    : undefined
  return new Promise((resolvePromise, rejectPromise) => {
    const outReq = transport.request(
      parsedUrl,
      {
        method: req.method,
        headers: req.headers,
        timeout: timeoutMs,
        ...(pinnedLookup ? { lookup: pinnedLookup as never } : {}),
      },
      (upRes) => {
        const headers: Record<string, string | string[]> = {}
        for (const [k, v] of Object.entries(upRes.headers)) {
          if (v !== undefined) headers[k] = v
        }
        resolvePromise({
          statusCode: upRes.statusCode ?? 502,
          headers,
          body: Buffer.alloc(0),
          stream: upRes,
        })
      },
    )
    outReq.on('timeout', () => {
      outReq.destroy(new Error('Upstream request timed out'))
    })
    outReq.on('error', rejectPromise)
    if (req.body.length > 0) {
      outReq.write(req.body)
    }
    outReq.end()
  })
}

export function defaultConnectHandler(
  host: string,
  port: number,
  timeoutMs: number,
  pinnedIps?: readonly string[],
): Promise<Duplex> {
  return new Promise((resolvePromise, rejectPromise) => {
    const pinnedLookup = pinnedIps && pinnedIps.length > 0
      ? buildPinnedLookup(pinnedIps)
      : undefined
    const socket = net.connect({
      host,
      port,
      ...(pinnedLookup ? { lookup: pinnedLookup as never } : {}),
    })
    const timer = setTimeout(() => {
      socket.destroy(new Error('Upstream CONNECT timed out'))
    }, timeoutMs)
    timer.unref?.()
    socket.once('connect', () => {
      clearTimeout(timer)
      resolvePromise(socket)
    })
    socket.once('error', (err) => {
      clearTimeout(timer)
      rejectPromise(err)
    })
  })
}

export async function readIncomingBody(req: IncomingMessage, maxBytes: number): Promise<Buffer> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    size += buf.length
    if (size > maxBytes) {
      throw new Error('Request body exceeds maxBodyBytes')
    }
    chunks.push(buf)
  }
  return Buffer.concat(chunks)
}
