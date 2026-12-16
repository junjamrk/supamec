import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { isOptionalMessagingPack } from './optional-messaging.ts'
import type { ConnectorManifest, ReadSlots, ScenarioPack, ScenarioPackRegistry } from '../core/sdk/index.ts'
import { codingPack, createCodingPack } from './coding/index.ts'
import { feishuConnectorManifest } from './feishu/manifest.ts'
import { githubConnectorManifest } from './github/manifest.ts'
import { createGitHubPack, githubPack } from './github/index.ts'
import { createPersonalOpsPack, personalOpsPack } from './personal-ops/index.ts'
import { createResearchPack, researchPack } from './research/index.ts'
import { slackConnectorManifest } from './slack/manifest.ts'
import { telegramConnectorManifest } from './telegram/manifest.ts'
import { createVoicePack, voicePack } from './voice/index.ts'

export const STANDALONE_DEFAULT_PACKS: readonly string[] = ['coding', 'research', 'github']
/** Voice is frozen (docs/FROZEN.md): still built in and enabled by listing it in `packs.enabled`, but off by default. */
export const DEFAULT_ENABLED_PACKS: readonly string[] = STANDALONE_DEFAULT_PACKS

// The host catalog is synchronous. Node 24 loads these ESM extensions only on
// request, so listing the built-in IDs never initializes messaging adapters.
const requireFromHere = createRequire(import.meta.url)
const feishu = () => requireFromHere('./feishu/index.ts') as typeof import('./feishu/index.ts')
const ingress = () => requireFromHere('./im-ingress/index.ts') as typeof import('./im-ingress/index.ts')
const slack = () => requireFromHere('./slack/index.ts') as typeof import('./slack/index.ts')
const telegram = () => requireFromHere('./telegram/index.ts') as typeof import('./telegram/index.ts')
export { selectConfiguredPacks } from './optional-messaging.ts'

export const BUILTIN_PACKS: Readonly<Record<string, ScenarioPack>> = {
  get 'im-ingress'() { return ingress().imIngressPack },
  coding: codingPack,
  research: researchPack,
  github: githubPack,
  voice: voicePack,
  'personal-ops': personalOpsPack,
  get feishu() { return feishu().feishuPack },
  get slack() { return slack().slackPack },
  get telegram() { return telegram().telegramPack },
}

const BUILTIN_PACK_FACTORIES: Readonly<Record<string, (cfg?: Record<string, unknown>) => ScenarioPack>> = {
  'im-ingress': cfg => ingress().createImIngressPack(cfg),
  coding: (cfg) => createCodingPack(cfg as never),
  research: (cfg) => createResearchPack(cfg as never),
  github: (cfg) => createGitHubPack(cfg as never),
  voice: (cfg) => createVoicePack(cfg as never),
  'personal-ops': (cfg) => createPersonalOpsPack(cfg as never),
  feishu: (cfg) => feishu().createFeishuPack(cfg),
  slack: () => slack().createSlackPack(),
  telegram: () => telegram().createTelegramPack(),
}

/** Marketplace listings. Pure data: listing never loads a messaging adapter. */
export const BUILTIN_CONNECTOR_MANIFESTS: readonly ConnectorManifest[] = Object.freeze([
  slackConnectorManifest, telegramConnectorManifest, feishuConnectorManifest, githubConnectorManifest,
])

export function createBuiltinPack(id: string, config?: Record<string, unknown>, readSlots?: ReadSlots): ScenarioPack | null {
  if (!Object.hasOwn(BUILTIN_PACK_FACTORIES, id)) return null
  const options = readSlots && id === 'feishu' ? { ...config, readSlots } : config
  return BUILTIN_PACK_FACTORIES[id]!(options)
}

const OPTIONAL_DETECTED_PACKS: readonly ScenarioPack[] = [
  personalOpsPack,
]

function defaultBinaryProber(bin: string, env: NodeJS.ProcessEnv = process.env): string | null {
  try {
    const out = execFileSync('which', [bin], {
      encoding: 'utf8',
      env,
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 2_000,
    }).trim()
    return out || null
  } catch {
    return null
  }
}

export interface AutoEnablePacksOptions {
  enabledPackIds?: readonly string[]
  savedChoices?: ReadonlyMap<string, boolean>
  binaryProber?: (bin: string) => string | null
  env?: NodeJS.ProcessEnv
  candidatePacks?: readonly ScenarioPack[]
  packConfigs?: Readonly<Record<string, Record<string, unknown>>>
}

/**
 * Probes configured optional packs,
 * registers any detected packs into `registry`, and returns the updated enabled pack ID list.
 */
export function autoEnableDetectedPacks(
  registry: ScenarioPackRegistry,
  opts: AutoEnablePacksOptions = {},
): string[] {
  const prober = opts.binaryProber ?? ((bin: string) => defaultBinaryProber(bin, opts.env ?? process.env))
  const enabled = new Set<string>(opts.enabledPackIds ?? DEFAULT_ENABLED_PACKS)
  const candidates = opts.candidatePacks ?? OPTIONAL_DETECTED_PACKS

  for (const pack of candidates) {
    if (isOptionalMessagingPack(pack.id) || opts.savedChoices?.get(pack.id) === false) continue
    const probes = pack.cliProbes ?? []
    if (probes.length === 0) continue
    const detected = probes.some(probe => Boolean(prober(probe.bin)))
    if (detected) {
      enabled.add(pack.id)
      if (!registry.get(pack.id)) {
        registry.register(opts.candidatePacks ? pack : registry.loadBuiltin(pack.id, opts.packConfigs?.[pack.id]) ?? pack)
      }
    }
  }

  return [...enabled]
}

export {
  codingPack,
  createPersonalOpsPack,
  githubPack,
  personalOpsPack,
  researchPack,
  voicePack,
}
