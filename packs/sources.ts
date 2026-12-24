import { createRequire } from 'node:module'
import type { ComputerProvider } from '../core/sdk/computer.ts'
import type { SecretVault, SourceAdapter } from '../core/sdk/index.ts'
import type { LocalComputerUse } from './local-im/index.ts'

const local = createRequire(import.meta.url)

export interface DesktopHost {
  provider: ComputerProvider
  allowed: (appId: string) => boolean
  vault: SecretVault
  mappings: Record<string, unknown>
  journal: {
    get(key: string): string | null
    putIfAbsent(key: string, value: string): boolean
  }
}

export function createSourceAdapters(computerUse?: LocalComputerUse, desktopHost?: DesktopHost): readonly SourceAdapter[] {
  const { createGitHubSource } = local('./github/source.ts') as typeof import('./github/source.ts')
  const { createLocalSources } = local('./local-im/index.ts') as typeof import('./local-im/index.ts')
  const { createSlackSource } = local('./slack/index.ts') as typeof import('./slack/index.ts')
  const { createTelegramSource } = local('./telegram/index.ts') as typeof import('./telegram/index.ts')
  const office = local('./office-sources/index.ts') as typeof import('./office-sources/index.ts')
  return [
    createGitHubSource(), createSlackSource(), createTelegramSource(),
    office.createLarkCliSource(), office.createLarkAgentSource(), office.createDingTalkSource(),
    office.createCalendarSource(), office.createMailSource(),
    ...createLocalSources({ fetch, computerUse, desktopHost }),
  ]
}
