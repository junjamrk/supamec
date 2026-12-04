import { formatRef, parseRef, type Ref } from '../domain.ts'
import { positiveIdPattern, repoPattern } from './commands.ts'
import { approvalCode } from './lark-read-fields.ts'

export const fdeRiskIdPattern = /^[a-f\d]{24}$/iu
export const bytesocRiskIdPattern = /^[A-Za-z0-9_-]{1,96}$/u
export const scmVersionPattern = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,127}$/u
const tenantPattern = /^\S+$/u

function checked(value: string, pattern: RegExp, label: string): string {
  if (!pattern.test(value)) throw new TypeError(`Invalid ${label}`)
  return value
}

function entityRef(platform: string, tenant: string, nativeId: string): Ref {
  return formatRef({ platform, tenant, kind: 'entity', nativeId })
}

function matchEntity(key: string, platform: string, tenant: string): string | null {
  try {
    const parts = parseRef(key)
    if (parts.kind !== 'entity' || parts.platform !== platform || parts.tenant !== tenant || formatRef(parts) !== key) {
      return null
    }
    return parts.nativeId
  } catch {
    return null
  }
}

export function bpmTicketKey(ticketId: string): Ref {
  return entityRef('bytedance', 'bpm', checked(ticketId, positiveIdPattern, 'BPM ticket id'))
}

export function parseBpmTicketKey(key: string): string | null {
  const id = matchEntity(key, 'bytedance', 'bpm')
  return id !== null && positiveIdPattern.test(id) ? id : null
}

export function larkApprovalKey(tenant: string, instanceCode: string): Ref {
  checked(tenant, tenantPattern, 'Feishu tenant')
  const parsed = approvalCode.safeParse(instanceCode)
  if (!parsed.success) throw new TypeError('Invalid approval instance code')
  return entityRef('feishu', tenant, `approval:${parsed.data}`)
}

export function securityFdeRiskKey(riskId: string): Ref {
  return entityRef('bytedance', 'security-fde', checked(riskId, fdeRiskIdPattern, 'FDE risk id').toLowerCase())
}

export function parseSecurityFdeRiskKey(key: string): string | null {
  const id = matchEntity(key, 'bytedance', 'security-fde')
  return id !== null && fdeRiskIdPattern.test(id) && id === id.toLowerCase() ? id : null
}

export function bytesocRiskKey(riskId: string): Ref {
  return entityRef('bytedance', 'bytesoc', checked(riskId, bytesocRiskIdPattern, 'ByteSOC risk id'))
}

export function oncallFlowKey(flowId: string): Ref {
  return entityRef('bytedance', 'oncall', checked(flowId, positiveIdPattern, 'Oncall flow id'))
}

export function parseOncallFlowKey(key: string): string | null {
  const id = matchEntity(key, 'bytedance', 'oncall')
  return id !== null && positiveIdPattern.test(id) ? id : null
}

export function scmVersionKey(repo: string, version: string): Ref {
  const cleanRepo = checked(repo, repoPattern, 'SCM repository')
  if (cleanRepo.includes('..')) throw new TypeError('Invalid SCM repository')
  return entityRef('bytedance', 'scm', `${cleanRepo}@${checked(version, scmVersionPattern, 'SCM version')}`)
}

export function parseScmVersionKey(key: string): { repo: string, version: string } | null {
  const nativeId = matchEntity(key, 'bytedance', 'scm')
  if (nativeId === null) return null
  const split = nativeId.lastIndexOf('@')
  if (split < 1) return null
  const repo = nativeId.slice(0, split)
  const version = nativeId.slice(split + 1)
  if (!repoPattern.test(repo) || repo.includes('..') || !scmVersionPattern.test(version)) return null
  return { repo, version }
}

export function codebaseMrKey(repo: string, iid: string): Ref {
  const cleanRepo = checked(repo, repoPattern, 'Codebase repository')
  if (cleanRepo.includes('..')) throw new TypeError('Invalid Codebase repository')
  return entityRef('bytedance', 'codebase', `${cleanRepo}!${checked(iid, positiveIdPattern, 'MR number')}`)
}

export function parseCodebaseMrKey(key: string): { repo: string, iid: string } | null {
  const nativeId = matchEntity(key, 'bytedance', 'codebase')
  if (nativeId === null) return null
  const split = nativeId.lastIndexOf('!')
  if (split < 1) return null
  const repo = nativeId.slice(0, split)
  const iid = nativeId.slice(split + 1)
  if (!repoPattern.test(repo) || repo.includes('..') || !positiveIdPattern.test(iid)) return null
  return { repo, iid }
}
