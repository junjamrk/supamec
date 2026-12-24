import { defineSource, type SourceAdapter } from '../../core/sdk/index.ts'
import { GitHubReadConnector } from './connector.ts'
import { buildGitHubSourceDeclaration } from './declarative.ts'
import { createGitHubRest, resolveGitHubToken, type GitHubRest } from './rest.ts'
import { createGitHubSetup, readGitHubSetupConfig } from './setup.ts'

export function createGitHubSource(rest?: GitHubRest, opts: { localOnly?: boolean } = {}): SourceAdapter {
  const setup = createGitHubSetup(rest ? () => rest.get('/user') : undefined)
  const localOnly = Boolean(opts.localOnly)
  return defineSource({
    id: 'github.user', platform: 'github', connectorId: 'github-read', name: 'GitHub', identity: 'owner',
    capabilities: { history: true, realtime: false, send: false, media: false },
    risk: { level: 'low', note: 'Reads your issues, pull requests, review comments and timelines.' },
    trusted: true,
    localOnly,
    declaration: buildGitHubSourceDeclaration({ localOnly, trusted: true }),
    setup,
    connect({ clock, vault, config }) {
      if (config?.enabled === false) throw new Error('GitHub source is disabled')
      const savedCfg = readGitHubSetupConfig(vault)
      // The read connector treats [] as unrestricted. Only an absent selection can mean that here.
      const repositories = config?.repositories ?? savedCfg.repositories
      if (repositories !== undefined && (!Array.isArray(repositories) || !repositories.length || repositories.some(r => typeof r !== 'string'))) {
        throw new Error('Invalid GitHub repository selection')
      }
      const effectiveLocalOnly = typeof config?.localOnly === 'boolean'
        ? config.localOnly
        : (typeof savedCfg.localOnly === 'boolean' ? savedCfg.localOnly : localOnly)
      const account = setup.account(vault)
      if (!account) throw new Error('GitHub account is unavailable')
      return new GitHubReadConnector({
        clock, repositories, login: account.id, localOnly: effectiveLocalOnly,
        rest: rest ?? createGitHubRest({ token: () => resolveGitHubToken(vault) }),
      })
    },
  })
}
