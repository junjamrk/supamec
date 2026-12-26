import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'

const MAX_ROUNDS = 4
const DEFAULT_TIMEOUT_MS = 25 * 60_000
const KEPT_BUILDS = 30
const CUT_SHORT = 'Your last turn ended because the host refused a tool. Only reading and editing files in this folder is possible. Finish the rest of the request that way.'

const appBuildSchema = z.object({
  buildId: z.string(),
  appId: z.string(),
  name: z.string(),
  mode: z.enum(['create', 'modify']),
  prompt: z.string(),
  state: z.enum(['building', 'awaiting_approval', 'installed', 'failed']),
  startedAt: z.number(),
  finishedAt: z.number().optional(),
  /** The program that writes the app, as the owner knows it. */
  agent: z.string().optional(),
  /** What the agent says it did. */
  summary: z.string().optional(),
  /** The staged update the owner decides on. A first install is approved by its digest instead. */
  grantId: z.string().optional(),
  error: z.string().optional(),
})
export type AppBuild = Readonly<z.infer<typeof appBuildSchema>>
type Outcome = Pick<AppBuild, 'state' | 'grantId' | 'error' | 'summary'>

export interface AppCodingTurn {
  /** The agent's closing words. */
  readonly summary: string
  /** Some agents end the whole turn when the host refuses one tool, so the work may be half done. */
  readonly cutShort: boolean
}

/** One coding agent working in one project folder. It can write there and nowhere else. */
export interface AppCodingSession {
  readonly agent: string
  /** Resolves when the agent ends its turn. Rejects with the reason when it could not go on. */
  run(input: { readonly instructions: string; readonly prompt: string; readonly timeoutMs: number }): Promise<AppCodingTurn>
  close(): Promise<void>
}

/** No agent on this machine can write code. The message says what to connect. */
export class CodingAgentUnavailable extends Error {
  override name = 'CodingAgentUnavailable'
}

/** Rejects with `CodingAgentUnavailable` when there is nobody to do the work. */
export type AppCodingAgentRunner = (build: {
  readonly buildId: string
  readonly name: string
  readonly prompt: string
  readonly projectDir: string
  readonly tmpDir: string
}) => Promise<AppCodingSession>

export interface AppBuildJob {
  readonly appId: string
  readonly name: string
  readonly mode: AppBuild['mode']
  readonly prompt: string
  readonly instructions: string
  readonly brief: string
  prepare(projectDir: string): void
  /** Problems the agent can fix. Throws when another round would not help. */
  check(projectDir: string, closingWords: string): Promise<readonly string[]>
  finish(projectDir: string): Promise<{ readonly state: 'awaiting_approval' | 'installed'; readonly grantId?: string }>
}

export interface AppBuildsDeps {
  readonly rootDir: string
  readonly runner?: AppCodingAgentRunner
  readonly timeoutMs?: number
  readonly nowMs: () => number
  readonly onFinished?: (build: AppBuild) => void
  readonly onError?: (context: string, error: unknown) => void
}

function reasonOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function fixBrief(job: AppBuildJob, problems: readonly string[]): string {
  return [
    'The host checked this folder and will not accept the app until these problems are fixed:',
    ...problems.map(problem => `- ${problem}`),
    '',
    'Fix them in place and keep everything that already works. The request being built is:',
    job.brief,
  ].join('\n')
}

/**
 * Builds take minutes, longer than any agent keeps a tool call open, so they run in the background and
 * are recorded on disk. A build the last run of Core did not finish is reported as failed.
 */
export class AppBuilds {
  private readonly deps: AppBuildsDeps
  private readonly builds = new Map<string, AppBuild>()
  private readonly running = new Map<string, Promise<void>>()
  private readonly reserved = new Set<string>()
  private readonly sessions = new Set<AppCodingSession>()
  private closed = false

  constructor(deps: AppBuildsDeps) {
    this.deps = deps
    mkdirSync(deps.rootDir, { recursive: true, mode: 0o700 })
    this.recover()
  }

  get(buildId: string): AppBuild | null {
    return this.builds.get(buildId) ?? null
  }

  list(): readonly AppBuild[] {
    return [...this.builds.values()].sort((a, b) => b.startedAt - a.startedAt)
  }

  latestFor(appId: string): AppBuild | null {
    return this.list().find(build => build.appId === appId) ?? null
  }

