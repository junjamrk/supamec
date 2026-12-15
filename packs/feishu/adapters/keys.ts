import { formatRef, type Ref } from '../../../core/sdk/index.ts'
import { approvalCode } from './lark-read-fields.ts'

const tenantPattern = /^\S+$/u

export function larkApprovalKey(tenant: string, instanceCode: string): Ref {
  if (!tenantPattern.test(tenant)) throw new TypeError('Invalid Feishu tenant')
  const parsed = approvalCode.safeParse(instanceCode)
  if (!parsed.success) throw new TypeError('Invalid approval instance code')
  return formatRef({ platform: 'feishu', tenant, kind: 'entity', nativeId: `approval:${parsed.data}` })
}
