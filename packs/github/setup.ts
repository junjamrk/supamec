import { z } from 'zod'
import { ConnectorSetupError, type ConnectorSetup, type SecretVault } from '../../core/sdk/index.ts'
import { createGitHubRest, GitHubAuthError, GitHubRateLimited, resolveGitHubToken } from './rest.ts'

const key = 'github/account'
const account = z.object({ id: z.string().min(1).max(100), label: z.string().min(1).max(128) }).strict()
const submission = z.object({
  step: z.literal('connect'), token: z.string().trim().max(4096).optional(),
}).strict()
type Verify = (vault: SecretVault, token?: string) => Promise<unknown>
const verify: Verify = (vault, token) =>
  createGitHubRest({ token: () => token || resolveGitHubToken(vault) }).get('/user')

export function createGitHubSetup(identify: Verify = verify): ConnectorSetup {
  return {
    connectorId: 'github',
    account(vault) {
      const raw = vault.getSecret(key)
      if (!raw) return null
      try { return account.parse(JSON.parse(raw)) } catch { return null }
    },
    async submit(input, { vault, signal }) {
      const form = submission.safeParse(input)
      if (!form.success) return {
        state: 'input_required', step: 'connect',
        fields: [{ name: 'token', label: 'GitHub token', secret: true }],
        hint: 'Leave blank to use an existing GitHub CLI or configured token.',
      }
      const token = form.data.token
      const result = await identify(vault, token).catch((error: unknown) => {
        if (error instanceof GitHubAuthError) throw new ConnectorSetupError(401, 'GitHub sign-in failed')
        if (error instanceof GitHubRateLimited) throw new ConnectorSetupError(429, 'GitHub rate limit reached')
        throw new ConnectorSetupError(502, 'Cannot verify the GitHub account')
      })
      const user = z.object({ login: z.string().regex(/^[a-zA-Z0-9_-]{1,100}$/u) }).safeParse(result)
      if (!user.success) throw new ConnectorSetupError(502, 'Invalid GitHub user')
      signal?.throwIfAborted()
      const id = user.data.login.toLowerCase()
      if (this.account(vault) && this.account(vault)?.id !== id) {
        throw new ConnectorSetupError(409, 'Disconnect the previous GitHub account first')
      }
      const connected = { id, label: 'GitHub · @' + user.data.login }
      if (token) vault.setSecret('github/token', token)
      vault.setSecret(key, JSON.stringify(connected))
      return { state: 'connected', account: connected }
    },
    async disconnect({ vault }) {
      vault.deleteSecret(key)
      vault.deleteSecret('github/token')
    },
  }
}
