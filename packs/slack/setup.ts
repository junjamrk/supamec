import { z } from 'zod'
import { type ConnectorSetup, ConnectorSetupError, type ConnectorSetupResult, type SecretVault } from '../../core/sdk/index.ts'
import { createSlackApi, type SlackApi, SlackApiError } from './api.ts'
import {
  slackAppCreationUrl, slackAppManifest, type SlackInstallation, slackInstallation, slackReadScopes, slackVaultKey,
} from './manifest.ts'
import { str } from './normalize.ts'

export type SlackApiFactory = (tokens: { userToken: string, appToken: string }) => SlackApi

export function readSlackInstallation(vault: Pick<SecretVault, 'getSecret'>): SlackInstallation | null {
  const raw = vault.getSecret(slackVaultKey)
  if (!raw) return null
  try { return slackInstallation.parse(JSON.parse(raw)) } catch { return null }
}

/** The setup UI echoes the step it answers, as multi-step flows need; Slack has one step. */
const tokens = z.object({
  step: z.literal('tokens').optional(), userToken: z.string().trim().min(1), appToken: z.string().trim().min(1),
}).strict()

const tokenStep: ConnectorSetupResult = {
  state: 'input_required', step: 'tokens',
  fields: [
    { name: 'appToken', label: 'App-level token (xapp-…)', secret: true, placeholder: 'xapp-' },
    { name: 'userToken', label: 'User OAuth token (xoxp-…)', secret: true, placeholder: 'xoxp-' },
  ],
  hint: 'Create the app from the attached manifest, add an app-level token with connections:write, then install it to your workspace.',
  artifact: { name: 'slack-app-manifest.json', mediaType: 'application/json',
    content: JSON.stringify(slackAppManifest({ writes: false }), null, 2), url: slackAppCreationUrl({ writes: false }) },
}

const account = (install: SlackInstallation) => ({ id: install.teamId + '/' + install.userId,
  label: install.userName + ' @ ' + install.teamName })

export function createSlackSetup(api: SlackApiFactory = createSlackApi): ConnectorSetup {
  return {
    connectorId: 'slack',
    account(vault) {
      const install = readSlackInstallation(vault)
      return install ? account(install) : null
    },
    async submit(input, ctx) {
      const parsed = tokens.safeParse(input)
      if (!parsed.success) return tokenStep
      const { userToken, appToken } = parsed.data
      if (!/^xoxp-[A-Za-z0-9-]+$/u.test(userToken)) throw new ConnectorSetupError(400, 'The user token must start with xoxp-.')
      if (!/^xapp-[A-Za-z0-9-]+$/u.test(appToken)) throw new ConnectorSetupError(400, 'The app-level token must start with xapp-.')
      const client = api({ userToken, appToken })
      const auth = await client.call('auth.test').catch((error: unknown) => {
        throw error instanceof SlackApiError && error.code === 'ratelimited'
          ? new ConnectorSetupError(429, 'Slack is rate limiting this app. Try again in a minute.')
          : new ConnectorSetupError(401, 'Slack rejected the user token.')
      })
      const teamId = str(auth.team_id), userId = str(auth.user_id)
      const meta = auth.response_metadata && typeof auth.response_metadata === 'object'
        ? auth.response_metadata as { scopes?: unknown } : {}
      const scopes = Array.isArray(meta.scopes) ? meta.scopes.filter((s): s is string => typeof s === 'string') : []
      const missing = slackReadScopes.filter(scope => !scopes.includes(scope))
      if (!teamId || !userId) throw new ConnectorSetupError(401, 'The token is not a Slack user token.')
      if (missing.length) throw new ConnectorSetupError(403, 'The app is missing user scopes: ' + missing.join(', '))
      await client.call('apps.connections.open', {}, 'app').catch(() => {
        throw new ConnectorSetupError(401, 'Slack rejected the app-level token. It needs the connections:write scope and Socket Mode enabled.')
      })
      const install = slackInstallation.parse({ teamId, teamName: str(auth.team) ?? teamId, userId,
        userName: str(auth.user) ?? userId, userToken, appToken, scopes })
      ctx.vault.setSecret(slackVaultKey, JSON.stringify(install))
      return { state: 'connected', account: account(install) }
    },
    async disconnect(ctx) {
      const install = readSlackInstallation(ctx.vault)
      ctx.vault.deleteSecret(slackVaultKey)
      // Invalidate the user token at Slack too. The vault copy is already gone if this fails.
      if (install) await api(install).call('auth.revoke').catch(() => undefined)
    },
  }
}
