import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, randomUUID, sign, verify, type KeyObject } from 'node:crypto'
import {
  closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readSync, readdirSync, renameSync, rmSync, writeFileSync,
} from 'node:fs'
import { lookup } from 'node:dns'
import https from 'node:https'
import { isIP } from 'node:net'
import { dirname, join, resolve } from 'node:path'
import { z } from 'zod'
import { isPrivateOrLoopbackHost } from '../security/egress-broker/network-policy.ts'
import { appManifestV1, appPermissions, type AppManifestV1 } from './app-manifest.ts'

const maxBody = 64 * 1024
const maxRelease = 96 * 1024
const name = z.string().regex(/^[a-z][a-z0-9-]{0,39}$/u)
const version = z.string().regex(/^(?:0|[1-9]\d{0,5})(?:\.(?:0|[1-9]\d{0,5})){2}$/u)
const releaseSchema = z.object({
  protocol: z.literal('supamec.release.v1'), kind: z.enum(['app', 'mcp-check']),
  body: z.string().min(1).regex(/^[A-Za-z0-9_-]+$/u), signature: z.string().regex(/^[A-Za-z0-9_-]{86}$/u),
}).strict()
type Release = z.infer<typeof releaseSchema>
const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')
const keyId = (key: KeyObject) => hash(key.export({ format:'der', type:'spki' }))
const utf8 = (data: Buffer) => new TextDecoder('utf-8',{fatal:true}).decode(data)
const manifestBytes = (app: AppManifestV1) => Buffer.from(JSON.stringify(app))
const message = (kind: Release['kind'], body: string) => Buffer.from('supamec.release.v1\n'+kind+'\n'+body)
const stat = (path: string) => lstatSync(path,{throwIfNoEntry:false})

function boundedFile(path: string, limit: number, secret = false) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const info = fstatSync(fd)
    if (!info.isFile() || info.size < 1 || info.size > limit) throw new Error('Invalid release file size or type')
    if (secret && (info.mode & 0o077) !== 0) throw new Error('Private key must be owner-only')
    const data = Buffer.alloc(info.size + 1)
    let count = 0
    while (count < data.length) {
      const n = readSync(fd, data, count, data.length-count, null)
      if (!n) break
      count += n
    }
    if (count !== info.size) throw new Error('File changed during read')
    return data.subarray(0,count)
  } finally { closeSync(fd) }
}

function publisherKey(path: string) {
  const pem = utf8(boundedFile(path,2048))
  if (!pem.startsWith('-----BEGIN PUBLIC KEY-----')) throw new Error('Expected an Ed25519 public key')
  const key = createPublicKey(pem)
  if (key.asymmetricKeyType !== 'ed25519') throw new Error('Expected an Ed25519 public key')
  return key
}

function createFile(path: string, data: string | Buffer) {
  writeFileSync(path, data, {flag:'wx', mode:0o600, flush:true})
}

export function generateAppKeys(prefix: string) {
  const {privateKey,publicKey} = generateKeyPairSync('ed25519')
  createFile(prefix+'.key',privateKey.export({type:'pkcs8',format:'pem'}))
  try { createFile(prefix+'.pub',publicKey.export({type:'spki',format:'pem'})) }
  catch (error) { rmSync(prefix+'.key'); throw error }
  return {publisher:keyId(publicKey)}
}

function manifest(data: Buffer) {
  const app = appManifestV1.parse(JSON.parse(utf8(data)))
  version.parse(app.version)
  return app
}

function signed(path: string, keyPath: string, kind: Release['kind']) {
  const data = boundedFile(path,maxBody)
  const app = kind === 'app' ? manifest(data) : undefined
  const payload = app ? manifestBytes(app) : data
  if (payload.length > maxBody) throw new Error('Payload too large')
  const body = payload.toString('base64url')
  const key = createPrivateKey(boundedFile(keyPath,2048,true))
  if (key.asymmetricKeyType !== 'ed25519') throw new Error('Expected an Ed25519 private key')
  const signature = sign(null,message(kind,body),key).toString('base64url')
  const release: Release = {protocol:'supamec.release.v1',kind,body,signature}
  return {release, publicKey:createPublicKey(key), app, payload}
}

