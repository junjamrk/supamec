import { z } from 'zod'
import { ConnectorSetupError, type ConnectorSetup, type SecretVault } from '../../core/sdk/index.ts'
import { createGitHubRest, GitHubAuthError, GitHubRateLimited, resolveGitHubToken } from './rest.ts'

const key = 'github/account'
export const GITHUB_CONFIG_VAULT_KEY = 'github/config'
const account = z.object({ id: z.string().min(1).max(100), label: z.string().min(1).max(128) }).strict()
const repoName = z.string().trim().regex(/^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/u)
const submission = z.object({
  step: z.literal('connect').optional(),
  token: z.string().trim().max(4096).optional(),
  repositories: z.union([z.string().max(4096), z.array(repoName).max(128)]).optional(),
  localOnly: z.union([z.boolean(), z.enum(['true', 'false'])]).optional(),
}).strict()
type Verify = (vault: SecretVault, token?: string) => Promise<unknown>
const verify: Verify = (vault, token) =>
  createGitHubRest({ token: () => token || resolveGitHubToken(vault) }).get('/user')

function parseRepositoriesInput(raw: string | readonly string[] | undefined): string[] | undefined {
  if (raw === undefined) return undefined
  const list: string[] = Array.isArray(raw)
    ? [...raw]
    : (raw as string).split(/[\s,]+/u).map((s: string) => s.trim()).filter(Boolean)
  if (list.length === 0) return undefined
  const validated: string[] = []
  for (const item of list) {
    const parsed = repoName.safeParse(item)
    if (!parsed.success) throw new ConnectorSetupError(400, `Invalid GitHub repository: ${item}`)
    validated.push(parsed.data)
  }
  return [...new Set(validated)]
}

export function readGitHubSetupConfig(vault: Pick<SecretVault, 'getSecret'>): { repositories?: string[]; localOnly?: boolean } {
  const raw = vault.getSecret(GITHUB_CONFIG_VAULT_KEY)
  if (!raw) return {}
  try {
    const parsed = JSON.parse(raw) as { repositories?: unknown; localOnly?: unknown }
    return {
      ...(Array.isArray(parsed.repositories) && parsed.repositories.every(r => typeof r === 'string')
        ? { repositories: parsed.repositories as string[] }
        : {}),
      ...(typeof parsed.localOnly === 'boolean' ? { localOnly: parsed.localOnly } : {}),
    }
  } catch { return {} }
}

export function createGitHubSetup(identify: Verify = verify): ConnectorSetup {
  return {
    connectorId: 'github',
    account(vault) {
      const raw = vault.getSecret(key)
      if (!raw) return null
      try { return account.parse(JSON.parse(raw)) } catch { return null }
    },
    async submit(input, { vault, signal }) {
      const isEmptyObject = input && typeof input === 'object' && !Array.isArray(input) && Object.keys(input).length === 0
      const form = !isEmptyObject ? submission.safeParse(input) : { success: false as const }
      if (!form.success) return {
        state: 'input_required', step: 'connect',
        fields: [
          { name: 'token', label: 'GitHub token', secret: true },
          { name: 'repositories', label: '只看这些仓库（可不填）', secret: false, placeholder: 'owner/repo1, owner/repo2' },
          { name: 'localOnly', label: '内容能不能交给云端的智能体', secret: false, options: [
            { value: 'false', label: '可以' }, { value: 'true', label: '不可以，只在本机处理' },
          ] },
        ],
        hint: 'Leave blank to use an existing GitHub CLI or configured token.',
      }
      const token = form.data.token
      const repositories = parseRepositoriesInput(form.data.repositories)
      const localOnly = typeof form.data.localOnly === 'boolean'
        ? form.data.localOnly
        : form.data.localOnly === 'true' ? true : form.data.localOnly === 'false' ? false : undefined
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
      if (repositories !== undefined || localOnly !== undefined) {
        vault.setSecret(GITHUB_CONFIG_VAULT_KEY, JSON.stringify({
          ...(repositories !== undefined ? { repositories } : {}),
          ...(localOnly !== undefined ? { localOnly } : {}),
        }))
      }
      vault.setSecret(key, JSON.stringify(connected))
      return { state: 'connected', account: connected }
    },
    async disconnect({ vault }) {
      vault.deleteSecret(key)
      vault.deleteSecret('github/token')
      vault.deleteSecret(GITHUB_CONFIG_VAULT_KEY)
    },
  }
}
