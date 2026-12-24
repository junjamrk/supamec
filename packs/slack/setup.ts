import { z } from 'zod'
import { type ConnectorSetup, ConnectorSetupError, type ConnectorSetupResult, type SecretVault } from '../../core/sdk/index.ts'
import { createSlackApi, type SlackApi, SlackApiError, slackCall, type SlackRecord } from './api.ts'
import {
  slackAppCreationUrl, slackAppManifest, type SlackInstallation, slackInstallation, slackReadScopes, slackVaultKey,
} from './manifest.ts'
import { str } from './normalize.ts'

export type SlackApiFactory = (tokens: { userToken: string, appToken: string }) => SlackApi

export function readSlackInstallation(vault: Pick<SecretVault, 'getSecret'>): SlackInstallation | null {
  let raw: string | null
  try { raw = vault.getSecret(slackVaultKey) }
  catch { throw new ConnectorSetupError(503, 'Slack credentials unavailable.') }
  if (!raw) return null
  try { return slackInstallation.parse(JSON.parse(raw)) } catch { return null }
}

export function grantedScopes(auth: SlackRecord) {
  const meta = auth.response_metadata
  if (!meta || typeof meta !== 'object' || !('scopes' in meta)) return
  return slackInstallation.shape.scopes.safeParse(meta.scopes).data
}

const tokens = z.object({
  step: z.literal('tokens').optional(), userToken: z.string().trim().min(1), appToken: z.string().trim().min(1),
}).strict()

const oauthInstall = z.object({
  step: z.literal('tokens').optional(),
  oauthAccessToken: z.string().trim().min(1).optional(),
  appToken: z.string().trim().min(1).optional(),
}).strict()

function readVaultOAuthUserToken(vault: Pick<SecretVault, 'getSecret'>): string | null {
  try {
    const raw = vault.getSecret('oauth/slack.user')
    if (!raw) return null
    const parsed = JSON.parse(raw) as { accessToken?: string }
    return typeof parsed.accessToken === 'string' && parsed.accessToken.trim() ? parsed.accessToken.trim() : null
  } catch {
    return null
  }
}

const tokenStep: ConnectorSetupResult = {
  state: 'input_required', step: 'tokens',
  fields: [
    { name: 'appToken', label: 'App-level token (xapp-…)', secret: true, placeholder: 'xapp-' },
    { name: 'userToken', label: 'User OAuth token (xoxp-…)', secret: true, placeholder: 'xoxp-' },
  ],
  hint: 'Create the app from the attached manifest, add an app-level token with connections:write, then install it. Remove chat:write for read-only access.',
  artifact: { name: 'slack-app-manifest.json', mediaType: 'application/json',
    content: JSON.stringify(slackAppManifest({ writes: true }), null, 2), url: slackAppCreationUrl({ writes: true }) },
}

const account = (install: SlackInstallation) => ({ id: install.teamId + '/' + install.userId,
  label: install.userName + ' @ ' + install.teamName })

