import type { ObservationRunner } from '../connectors/observation-runner.ts'
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import {
  closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync,
  readdirSync, renameSync, rmSync, writeFileSync,
} from 'node:fs'
import { join, resolve } from 'node:path'
import { catalogPublisher } from './app-distribution.ts'
import { z } from 'zod'
import { appPermissions, compileScenario, type AppGrant } from './scenario-compiler.ts'
import { catalogScenarioSchema, type CatalogScenario } from './scenario-manifest.ts'
import { upgradeInstalledGrant } from './migrate-installed-scenario.ts'
import { encodeGrant, installedGrant, offerDigest, type StoredGrant } from './installed-scenario.ts'
import type { ScenarioPack } from '../pack-ports.ts'

const hash = (text: string) => createHash('sha256').update(text).digest('hex')
export const appAction = z.enum(['install','enable','disable','update','uninstall'])
type Action = z.infer<typeof appAction>
const digest = z.string().regex(/^[a-f0-9]{64}$/u)
const text = z.string().trim().min(1).max(512)
export const appReview = z.discriminatedUnion('operation',[
  z.object({operation:z.literal('forget'),digest,eventId:text}).strict(),
  z.object({operation:z.literal('verify'),digest,eventId:text,reference:text,version:text,
    fields:z.record(z.union([z.number().finite(),z.boolean(),z.string().max(256)])),expectedDecision:text.optional()}).strict(),
  z.object({operation:z.literal('advance'),digest,batchId:text}).strict(),
  z.object({operation:z.literal('rollback'),digest,reason:text}).strict(),
])
export type AppReview = z.infer<typeof appReview>
export interface AppHost {
  readonly localExecutionAvailable?:boolean
  activate(pack:ScenarioPack):Promise<void>
  retire(pack:ScenarioPack):Promise<void>
  activity(pack:ScenarioPack):unknown
  review(pack:ScenarioPack,request:AppReview):Promise<unknown>
  observationQueue?(pack:ScenarioPack):Pick<ObservationRunner,'log'|'publish'>
}

function directory(parent: string, name: string) {
  const path = join(parent,name)
  if (!existsSync(path)) mkdirSync(path,{mode:0o700})
  if (!lstatSync(path).isDirectory()) throw new Error('Expected a local application directory')
  return path
}

const maxManifestBytes = 64 * 1024
const maxGrantBytes = maxManifestBytes + 1024
function readFile(path: string, limit = maxManifestBytes): unknown {
  const fd = openSync(path,constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const info = fstatSync(fd)
    if (!info.isFile() || info.size > limit) throw new Error('Invalid application record')
    return JSON.parse(readFileSync(fd,'utf8'))
  } finally { closeSync(fd) }
}

function records(dir: string) {
  if (!existsSync(dir) || !lstatSync(dir).isDirectory()) return []
  return readdirSync(dir,{withFileTypes:true}).filter(e => e.isFile() && /^[a-z][a-z0-9-]{0,39}\.json$/u.test(e.name))
    .map(e => e.name.slice(0,-5)).sort()
}

function appGrant({ manifest, installation, digest, enabled }: StoredGrant): AppGrant {
  return { manifest, installation, digest, enabled }
}

// One owner per host. A catalog is a list of proposals. Only the approved, immutable local
// copy is used on startup. A dropped file cannot replace an approved app or grant permission.
export class AppMarket {
  readonly owner: string
  readonly catalogDir: string
  private readonly tenant: string
  private readonly installedDir: string
  private readonly journalDir: string
  private readonly personalDir: string
  private readonly bundled?: string
  private readonly mounted = new Map<string,ScenarioPack>()
  private readonly grants = new Map<ScenarioPack,StoredGrant>()
  private readonly publishers = new Map<string,string>()
  private host?: AppHost
  private directoryRuntime?: import('./directory-app-runtime.ts').DirectoryAppRuntime
  private pending:Promise<unknown> = Promise.resolve()
  private readonly invalid: (file:string) => void

  attachDirectoryRuntime(runtime: import('./directory-app-runtime.ts').DirectoryAppRuntime) {
    this.directoryRuntime = runtime
  }
  getDirectoryRuntime() {
    return this.directoryRuntime
  }

  constructor(opts: {stateDir:string; owner:string; bundled?:string; onInvalid?:(file:string)=>void}) {
    this.owner = opts.owner
    this.tenant = hash(opts.owner).slice(0,32)
    this.bundled = opts.bundled
    this.invalid = opts.onInvalid ?? (path => console.warn('Ignoring invalid app metadata',path))
    const dir = directory(resolve(opts.stateDir),'apps')
    this.catalogDir = directory(dir,'catalog')
    const personal = directory(dir,this.tenant)
    this.personalDir = personal
    this.installedDir = directory(personal,'installed')
    this.journalDir = directory(personal,'journals')
    for (const id of records(this.installedDir)) {
      const path = join(this.installedDir,id+'.json')
      try {
        const upgraded = upgradeInstalledGrant(id,readFile(path,maxGrantBytes))
        if (upgraded) this.persist(upgraded)
      } catch { this.invalid(path) }
    }
  }

