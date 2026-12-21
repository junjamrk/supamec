import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { ConnectorSetupError, type SecretVault, type SourceAdapter, type SourceContext } from '../../core/sdk/index.ts'

type Identity = { id: string, realm: string }

export function localLogin(options: {
  connectorId: string
  field: 'profile' | 'account'
  label: string
  placeholder: string
  hint: string
  selector: z.ZodType<string>
  identify: (profile: string) => Promise<Identity>
}) {
  const { connectorId, field, label, placeholder, hint, selector } = options
  const key = `${connectorId}/account`
  const input = z.object({ [field]: selector }).strict()
  const id = z.string().min(1).max(256).regex(/^[^\s/\p{Cc}]+$/u)
  const binding = z.object({ profile: selector, id, realm: id, generation: z.string().uuid() }).strict()
  function saved(vault: SecretVault) {
    const raw = vault.getSecret(key)
    if (!raw) return null
    try { return binding.parse(JSON.parse(raw)) } catch { return null }
  }

  const setup: SourceAdapter['setup'] = {
    connectorId,
    account(vault) {
      const account = saved(vault)
      return account && { id: account.id, label: account.id }
    },
    async submit(value, { vault, signal }) {
      if (value == null || z.object({}).strict().safeParse(value).success) {
        return { state: 'input_required', step: 'login', hint, fields: [{ name: field, label, placeholder, secret: false }] }
      }
      const request = input.safeParse(value)
      const profile = request.success && request.data[field]
      if (!profile || signal?.aborted) throw new ConnectorSetupError(400, 'Invalid account selection')
      let account: z.infer<typeof binding>
      try {
        const { id, realm } = await options.identify(profile)
        account = binding.parse({ profile, id, realm, generation: randomUUID() })
      } catch {
        throw new ConnectorSetupError(401, 'Could not verify the signed-in user. Check the local login and permissions.')
      }
      if (signal?.aborted) throw new ConnectorSetupError(409, 'Setup cancelled')
      vault.setSecret(key, JSON.stringify(account))
      return { state: 'connected', account: { id: account.id, label: account.id } }
    },
    async disconnect({ vault }) { vault.deleteSecret(key) },
  }

  return {
    setup,
    binding(ctx: SourceContext) {
      const account = saved(ctx.vault)
      if (!account) throw new ConnectorSetupError(401, 'Verify a local account before connecting')
      return { ...account, active: () => saved(ctx.vault)?.generation === account.generation }
    },
  }
}