export function createSlackSetup(api: SlackApiFactory = createSlackApi): ConnectorSetup {
  async function authorize(
    { userToken, appToken }: z.infer<typeof tokens>, ctx: Parameters<ConnectorSetup['submit']>[1], saved?: SlackInstallation,
  ): Promise<ConnectorSetupResult> {
    if (!/^xoxp-[A-Za-z0-9-]+$/u.test(userToken)) throw new ConnectorSetupError(400, 'The user token must start with xoxp-.')
    if (!/^xapp-[A-Za-z0-9-]+$/u.test(appToken)) throw new ConnectorSetupError(400, 'The app-level token must start with xapp-.')
    let client: SlackApi
    try { client = api({ userToken, appToken }) } catch { throw new ConnectorSetupError(502, 'Slack client unavailable.') }
    const auth = await slackCall(client, 'auth.test').catch((error: unknown) => {
      throw error instanceof SlackApiError && error.code === 'ratelimited'
        ? new ConnectorSetupError(429, 'Slack is rate limiting this app. Try again in a minute.')
        : new ConnectorSetupError(401, 'Slack rejected the user token.')
    })
    const teamId = str(auth.team_id), userId = str(auth.user_id)
    if (saved && (saved.teamId !== teamId || saved.userId !== userId)) {
      throw new ConnectorSetupError(409, 'The saved Slack account changed.')
    }
    const scopes = grantedScopes(auth) ?? []
    const missing = slackReadScopes.filter(scope => !scopes.includes(scope))
    if (!teamId || !userId || userId === 'USLACKBOT' || auth.bot_id || auth.is_bot === true) {
      throw new ConnectorSetupError(401, 'The token is not a Slack user token.')
    }
    if (missing.length) throw new ConnectorSetupError(403, 'The app is missing user scopes: ' + missing.join(', '))
    const install = slackInstallation.safeParse({ teamId, teamName: str(auth.team) ?? teamId, userId,
      userName: str(auth.user) ?? userId, userToken, appToken, scopes })
    if (!install.success) {
      throw new ConnectorSetupError(401, 'Invalid Slack account.')
    }
    await slackCall(client, 'apps.connections.open', {}, 'app').catch((error: unknown) => {
      if (error instanceof SlackApiError && error.code === 'ratelimited') {
        throw new ConnectorSetupError(429, 'Slack is rate limiting this app. Try again in a minute.')
      }
      throw new ConnectorSetupError(401, 'Slack rejected the app-level token. It needs the connections:write scope and Socket Mode enabled.')
    })
    if (ctx.signal?.aborted) throw new ConnectorSetupError(409, 'Slack setup cancelled.')
    if (saved) {
      const current = readSlackInstallation(ctx.vault)
      if (current?.userToken !== saved.userToken || current.appToken !== saved.appToken) {
        throw new ConnectorSetupError(409, 'Slack credentials changed.')
      }
    }
    try { ctx.vault.setSecret(slackVaultKey, JSON.stringify(install.data)) }
    catch { throw new ConnectorSetupError(503, 'Could not save the Slack connection.') }
    return { state: 'connected', account: account(install.data) }
  }

  return {
    connectorId: 'slack',
    account(vault) {
      const install = readSlackInstallation(vault)
      return install ? account(install) : null
    },
    async submit(input, ctx) {
      const parsed = tokens.safeParse(input)
      if (parsed.success) return authorize(parsed.data, ctx)
      // F8 (#19): Complete OAuth2 PKCE installation using the explicit xoxp- user token + appToken.
      const oauthParsed = oauthInstall.safeParse(input)
      if (oauthParsed.success) {
        const hasOAuthInput = Boolean(oauthParsed.data.oauthAccessToken || oauthParsed.data.appToken)
        const savedOAuthToken = readVaultOAuthUserToken(ctx.vault)
        const userToken = oauthParsed.data.oauthAccessToken ?? (hasOAuthInput ? savedOAuthToken : null)
        const appToken = oauthParsed.data.appToken ?? readSlackInstallation(ctx.vault)?.appToken
        if (userToken && !/^xoxp-[A-Za-z0-9-]+$/u.test(userToken)) {
          throw new ConnectorSetupError(400, 'Slack OAuth returned a non-user token; a user token (xoxp-) is required.')
        }
        if (userToken && appToken) {
          return authorize({ userToken, appToken }, ctx)
        }
        if (userToken && !appToken) {
          return {
            state: 'input_required',
            step: 'tokens',
            fields: [
              { name: 'appToken', label: 'App-level token (xapp-…)', secret: true, placeholder: 'xapp-' },
            ],
            hint: 'OAuth user token saved securely in Vault. Provide your Slack App-level token (xapp-…) with connections:write to activate Socket Mode.',
          }
        }
      }
      const command = z.object({ step: z.literal('restore').optional() }).strict().safeParse(input)
      const saved = command.success && readSlackInstallation(ctx.vault)
      if (!saved) return tokenStep
      if (command.data.step !== 'restore') {
        return { state: 'input_required', step: 'restore', fields: [], hint: account(saved).label }
      }
      try { return await authorize(saved, ctx, saved) }
      catch (error) {
        if (error instanceof ConnectorSetupError && [400, 401, 403].includes(error.status)) return tokenStep
        throw error
      }
    },
    async disconnect(ctx) {
      const install = readSlackInstallation(ctx.vault)
      try { ctx.vault.deleteSecret(slackVaultKey) }
      catch { throw new ConnectorSetupError(503, 'Could not remove the Slack connection.') }
      // Invalidate the user token at Slack too. The vault copy is already gone if this fails.
      if (install) {
        const { userToken, appToken } = install
        try { await slackCall(api({ userToken, appToken }), 'auth.revoke') } catch { /* Local disconnect is final. */ }
      }
    },
  }
}
