import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import {
  ConnectorSetupError, type ConnectorSetup, type ConnectorSetupResult, type SecretVault,
} from '../../core/sdk/index.ts'
import { endpoint, nativeId, scopeSchema, type Command, type Endpoint, type Result, type Scope, type SourceId } from './protocol.ts'

const http = z.object({ source: z.enum(['wechat.reader', 'wechat.pad', 'wecom.reader']), endpoint }).strict()
const desktop = z.object({ source: z.enum(['wechat.desktop', 'wecom.desktop']), readerKey: z.string().uuid() }).strict()
const stored = z.object({
  backend: z.discriminatedUnion('source', [http, desktop]), scope: scopeSchema, key: z.string().uuid(),
}).strict()
export type Backend = z.infer<typeof stored>['backend']
export type Installation = z.infer<typeof stored>
export type Exchange = <C extends Command>(backend: Backend, command: C, signal?: AbortSignal) => Promise<Result<C['op']>>

export const connectorId = (id: SourceId) => id.replace('.', '-')
const vaultKey = (id: SourceId) => connectorId(id) + '/installation'
export const readerId = (id: SourceId) => id.startsWith('wechat.') ? 'wechat.reader' : 'wecom.reader'
export const sameAccount = (a: Scope, b: Scope) => a.tenant === b.tenant && a.accountId === b.accountId
export const sameScope = (a: Scope, b: Scope) => sameAccount(a, b) && a.grantId === b.grantId

function account({ tenant, accountId }: Scope) {
  return { id: tenant + '/' + accountId, label: accountId }
}

export function installed(vault: SecretVault, source: SourceId): Installation | null {
  try {
    const raw = vault.getSecret(vaultKey(source))
    if (!raw) return null
    const value = stored.parse(JSON.parse(raw))
    if (value.backend.source !== source || (source.startsWith('wechat.') && value.scope.tenant !== 'personal')) return null
    if ('readerKey' in value.backend) {
      const reader = installed(vault, readerId(source))
      if (!reader || value.backend.readerKey !== reader.key || !sameAccount(reader.scope, value.scope)) return null
    }
    return value
  } catch { return null }
}

export const padRisk = 'High risk. WeChat may force logout within a day of first login or ban the account. Missing history may be unrecoverable.'
const gateway = endpoint.extend({ step: z.literal('gateway').optional() })
const pad = gateway.extend({ riskAccepted: z.literal('ACCEPT') })
const checkQr = z.object({ step: z.literal('qr') }).strict()
const bind = z.object({ step: z.literal('desktop').optional(), accountId: nativeId }).strict()

function form(source: SourceId): ConnectorSetupResult {
  if (source === 'wechat.desktop' || source === 'wecom.desktop') return {
    state: 'input_required', step: 'desktop', hint: 'Connect the matching reader first. Desktop delivery requires the same signed-in account.',
    fields: [{ name: 'accountId', label: 'Native reader account ID', secret: false }],
  }
  return {
    state: 'input_required', step: 'gateway',
    hint: source === 'wechat.pad' ? padRisk : 'Use an installed local reader. Deleted or unavailable records cannot be restored.',
    fields: [
      { name: 'port', label: 'Local gateway port (127.0.0.1)', secret: false },
      { name: 'token', label: 'Local gateway token', secret: true },
      ...(source === 'wechat.pad' ? [{ name: 'riskAccepted', label: 'Type ACCEPT to acknowledge the risk', secret: false }] : []),
    ],
  }
}

type Pending = { endpoint: Endpoint, challenge: string, expires: number }

export function setupFor(source: SourceId, exchange: Exchange): ConnectorSetup {
  const pending = new WeakMap<SecretVault, Pending>()
  const attempts = new WeakMap<SecretVault, symbol>()
  const qr: ConnectorSetupResult = {
    state: 'input_required', step: 'qr', fields: [],
    hint: 'Scan the QR code shown by your local gateway, then check login here. ' + padRisk,
  }
  return {
    connectorId: connectorId(source),
    account(vault) {
      const saved = installed(vault, source)
      return saved ? account(saved.scope) : null
    },
    async submit(input, { vault, signal }) {
      if (z.object({}).strict().safeParse(input).success || input == null) return form(source)
      const attempt = Symbol()
      attempts.set(vault, attempt)
      const current = () => {
        if (signal?.aborted || attempts.get(vault) !== attempt) throw new ConnectorSetupError(409, 'Local setup was cancelled.')
      }
      try {
        current()
        let backend: Backend
        let expected: Scope | undefined
        if (source === 'wechat.desktop' || source === 'wecom.desktop') {
          const selected = bind.parse(input)
          const reader = installed(vault, readerId(source))
          if (!reader || selected.accountId !== reader.scope.accountId ||
              !sameScope(reader.scope, await exchange(reader.backend, { op: 'session' }, signal))) {
            throw new ConnectorSetupError(409, 'Connect the matching local reader account first.')
          }
          backend = { source, readerKey: reader.key }
          expected = reader.scope
        } else if (source === 'wechat.pad' && checkQr.safeParse(input).success) {
          const login = pending.get(vault)
          if (!login || Date.now() >= login.expires) {
            pending.delete(vault)
            throw new ConnectorSetupError(409, 'Restart local QR login.')
          }
          backend = { source, endpoint: login.endpoint }
          const result = await exchange(backend, { op: 'qr.check', challenge: login.challenge }, signal)
          current()
          if (result.state === 'pending') return qr
          pending.delete(vault)
          if (result.state !== 'ready') throw new ConnectorSetupError(409, 'Restart local QR login.')
          expected = result.scope
        } else {
          pending.delete(vault)
          const { port, token } = (source === 'wechat.pad' ? pad : gateway).parse(input)
          backend = { source, endpoint: { port, token } }
          if (source === 'wechat.pad') {
            const { challenge } = await exchange(backend, { op: 'qr.start' }, signal)
            current()
            pending.set(vault, { endpoint: backend.endpoint, challenge, expires: Date.now() + 180_000 })
            return qr
          }
        }
        const scope = await exchange(backend, { op: 'session' }, signal)
        current()
        if ((source.startsWith('wechat.') && scope.tenant !== 'personal') ||
            (expected && !sameAccount(expected, scope)) ||
            ('readerKey' in backend && installed(vault, readerId(source))?.key !== backend.readerKey) ||
            (source === 'wechat.pad' && expected && !sameScope(expected, scope))) {
          throw new ConnectorSetupError(409, 'The local account changed.')
        }
        const value: Installation = { backend, scope, key: randomUUID() }
        try { vault.setSecret(vaultKey(source), JSON.stringify(value)) }
        catch { throw new ConnectorSetupError(503, 'Could not save local source settings.') }
        return { state: 'connected', account: account(scope) }
      } catch (error) {
        if (error instanceof ConnectorSetupError) throw error
        if (error instanceof z.ZodError) throw new ConnectorSetupError(400, 'Invalid local source settings.')
        throw new ConnectorSetupError(503, 'The local source is not available.')
      }
    },
    async disconnect({ vault }) {
      attempts.delete(vault)
      pending.delete(vault)
      try { vault.deleteSecret(vaultKey(source)) }
      catch { throw new ConnectorSetupError(503, 'Could not remove local source settings.') }
    },
  }
}