  async start(job: AppBuildJob): Promise<AppBuild> {
    const { runner } = this.deps
    if (!runner) throw new CodingAgentUnavailable('Apps cannot be built on this host: no coding agent runner is configured')
    if (this.closed) throw new Error('SupaMec is shutting down')
    if (this.reserved.has(job.appId)) throw new Error(`'${job.appId}' is already being built. Wait for that build to finish.`)
    this.reserved.add(job.appId)
    const buildId = randomUUID()
    const { projectDir, tmpDir } = this.folders(buildId)
    try {
      mkdirSync(projectDir, { recursive: true, mode: 0o700 })
      mkdirSync(tmpDir, { mode: 0o700 })
      job.prepare(projectDir)
      const session = await runner({ buildId, name: job.name, prompt: job.prompt, projectDir, tmpDir })
      this.sessions.add(session)
      const build = this.save({
        buildId, appId: job.appId, name: job.name, mode: job.mode, prompt: job.prompt,
        state: 'building', startedAt: this.deps.nowMs(), agent: session.agent,
      })
      this.running.set(buildId, this.work(build, job, session))
      return build
    } catch (error) {
      this.reserved.delete(job.appId)
      rmSync(join(this.deps.rootDir, buildId), { recursive: true, force: true })
      throw error
    }
  }

  /** Waits for a build that is still running. */
  async settled(buildId: string): Promise<AppBuild | null> {
    await this.running.get(buildId)
    return this.get(buildId)
  }

  async close(): Promise<void> {
    this.closed = true
    await Promise.allSettled([...this.sessions].map(session => session.close()))
    await Promise.allSettled(this.running.values())
  }

  private folders(buildId: string) {
    const dir = join(this.deps.rootDir, buildId)
    return { projectDir: join(dir, 'project'), tmpDir: join(dir, 'tmp') }
  }

  private async work(build: AppBuild, job: AppBuildJob, session: AppCodingSession): Promise<void> {
    const { projectDir } = this.folders(build.buildId)
    const deadline = performance.now() + (this.deps.timeoutMs ?? DEFAULT_TIMEOUT_MS)
    let outcome: Outcome
    try {
      let prompt = job.brief
      let summary = ''
      for (let round = 1; ; round++) {
        const turn = await session.run({
          instructions: job.instructions, prompt, timeoutMs: Math.max(1, deadline - performance.now()),
        })
        summary = turn.summary
        discardHiddenEntries(projectDir)
        const problems = turn.cutShort ? [CUT_SHORT] : await job.check(projectDir, summary)
        if (problems.length === 0) break
        if (round === MAX_ROUNDS) {
          throw new Error(`The app still has problems after ${MAX_ROUNDS} attempts: ${problems.join('; ')}`)
        }
        prompt = fixBrief(job, problems)
      }
      outcome = { ...await job.finish(projectDir), ...(summary && { summary }) }
    } catch (error) {
      outcome = { state: 'failed', error: reasonOf(error) }
    }
    this.sessions.delete(session)
    await session.close().catch(error => this.deps.onError?.(`appBuildClose:${build.buildId}`, error))
    this.reserved.delete(build.appId)
    this.running.delete(build.buildId)
    // The record stays "building" on disk, so the next start reports it as interrupted.
    if (this.closed && outcome.state === 'failed') return
    this.conclude(build, outcome)
  }

  private conclude(build: AppBuild, outcome: Outcome): void {
    const { projectDir, tmpDir } = this.folders(build.buildId)
    rmSync(projectDir, { recursive: true, force: true })
    rmSync(tmpDir, { recursive: true, force: true })
    const finished = this.save({ ...build, ...outcome, finishedAt: this.deps.nowMs() })
    try { this.deps.onFinished?.(finished) } catch (error) { this.deps.onError?.(`appBuildFinished:${build.buildId}`, error) }
  }

  private save(build: AppBuild): AppBuild {
    const file = join(this.deps.rootDir, build.buildId, 'build.json')
    writeFileSync(`${file}.next`, JSON.stringify(build, null, 2), { mode: 0o600 })
    renameSync(`${file}.next`, file)
    this.builds.set(build.buildId, build)
    return build
  }

  private recover(): void {
    for (const entry of readdirSync(this.deps.rootDir, { withFileTypes: true })) {
      const file = join(this.deps.rootDir, entry.name, 'build.json')
      try {
        const build = existsSync(file) ? appBuildSchema.parse(JSON.parse(readFileSync(file, 'utf8'))) : null
        if (build?.buildId === entry.name) this.builds.set(build.buildId, build)
        else rmSync(join(this.deps.rootDir, entry.name), { recursive: true, force: true })
      } catch (error) {
        this.deps.onError?.(`appBuildRecover:${entry.name}`, error)
      }
    }
    for (const build of this.list().slice(KEPT_BUILDS)) {
      this.builds.delete(build.buildId)
      rmSync(join(this.deps.rootDir, build.buildId), { recursive: true, force: true })
    }
    for (const build of this.builds.values()) {
      if (build.state === 'building') this.conclude(build, { state: 'failed', error: 'SupaMec stopped before the build finished' })
    }
  }
}

/** Agents leave their own settings folders behind. An app package may not contain hidden files. */
function discardHiddenEntries(projectDir: string): void {
  for (const name of readdirSync(projectDir)) {
    if (name.startsWith('.')) rmSync(join(projectDir, name), { recursive: true, force: true })
  }
}
