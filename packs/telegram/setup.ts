import { z } from 'zod'
import { type ConnectorSetup, ConnectorSetupError, type ConnectorSetupResult, type SecretVault } from '../../core/sdk/index.ts'
import { reduceTelegramError, TelegramApiError, type TelegramAccount, type TelegramCredentials } from './api.ts'
import { type TelegramInstallation, telegramInstallation, telegramVaultKey } from './manifest.ts'
import { createTelegramLogin } from './mtcute.ts'

export interface TelegramLogin {
  sendCode(phone: string): Promise<{ phoneCodeHash: string } | 'ok' | 'password'>
  signIn(phone: string, phoneCodeHash: string, code: string): Promise<'ok' | 'password'>
  checkPassword(password: string): Promise<void>
  me(): Promise<TelegramAccount>
  session(): string | Promise<string>
  logOut(): Promise<void>
  close(): Promise<void>
}
export type TelegramLoginFactory = (credentials: TelegramCredentials) => TelegramLogin

export function readTelegramInstallation(vault: Pick<SecretVault, 'getSecret' | 'deleteSecret'>): TelegramInstallation | null {
  try {
    const raw = vault.getSecret(telegramVaultKey)
    if (raw === null) return null
    try { return telegramInstallation.parse(JSON.parse(raw)) } catch {
      if (vault.getSecret(telegramVaultKey) === raw) vault.deleteSecret(telegramVaultKey)
      return null
    }
  } catch { throw new ConnectorSetupError(503, 'Telegram session storage is unavailable.') }
}

const step = z.discriminatedUnion('step', [
  z.object({ step: z.literal('credentials'), apiId: z.coerce.number().int().positive(),
    apiHash: z.string().trim().regex(/^[a-f0-9]{32}$/u), phone: z.string().trim().regex(/^\+[1-9]\d{6,14}$/u) }).strict(),
  z.object({ step: z.literal('code'), code: z.string().trim().regex(/^\d{4,8}$/u) }).strict(),
  z.object({ step: z.literal('password'), password: z.string().min(1).max(256) }).strict(),
  z.object({ step: z.literal('cancel') }).strict(),
])

const credentialsStep: ConnectorSetupResult = {
  state: 'input_required', step: 'credentials',
  fields: [
    { name: 'apiId', label: 'api_id', secret: true },
    { name: 'apiHash', label: 'api_hash', secret: true },
    { name: 'phone', label: 'Phone number with country code', secret: true, placeholder: '+44…' },
  ],
  hint: 'Connect or reconnect your account with API credentials from my.telegram.org → API development tools.',
}
const codeStep: ConnectorSetupResult = {
  state: 'input_required', step: 'code', fields: [{ name: 'code', label: 'Login code', secret: true }],
  hint: 'Telegram sent a login code to your other Telegram apps or by SMS.',
}

const messages: Readonly<Record<string, [ConnectorSetupError['status'], string]>> = {
  LOGIN_EXPIRED: [409, 'Start the Telegram login first.'],
  MTCUTE_UNAVAILABLE: [503, 'The optional @mtcute/node package is unavailable on this host.'],
  API_ID_INVALID: [400, 'Telegram rejected the api_id / api_hash pair.'],
  PHONE_NUMBER_INVALID: [400, 'Telegram rejected the phone number.'],
  PHONE_NUMBER_BANNED: [403, 'This phone number is banned by Telegram.'],
  PHONE_NUMBER_UNOCCUPIED: [400, 'No Telegram account uses this phone number.'],
  PHONE_CODE_INVALID: [401, 'The login code is wrong.'],
  PHONE_CODE_EXPIRED: [409, 'The login code expired. Start again.'],
  PASSWORD_HASH_INVALID: [401, 'The cloud password is wrong.'],
}
function rejected(error: unknown): ConnectorSetupError {
  const reduced = reduceTelegramError(error)
  if (reduced.code === 'FLOOD_WAIT') {
    return new ConnectorSetupError(429, 'Telegram asks to wait ' + reduced.waitSeconds + ' seconds before retrying.')
  }
  const [status, message] = messages[reduced.code] ?? [502, 'Telegram login failed.']
  return new ConnectorSetupError(status, message)
}