  private catalog(requested?: string) {
    let surfaceError: string | undefined
    this.publishers.clear()
    const result = new Map<string,CatalogScenario>()
    for (const dir of [this.bundled,this.catalogDir]) {
      if (!dir) continue
      for (const id of records(dir)) {
        const path = join(dir,id+'.json')
        try {
          const app = catalogScenarioSchema.parse(readFile(path))
          if (app.id !== id || result.has(id)) throw new Error('Conflicting application id')
          const fingerprint = dir === this.catalogDir ? catalogPublisher(dir,app) : undefined
          if (fingerprint) this.publishers.set(id,fingerprint)
          result.set(app.id,app)
        } catch (error) {
          this.invalid(path)
          if (id === requested && error instanceof z.ZodError) {
            surfaceError ??= error.issues.find(issue => issue.code === 'custom' && issue.path.at(-1) === 'surface')?.message
          }
        }
      }
    }
    if (requested && surfaceError && !result.has(requested)) throw new Error(surfaceError)
    return result
  }

  private installed() {
    const grants = new Map<string,StoredGrant>()
    for (const id of records(this.installedDir)) {
      const path = join(this.installedDir,id+'.json')
      try {
        grants.set(id,installedGrant(id,readFile(path,maxGrantBytes)))
      } catch { this.invalid(path) }
    }
    return grants
  }

  activeGrants(): AppGrant[] {
    const active: AppGrant[] = []
    for (const [id, grant] of this.installed()) {
      const pack = this.mounted.get(id)
      const mounted = pack && this.grants.get(pack)
      if (grant.enabled && mounted?.enabled && mounted.digest === grant.digest && mounted.installation === grant.installation) {
        active.push(appGrant(grant))
      }
    }
    return active
  }

  private journal(grant: AppGrant) {
    return join(this.journalDir,grant.manifest.id+'-'+grant.installation+'.jsonl')
  }

  localInputDir(grant:AppGrant) {
    const root=directory(this.personalDir,'workflows')
    return directory(directory(root,grant.installation),grant.digest)
  }

  list() {
    const catalog = this.catalog()
    const installed = this.installed()
    return [...new Set([...catalog.keys(),...installed.keys()])].sort().map(id => {
      const grant = installed.get(id)
      const app = catalog.get(id) ?? grant!.manifest
      const digest = offerDigest(app,grant)
      const enabled = grant?.enabled ?? false
      const active = this.mounted.has(id)
      return {
        id, trust: app.trust, name:app.name, description:app.description, version:app.version, author:app.author,
        publisher:this.publishers.get(id),memory:app.memory,acceptance:app.acceptance,learning:app.learning,
        workflow:app.workflow,producerEnabled:Boolean(grant?.producerHash),
        maxRunsPerHour:app.maxRunsPerHour ?? 10,installedDigest:grant?.digest,
        agents:app.assistants, pollIntervalMs:app.sources.observation.pollIntervalMs, permissions:appPermissions(app),
        digest, installed:Boolean(grant), enabled, active, restartRequired:enabled && !active,
        updateAvailable:Boolean(grant && grant.digest !== digest),
        installedVersion:grant?.manifest.version, journalPath:grant ? this.journal(grant) : '',
        localInputDir:grant?.manifest.workflow ? this.localInputDir(grant) : undefined,
        localExecutionAvailable:app.workflow ? this.host?.localExecutionAvailable===true : undefined,
      }
    })
  }

  // A synchronous compare-and-swap within the single daemon. Returning the old pack lets the
  // host immediately retire its runner and schedules using the normal pack lifecycle.
  change(id:string, action:Action, digest:string): ScenarioPack | undefined {
    const installed = this.installed().get(id)
    const offer = this.catalog(action === 'install' || action === 'update' ? id : undefined)
    const manifest = offer.get(id) ?? installed?.manifest
    if (!manifest || offerDigest(manifest,installed) !== digest) throw new Error('Application changed. Refresh and review the permissions.')
    if ((action === 'install') === !!installed) throw new Error('Application installation state changed')
    if (action === 'enable' && installed?.digest !== digest) throw new Error('Review the update before enabling')
    if (action === 'update' && installed?.digest === digest) throw new Error('No application update')
    const path = join(this.installedDir,id+'.json')
    if (action === 'uninstall') {
      rmSync(path)
    } else {
      const next: StoredGrant = action === 'disable' || action === 'enable'
        ? {...installed!, enabled:action === 'enable', producerHash:action==='disable' ? undefined : installed?.producerHash}
        : {manifest,digest,installation:installed?.installation ?? randomUUID(),enabled:installed?.enabled ?? true}
      if (!installed) writeFileSync(this.journal(next),'',{flag:'wx',mode:0o600})
      this.persist(next)
    }
    if (action === 'enable' || action === 'install') return
    const pack = this.mounted.get(id)
    this.mounted.delete(id)
    if (pack) this.grants.delete(pack)
    return pack
  }

