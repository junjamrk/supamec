import { lookup } from 'node:dns'
import https from 'node:https'
import { isIP } from 'node:net'
import { isPrivateOrLoopbackHost } from './egress-broker/network-policy.ts'

// Resolve once inside the actual TLS socket lookup. No redirects, proxy settings,
// remote keys or credentials. The URL is supplied by the operator, never by an app.
export function assertPublicHttps(url: URL) {
  if (url.protocol !== 'https:' || url.port || url.username || url.password || url.hash ||
    !url.hostname.includes('.') || isIP(url.hostname) || isPrivateOrLoopbackHost(url.hostname)) {
    throw new Error('Expected a public HTTPS origin')
  }
}

export function publicDownload(url: URL, limit: number): Promise<{ bytes: Buffer, mediaType: string }> {
  assertPublicHttps(url)
  if (process.env.MEC_NETWORK_DISABLED === '1') throw new Error('Network disabled')
  return new Promise((resolveDownload,reject) => {
    const request = https.get(url, {
      agent:false, rejectUnauthorized:true, signal:AbortSignal.timeout(8_000),
      lookup(host, opts, done) {
        lookup(host,{all:true},(err,addresses) => {
          const ip = addresses?.[0]
          if (err || !ip || addresses.some(a => isPrivateOrLoopbackHost(a.address))) {
            return done(new Error('Remote host not allowed'),'',4)
          }
          if (opts.all) done(null,addresses)
          else done(null,ip.address,ip.family)
        })
      },
    }, response => {
      response.on('error',reject)
      if (response.statusCode !== 200 || response.headers['content-encoding'] || Number(response.headers['content-length']) > limit) {
        response.destroy(); reject(new Error('Invalid download response')); return
      }
      const chunks: Buffer[] = []
      let size = 0
      response.on('data',(chunk: Buffer) => {
        size += chunk.length
        if (size > limit) { response.destroy(new Error('Download exceeds byte limit')); return }
        chunks.push(chunk)
      })
      response.on('end',() => response.complete ? resolveDownload({ bytes: Buffer.concat(chunks), mediaType: response.headers['content-type'] ?? '' }) : reject(new Error('Incomplete download')))
    })
    request.on('error',reject)
  })
}
