import { readMecEnv } from '../bootstrap/legacy-compat.ts'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

export interface MecPaths {
  rootDir: string
  stateDir: string
  configPath: string
  mcpConfigPath: string
  dbPath: string
  agentsDir: string
  skillsDir: string
  pluginsDir: string
  brainsDir: string
  workBrainDir: string
  privateBrainDir: string
  stateFilesDir: string
  binDir: string
  vmDir: string
  filesDir: string
  logsDir: string
  providersPath: string
  vaultPath: string
  vaultEncPath: string
}

export interface ResolveMecPathsOptions {
  stateDir?: string
  homeDir?: string
  env?: NodeJS.ProcessEnv
}

export function expandHome(input: string, homeDir: string = homedir()): string {
  if (input === '~') return homeDir
  if (input.startsWith('~/')) return join(homeDir, input.slice(2))
  return input
}

export function resolveStateDir(opts: ResolveMecPathsOptions = {}): string {
  return resolveMecPaths(opts).rootDir
}

export function resolveMecPaths(opts: ResolveMecPathsOptions = {}): MecPaths {
  const home = resolve(opts.homeDir ?? homedir())
  const env = opts.env ?? process.env
  const rawStateDir = opts.stateDir?.trim() || readMecEnv(env, 'MEC_STATE_DIR')?.trim()
  const rootDir = rawStateDir
    ? resolve(expandHome(rawStateDir, home))
    : resolve(home, '.mec')

  const brainsDir = join(rootDir, 'brains')
  return {
    rootDir,
    stateDir: rootDir,
    configPath: join(rootDir, 'config.json'),
    mcpConfigPath: join(rootDir, 'mcp.json'),
    dbPath: join(rootDir, 'super-agent.sqlite'),
    agentsDir: join(rootDir, 'agents'),
    skillsDir: join(rootDir, 'skills'),
    pluginsDir: join(rootDir, 'plugins'),
    brainsDir,
    workBrainDir: join(brainsDir, 'work-brain'),
    privateBrainDir: join(brainsDir, 'private-brain'),
    stateFilesDir: join(rootDir, 'state'),
    binDir: join(rootDir, 'bin'),
    vmDir: join(rootDir, 'vm'),
    filesDir: join(rootDir, 'files'),
    logsDir: join(rootDir, 'logs'),
    providersPath: join(rootDir, 'providers.json'),
    vaultPath: join(rootDir, 'vault.json'),
    vaultEncPath: join(rootDir, 'vault.enc.json'),
  }
}