function inspect(bytes: Buffer, publicKey: KeyObject) {
  const release = releaseSchema.parse(JSON.parse(utf8(bytes)))
  const {kind,body,signature} = release
  const raw = Buffer.from(signature,'base64url')
  if (raw.toString('base64url') !== signature || !verify(null,message(kind,body),publicKey,raw)) {
    throw new Error('Invalid release signature')
  }
  const payload = Buffer.from(body,'base64url')
  if (payload.length > maxBody || payload.toString('base64url') !== body) throw new Error('Invalid release body')
  const app = kind === 'app' ? manifest(payload) : undefined
  if (app && !manifestBytes(app).equals(payload)) throw new Error('Noncanonical manifest')
  return {release, publicKey, app, payload}
}
type Verified = ReturnType<typeof inspect>

function describe({release,publicKey,app,payload}: Verified) {
  return {kind:release.kind, publisher:keyId(publicKey), digest:hash(payload),
    ...(app ? {id:app.id, version:app.version, author:app.author, permissions:appPermissions(app)} : {})}
}

export function packApp(path: string, keyPath: string, output: string, kind: Release['kind'] = 'app') {
  const result = signed(path,keyPath,kind)
  createFile(output,JSON.stringify(result.release))
  return describe(result)
}

// Resolve once inside the actual TLS socket lookup. No redirects, proxy settings,
// remote keys or credentials. The URL is supplied by the operator, never by an app.
function download(url: URL): Promise<Buffer> {
  if (url.protocol !== 'https:' || url.port || url.username || url.password || url.hash ||
    !url.hostname.includes('.') || isIP(url.hostname) || isPrivateOrLoopbackHost(url.hostname)) {
    throw new Error('Expected a public HTTPS origin')
  }
  return new Promise((resolveDownload,reject) => {
    const request = https.get(url, {
      agent:false, rejectUnauthorized:true, signal:AbortSignal.timeout(8_000),
      lookup(host, opts, done) {
        lookup(host,{all:true},(err,addresses) => {
          const ip = addresses?.[0]
          if (err || !ip || addresses.some(a => isPrivateOrLoopbackHost(a.address))) {
            return done(new Error('Release host not allowed'),'',4)
          }
          if (opts.all) done(null,addresses)
          else done(null,ip.address,ip.family)
        })
      },
    }, response => {
      response.on('error',reject)
      if (response.statusCode !== 200 || response.headers['content-encoding'] || Number(response.headers['content-length']) > maxRelease) {
        response.destroy(); reject(new Error('Invalid release response')); return
      }
      const chunks: Buffer[] = []
      let size = 0
      response.on('data',(chunk: Buffer) => {
        size += chunk.length
        if (size > maxRelease) { response.destroy(new Error('Release exceeds byte limit')); return }
        chunks.push(chunk)
      })
      response.on('end',() => response.complete ? resolveDownload(Buffer.concat(chunks)) : reject(new Error('Incomplete release')))
    })
    request.on('error',reject)
  })
}

const remote = (source: string) => /^[a-z][a-z+.-]*:/iu.test(source)

async function load(source: string, publicPath: string) {
  const key = publisherKey(publicPath)
  const bytes = remote(source) ? await download(new URL(source)) : boundedFile(source,maxRelease)
  return inspect(bytes,key)
}

export async function verifyAppRelease(source: string, publicPath: string) {
  return describe(await load(source,publicPath))
}

export function approvedAdapter(path: string, publicPath: string, approvedDigest: string) {
  const result = inspect(boundedFile(path,maxRelease),publisherKey(publicPath))
  if (result.release.kind !== 'mcp-check' || hash(result.payload) !== approvedDigest) throw new Error('Expected approved adapter digest')
  return result.payload
}

function directory(path: string) {
  if (!stat(path)) mkdirSync(path,{mode:0o700})
  if (!lstatSync(path).isDirectory()) throw new Error('Unsafe release directory')
  return path
}

function replace(path: string, data: Buffer | string) {
  if (stat(path) && !lstatSync(path).isFile()) throw new Error('Unsafe destination')
  const temp = path+'.'+randomUUID()
  try { createFile(temp,data); renameSync(temp,path) }
  finally { rmSync(temp,{force:true}) }
}

function locked<T>(root: string, id: string, work:(dir:string)=>T): T {
  const dir = directory(join(root,name.parse(id)))
  const lock = join(dir,'.publishing')
  mkdirSync(lock,{mode:0o700})
  try { return work(dir) } finally { rmSync(lock,{recursive:true}) }
}

function compare(a: string, b: string) {
  const parts = b.split('.').map(Number)
  for (const [i,n] of a.split('.').map(Number).entries()) {
    if (n !== parts[i]) return n-parts[i]!
  }
  return 0
}

