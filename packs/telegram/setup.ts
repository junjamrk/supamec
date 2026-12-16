import { Api, password as srp } from 'telegram'
import type { StringSession } from 'telegram/sessions/index.js'
import { z } from 'zod'
import { type ConnectorSetup, ConnectorSetupError, type ConnectorSetupResult, type SecretVault } from '../../core/sdk/index.ts'
import { createTelegramClient, reduceTelegramError, TelegramApiError } from './api.ts'
import { type TelegramInstallation, telegramInstallation, telegramVaultKey } from './manifest.ts'

/** The interactive MTProto login. A fresh client is created per attempt and discarded on failure. */
export interface TelegramLogin {
  sendCode(phone: string): Promise<{ phoneCodeHash: string }>
  signIn(phone: string, phoneCodeHash: string, code: string): Promise<'ok' | 'password'>
  passwordHint(): Promise<string | undefined>
  checkPassword(password: string): Promise<void>
  me(): Promise<{ id: string, label: string }>
  session(): string
  logOut(): Promise<void>
  close(): Promise<void>
}
export type TelegramLoginFactory = (credentials: { apiId: number, apiHash: string, session: string }) => TelegramLogin

export function createTelegramLogin(credentials: { apiId: number, apiHash: string, session: string }): TelegramLogin {
  const client = createTelegramClient(credentials)
  let connected: Promise<unknown> | undefined
  const run = async <T>(work: () => Promise<T>): Promise<T> => {
    try {
      await (connected ??= client.connect())
      return await work()
    } catch (error) { throw reduceTelegramError(error) }
  }
  return {
    sendCode: phone => run(() => client.sendCode({ apiId: credentials.apiId, apiHash: credentials.apiHash }, phone)),
    signIn: (phoneNumber, phoneCodeHash, phoneCode) => run(async () => {
      try {
        const result = await client.invoke(new Api.auth.SignIn({ phoneNumber, phoneCodeHash, phoneCode }))
        if (result instanceof Api.auth.AuthorizationSignUpRequired) throw new TelegramApiError('PHONE_NUMBER_UNOCCUPIED')
        return 'ok' as const
      } catch (error) {
        if (reduceTelegramError(error).code === 'SESSION_PASSWORD_NEEDED') return 'password' as const
        throw error
      }
    }),
    passwordHint: () => run(async () => (await client.invoke(new Api.account.GetPassword())).hint),
    checkPassword: password => run(async () => {
      const state = await client.invoke(new Api.account.GetPassword())
      await client.invoke(new Api.auth.CheckPassword({ password: await srp.computeCheck(state, password) }))
    }),
    me: () => run(async () => {
      const user = await client.getMe()
      const name = [user.firstName, user.lastName].filter(Boolean).join(' ')
      return { id: user.id.toString(), label: user.username ? '@' + user.username : name || user.id.toString() }
    }),
    session: () => (client.session as StringSession).save(),
    logOut: () => run(async () => { await client.invoke(new Api.auth.LogOut()) }),
    async close() { await client.destroy().catch(() => undefined) },
  }
}

export function readTelegramInstallation(vault: Pick<SecretVault, 'getSecret'>): TelegramInstallation | null {
  const raw = vault.getSecret(telegramVaultKey)
  if (!raw) return null
  try { return telegramInstallation.parse(JSON.parse(raw)) } catch { return null }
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
    { name: 'apiId', label: 'api_id', secret: false },
    { name: 'apiHash', label: 'api_hash', secret: true },
    { name: 'phone', label: 'Phone number with country code', secret: false, placeholder: '+44…' },
  ],
  hint: 'Create an application at my.telegram.org → API development tools.',
}
const codeStep: ConnectorSetupResult = {
  state: 'input_required', step: 'code', fields: [{ name: 'code', label: 'Login code', secret: true }],
  hint: 'Telegram sent a login code to your other Telegram apps or by SMS.',
}