const passwordStep: ConnectorSetupResult = {
  state: 'input_required', step: 'password', fields: [{ name: 'password', label: 'Cloud password', secret: true }],
}
type Pending = {
  login: TelegramLogin, apiId: number, apiHash: string, expires: number, vault: SecretVault,
  challenge: { stage: 'starting' | 'password' } | { stage: 'code', phone: string, hash: string },
}

export function createTelegramSetup(factory: TelegramLoginFactory = createTelegramLogin, now: () => number = Date.now): ConnectorSetup {
  let pending: Pending | undefined
  let busy = false
  let expiry: NodeJS.Timeout | undefined
  async function discard() {
    clearTimeout(expiry)
    const current = pending
    pending = undefined
    await current?.login.close().catch(() => undefined)
  }
  async function finish(state: Pending): Promise<ConnectorSetupResult> {
    const self = await state.login.me()
    const session = await state.login.session()
    if (self.bot || pending !== state || now() >= state.expires) throw new Error('Invalid Telegram login')
    const install = telegramInstallation.parse({
      format: 'mtcute', apiId: state.apiId, apiHash: state.apiHash, session, userId: self.id, label: self.label,
    })
    state.vault.setSecret(telegramVaultKey, JSON.stringify(install))
    await discard()
    return { state: 'connected', account: { id: install.userId, label: install.label } }
  }
  return {
    connectorId: 'telegram',
    account(vault) {
      const install = readTelegramInstallation(vault)
      return install ? { id: install.userId, label: install.label } : null
    },
    async submit(input, ctx) {
      if (busy) throw new ConnectorSetupError(409, 'Telegram login is in progress.')
      busy = true
      try {
        if (pending && (now() >= pending.expires || pending.vault !== ctx.vault)) await discard()
        const parsed = step.safeParse(input)
        if (!parsed.success) {
          return pending?.challenge.stage === 'code' ? codeStep : pending ? passwordStep : credentialsStep
        }
        const request = parsed.data
        if (request.step === 'cancel') {
          await discard()
          return credentialsStep
        }
        if (request.step === 'credentials') {
          await discard()
          const { apiId, apiHash, phone } = request
          const login = factory({ apiId, apiHash, session: '' })
          const state: Pending = { login, apiId, apiHash, expires: now() + 600_000, vault: ctx.vault, challenge: { stage: 'starting' } }
          pending = state
          expiry = setTimeout(() => { if (pending === state) void discard() }, 600_000).unref()
          const sent = await login.sendCode(phone)
          if (sent === 'ok') return await finish(state)
          if (sent === 'password') {
            state.challenge = { stage: 'password' }
            return passwordStep
          }
          state.challenge = { stage: 'code', phone, hash: sent.phoneCodeHash }
          return codeStep
        }
        const state = pending
        if (request.step === 'code' && state?.challenge.stage === 'code') {
          const { phone, hash } = state.challenge
          if (await state.login.signIn(phone, hash, request.code) === 'ok') return await finish(state)
          state.challenge = { stage: 'password' }
          return passwordStep
        }
        if (request.step === 'password' && state?.challenge.stage === 'password') {
          await state.login.checkPassword(request.password)
          return await finish(state)
        }
        throw new TelegramApiError('LOGIN_EXPIRED')
      } catch (error) {
        if (pending && reduceTelegramError(error).code === 'SESSION_PASSWORD_NEEDED') {
          pending.challenge = { stage: 'password' }
          return passwordStep
        }
        const failure = rejected(error)
        if (failure.status !== 401) await discard()
        throw failure
      } finally { busy = false }
    },
    async disconnect(ctx) {
      await discard()
      const install = readTelegramInstallation(ctx.vault)
      if (!install) return
      try { ctx.vault.deleteSecret(telegramVaultKey) } catch {
        throw new ConnectorSetupError(503, 'Telegram session storage is unavailable.')
      }
      try {
        const login = factory(install)
        try { await login.logOut() } finally { await login.close() }
      } catch { /* Local access is already revoked. */ }
    },
  }
}