function cached(dir: string, id: string, v: string, key: KeyObject) {
  const result = inspect(boundedFile(join(dir,version.parse(v)+'.json'),maxRelease), key)
  if (result.app?.id !== id || result.app.version !== v) throw new Error('Release identity mismatch')
  return result
}

// The first publication pins the local trust anchor. A version is immutable,
// including after an explicit rollback. Only newer releases can advance the high-water mark.
function remember(dir: string, result: Verified) {
  const {app, publicKey} = result
  if (!app) throw new Error('Only declarative apps are distributable')
  const pub = join(dir,'publisher.pub')
  if (!stat(pub)) {
    if (readdirSync(dir).some(f=>f!=='.publishing')) throw new Error('Missing publisher pin')
    createFile(pub,publicKey.export({type:'spki',format:'pem'}))
  }
  if (!publisherKey(pub).equals(publicKey)) throw new Error('Publisher mismatch')
  const latest = readdirSync(dir).filter(f=>version.safeParse(f.slice(0,-5)).success && f.endsWith('.json'))
    .map(f=>f.slice(0,-5)).sort(compare).at(-1)
  if (latest) {
    const previous = cached(dir,app.id,latest,publicKey)
    if (compare(latest,app.version)>0) throw new Error('Older version rejected. Use explicit rollback.')
    if (latest === app.version) {
      if (!previous.payload.equals(result.payload)) throw new Error('Version already published with a different digest')
      return
    }
  }
  replace(join(dir,app.version+'.json'),JSON.stringify(result.release))
}

export function publishApp(path: string, keyPath: string, repository: string) {
  const result = signed(path,keyPath,'app')
  return locked(directory(resolve(repository)),result.app!.id,dir=>{
    remember(dir,result)
    replace(join(dir,'latest.json'),JSON.stringify(result.release))
    return describe(result)
  })
}

// Local unsigned manifests remain proposals. Managed candidates must still
// correspond byte for byte to an independently verified release in the cache.
export function catalogPublisher(catalogDir: string, app: AppManifestV1) {
  const root = join(dirname(catalogDir),'releases')
  if (!stat(root)) return undefined
  if (!lstatSync(root).isDirectory()) throw new Error('Unsafe release directory')
  const dir = join(root,name.parse(app.id))
  if (!stat(dir)) return undefined
  if (!lstatSync(dir).isDirectory()) throw new Error('Unsafe release directory')
  const key = publisherKey(join(dir,'publisher.pub'))
  if (!cached(dir,app.id,app.version,key).payload.equals(manifestBytes(app))) throw new Error('Modified release')
  return keyId(key)
}

function staging(stateDir: string, id: string) {
  name.parse(id)
  if (stat(resolve(import.meta.dirname,'../../apps/catalog',id+'.json'))) throw new Error('Bundled application id is reserved')
  const root = directory(join(directory(resolve(stateDir)),'apps'))
  const catalog = directory(join(root,'catalog'))
  const path = join(catalog,id+'.json')
  const releases = directory(join(root,'releases'))
  const existing = stat(path) ? manifest(boundedFile(path,maxBody)) : null
  if (existing && (existing.id !== id || !catalogPublisher(catalog,existing))) throw new Error('Existing local catalog entry is unmanaged')
  return {path,releases,existing}
}

export async function syncApp(stateDir: string, source: string, publicPath: string, expectedId?: string) {
  if (remote(source) && !expectedId) throw new Error('Remote sync requires an application id')
  const result = await load(source,publicPath)
  if (!result.app || (expectedId && expectedId !== result.app.id)) throw new Error('Unexpected application identity')
  const {path,releases} = staging(stateDir,result.app.id)
  return locked(releases,result.app.id,dir=>{
    remember(dir,result)
    replace(path,result.payload)
    return describe(result)
  })
}

export function rollbackApp(stateDir: string, id: string, target: string, publicPath: string) {
  const key = publisherKey(publicPath)
  const {path,releases,existing} = staging(stateDir,id)
  if (!existing || compare(version.parse(target),existing.version)>=0) throw new Error('Expected a previous version')
  return locked(releases,id,dir=>{
    if (!publisherKey(join(dir,'publisher.pub')).equals(key)) throw new Error('Publisher mismatch')
    const result = cached(dir,id,target,key)
    replace(path,result.payload)
    return describe(result)
  })
}