const messages: Readonly<Record<string, [ConnectorSetupError['status'], string]>> = {
  API_ID_INVALID: [400, 'Telegram rejected the api_id / api_hash pair.'],
  PHONE_NUMBER_INVALID: [400, 'Telegram rejected the phone number.'],
  PHONE_NUMBER_BANNED: [403, 'This phone number is banned by Telegram.'],
  PHONE_NUMBER_UNOCCUPIED: [400, 'No Telegram account uses this phone number.'],
  PHONE_CODE_INVALID: [401, 'The login code is wrong.'],
  PHONE_CODE_EXPIRED: [409, 'The login code expired. Start again.'],
  PASSWORD_HASH_INVALID: [401, 'The cloud password is wrong.'],
}
function rejected(error: unknown): ConnectorSetupError {
  if (error instanceof ConnectorSetupError) return error
  const reduced = reduceTelegramError(error)
  if (reduced.code === 'FLOOD_WAIT') {
    return new ConnectorSetupError(429, 'Telegram asks to wait ' + (reduced.waitSeconds ?? 60) + ' seconds before retrying.')
  }
  const [status, message] = messages[reduced.code] ?? [502, 'Telegram login failed (' + reduced.code + ').']
  return new ConnectorSetupError(status, message)
}

interface Pending { login: TelegramLogin, apiId: number, apiHash: string, phone: string, hash: string, stage: 'code' | 'password', expires: number }

export function createTelegramSetup(factory: TelegramLoginFactory = createTelegramLogin, now: () => number = Date.now): ConnectorSetup {
  let pending: Pending | undefined
  const discard = async () => {
    const current = pending
    pending = undefined
    await current?.login.close()
  }
  async function finish(state: Pending, vault: SecretVault): Promise<ConnectorSetupResult> {
    const self = await state.login.me()
    const install = telegramInstallation.parse({ apiId: state.apiId, apiHash: state.apiHash, session: state.login.session(),
      userId: self.id, label: self.label })
    vault.setSecret(telegramVaultKey, JSON.stringify(install))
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
      if (pending && now() > pending.expires) await discard()
      const parsed = step.safeParse(input)
      if (!parsed.success) return pending?.stage === 'code' ? codeStep : credentialsStep
      const request = parsed.data
      try {
        switch (request.step) {
          case 'cancel':
            await discard()
            return credentialsStep
          case 'credentials': {
            await discard()
            const login = factory({ apiId: request.apiId, apiHash: request.apiHash, session: '' })
            const state: Pending = { login, apiId: request.apiId, apiHash: request.apiHash, phone: request.phone,
              hash: '', stage: 'code', expires: now() + 10 * 60_000 }
            pending = state
            state.hash = (await login.sendCode(request.phone)).phoneCodeHash
            return codeStep
          }
          case 'code': {
            const state = pending
            if (state?.stage !== 'code') throw new ConnectorSetupError(409, 'Start the Telegram login first.')
            if (await state.login.signIn(state.phone, state.hash, request.code) === 'ok') return await finish(state, ctx.vault)
            state.stage = 'password'
            const hint = await state.login.passwordHint()
            return { state: 'input_required', step: 'password', fields: [{ name: 'password', label: 'Cloud password', secret: true }],
              ...(hint ? { hint: 'Password hint: ' + hint } : {}) }
          }
          case 'password': {
            const state = pending
            if (state?.stage !== 'password') throw new ConnectorSetupError(409, 'No Telegram login is waiting for a password.')
            await state.login.checkPassword(request.password)
            return await finish(state, ctx.vault)
          }
        }
      } catch (error) {
        const failure = rejected(error)
        // A wrong code or password may be retried within the same login. Anything else starts over.
        if (failure.status !== 401) await discard()
        throw failure
      }
    },
    async disconnect(ctx) {
      await discard()
      const install = readTelegramInstallation(ctx.vault)
      ctx.vault.deleteSecret(telegramVaultKey)
      if (!install) return
      // End the session at Telegram as well. The vault copy is already gone if this fails.
      const login = factory(install)
      await login.logOut().catch(() => undefined)
      await login.close()
    },
  }
}
