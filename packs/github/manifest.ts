import { z } from 'zod'
import { defineConnectorManifest } from '../../core/sdk/index.ts'

const githubConfig = z.object({
  repositories: z.array(z.string().regex(/^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/u))
    .describe('Optional owner/repo allowlist. Empty reads everything you are involved in.').optional(),
}).strict()

export const githubConnectorManifest = defineConnectorManifest({
  id: 'github',
  packId: 'github',
  packScope: 'shared',
  sourceIds: ['github-read'],
  name: 'GitHub',
  platform: 'github',
  summary: 'Reads the issues and pull requests you are involved in: comments, reviews, review comments and state changes.',
  access: {
    reads: ['Issues and pull requests you authored, are assigned to, mentioned in or asked to review',
      'Comments, reviews, review comments, labels and state changes on them'],
    writes: [],
    writeGate: 'read_only',
  },
  auth: {
    method: 'cli_or_token',
    steps: [
      { id: 'gh-login', title: 'Sign in with the GitHub CLI',
        detail: 'Run gh auth login. SupaMec reuses gh auth token when no token is stored.', url: 'https://cli.github.com' },
      { id: 'token', title: 'Or provide a token',
        detail: 'A fine-grained or classic token with read access to issues, pull requests and metadata, stored in the vault as github/token or exported as GH_TOKEN.',
        url: 'https://github.com/settings/tokens' },
    ],
    secrets: [{ vaultKey: 'github/token', holds: 'GitHub API token, when you store one instead of using gh' }],
  },
  capabilities: {
    live: 'poll', pollIntervalSec: 60, history: 'range', initialHistoryDays: 90, actions: [],
    nativeThreads: true, edits: true, deletions: false,
  },
  config: githubConfig,
  privacy: {
    stores: ['Issue, pull request, comment and review text with authors and timestamps in the local private archive'],
    location: 'This Mac only',
    deletion: 'Disconnect stops reading and deletes the stored token. A gh CLI login is left to gh auth logout. It also erases every archived message, derived memory, clue and open loop that only this source contributed.',
    network: ['api.github.com with your token'],
  },
  risks: ['Private repository content you can read becomes readable by your local agent and the model provider you configure.'],
})