  private persist(grant:StoredGrant) {
    const path=join(this.installedDir,grant.manifest.id+'.json')
    const tmp=path+'.'+randomUUID()
    try {
      writeFileSync(tmp,JSON.stringify(encodeGrant(grant)),{flag:'wx',mode:0o600,flush:true})
      renameSync(tmp,path)
    } finally { rmSync(tmp,{force:true}) }
  }

  mount(owner:string) {
    if (this.owner !== owner) throw new Error('Application owner mismatch')
    this.mounted.clear()
    this.grants.clear()
    for (const [id,grant] of this.installed()) if (grant.enabled) this.attach(id,grant)
    return [...this.mounted.values()]
  }

  private attach(id:string, grant:StoredGrant) {
    const pack:ScenarioPack = compileScenario(appGrant(grant),this.tenant,this.journal(grant),()=>this.mounted.get(id) === pack)
    this.mounted.set(id,pack)
    this.grants.set(pack,grant)
    return pack
  }
  owns(pack:ScenarioPack) { return this.grants.has(pack) }
  grant(pack:ScenarioPack) {
    const grant = this.grants.get(pack)
    return grant && appGrant(grant)
  }
  isAppSpec(specId?:string|null) { return !!specId?.startsWith('app.') }

  bind(host:AppHost) {
    this.host = host
    return async ()=>{
      this.host = undefined
      await this.pending
      this.mounted.clear()
      this.grants.clear()
    }
  }
  private queue<T>(work:(host:AppHost)=>T|Promise<T>) {
    const result = this.pending.then(()=>{
      if (!this.host) throw new Error('Application runtime unavailable')
      return work(this.host)
    })
    this.pending = result.catch(()=>{})
    return result
  }
  apply(id:string,action:Action,digest:string) {
    return this.queue(async host=>{
      const retired = this.change(id,action,digest)
      if (retired) await host.retire(retired)
      const next = this.installed().get(id)
      if (!next?.enabled || this.mounted.has(id)) return
      const pack = this.attach(id,next)
      try { await host.activate(pack) }
      catch (error) {
        this.mounted.delete(id)
        this.grants.delete(pack)
        // An unavailable source must not automatically retry on the next daemon boot.
        try { this.persist({...next,enabled:false,producerHash:undefined}) }
        finally { await host.retire(pack) }
        throw error
      }
    })
  }
  // Rotation is serialized with install/update/retire. Only the digest survives a restart.
  producer(id:string, digest:string, revoke:boolean) {
    return this.queue(host=>{
      const pack = this.mounted.get(id)
      const grant = pack && this.grants.get(pack)
      if (!pack || !grant || grant.digest!==digest || !host.observationQueue) throw new Error('Inactive or stale application')
      const token = revoke ? undefined : randomBytes(32).toString('hex')
      const next = {...grant,producerHash:token && hash(token)}
      this.persist(next)
      this.grants.set(pack,next)
      return {id,digest,version:grant.manifest.version,token,revoked:revoke}
    })
  }
  authorizeProducer(id:string, token:unknown) {
    const pack = this.mounted.get(id)
    const grant = pack && this.grants.get(pack)
    if (!pack || !grant?.producerHash || !this.host?.observationQueue || typeof token!=='string' ||
        !/^[a-f0-9]{64}$/u.test(token) || !timingSafeEqual(Buffer.from(hash(token)),Buffer.from(grant.producerHash))) return
    return {queue:this.host.observationQueue(pack),digest:grant.digest,version:grant.manifest.version}
  }
  feed(grant: AppGrant, limit = 20) {
    const pack = this.mounted.get(grant.manifest.id)
    const current = pack && this.grants.get(pack)
    if (!pack || current?.digest !== grant.digest || current.installation !== grant.installation) return []
    return this.host?.observationQueue?.(pack).log.recent(limit) ?? []
  }

  activity(id:string) {
    const pack = this.mounted.get(id)
    if (!this.host || !pack) throw new Error('Application is inactive')
    return this.host.activity(pack)
  }
  review(id:string, request:AppReview) {
    return this.queue(host=>{
      const pack = this.mounted.get(id)
      if (!pack || this.grant(pack)?.digest !== request.digest) throw new Error('Stale application review')
      return host.review(pack,request)
    })
  }
}
