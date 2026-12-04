import { test } from 'node:test'
import assert from 'node:assert/strict'
import { formatRef, parseRef } from '../domain.ts'
import {
  bpmTicketKey, bytesocRiskKey, codebaseMrKey, larkApprovalKey, oncallFlowKey,
  parseBpmTicketKey, parseCodebaseMrKey, parseOncallFlowKey, parseScmVersionKey,
  parseSecurityFdeRiskKey, scmVersionKey, securityFdeRiskKey,
} from '../adapters/keys.ts'

test('formats and round-trips canonical §9.3 entity keys through formatRef/parseRef', () => {
  const bpm = bpmTicketKey('123456')
  assert.equal(bpm, 'ref:bytedance/bpm/entity/123456')
  assert.equal(parseBpmTicketKey(bpm), '123456')
  assert.equal(parseBpmTicketKey('ref:bytedance/bpm/entity/0123'), null)

  const approval = larkApprovalKey('tenant-a', 'ABC-123')
  assert.equal(approval, formatRef({ platform: 'feishu', tenant: 'tenant-a', kind: 'entity', nativeId: 'approval:ABC-123' }))
  assert.equal(parseRef(approval).nativeId, 'approval:ABC-123')

  const risk = securityFdeRiskKey('507F1F77BCF86CD799439011')
  assert.equal(risk, 'ref:bytedance/security-fde/entity/507f1f77bcf86cd799439011')
  assert.equal(parseSecurityFdeRiskKey(risk), '507f1f77bcf86cd799439011')
  assert.equal(parseSecurityFdeRiskKey('ref:bytedance/security-fde/entity/507F1F77BCF86CD799439011'), null)

  assert.equal(bytesocRiskKey('soc_risk-42'), 'ref:bytedance/bytesoc/entity/soc_risk-42')

  const flow = oncallFlowKey('98765')
  assert.equal(flow, 'ref:bytedance/oncall/entity/98765')
  assert.equal(parseOncallFlowKey(flow), '98765')

  const scm = scmVersionKey('growth/ugflow/platform', '1.2.3+build.4')
  assert.deepEqual(parseScmVersionKey(scm), { repo: 'growth/ugflow/platform', version: '1.2.3+build.4' })
  assert.equal(parseScmVersionKey('ref:bytedance/scm/entity/growth/ugflow/platform@1.2.3'), null)

  const mr = codebaseMrKey('demo/work', '17')
  assert.deepEqual(parseCodebaseMrKey(mr), { repo: 'demo/work', iid: '17' })
  assert.equal(mr, formatRef({ platform: 'bytedance', tenant: 'codebase', kind: 'entity', nativeId: 'demo/work!17' }))
})

test('rejects malformed entity key inputs including path traversal and non-positive ids', () => {
  assert.throws(() => bpmTicketKey('0'), TypeError)
  assert.throws(() => bpmTicketKey('12abc'), TypeError)
  assert.throws(() => securityFdeRiskKey('not-24-hex'), TypeError)
  assert.throws(() => bytesocRiskKey('bad/id'), TypeError)
  assert.throws(() => oncallFlowKey('-1'), TypeError)
  assert.throws(() => scmVersionKey('a/../b', '1.0.0'), TypeError)
  assert.throws(() => scmVersionKey('single', '1.0.0'), TypeError)
  assert.throws(() => codebaseMrKey('demo/..work', '1'), TypeError)
  assert.throws(() => codebaseMrKey('demo/work', '0'), TypeError)
  assert.throws(() => larkApprovalKey('bad tenant', 'ABC'), TypeError)
})
