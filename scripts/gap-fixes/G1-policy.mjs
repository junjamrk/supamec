import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { isProtectedApp } from '../../config/protected-apps.ts'
import { legacyHeaderPrefix } from '../../core/bootstrap/legacy-compat.ts'
import { resolveRiskAutoSendColumnDb } from '../../core/outbound/intent-store-channels.ts'
import { RemoteGateway } from '../../core/remote/gateway.ts'
import { requireSkillReplay } from '../../core/learning/replay-coordinator.ts'
import { evaluateCronMatch, nextScheduledMinute } from '../../core/proactivity/scheduler/cron.ts'

async function checkPolicies() {
  const protectedIds = [
    'com.apple.systempreferences', 'com.apple.systemsettings', 'com.apple.securityagent', 'com.apple.terminal',
    'com.apple.keychainaccess', 'com.apple.passwords', 'com.apple.messages', 'com.apple.ichat', 'com.apple.mail',
    'com.tencent.xinwechat', 'com.tencent.weworkmac', 'com.tinyspeck.slackmacgap', 'org.telegram.Desktop',
    'com.supamec.mac', 'com.1password.client', 'com.alibaba.dingtalk', 'com.electron.lark', 'com.larksuite.mac',
  ]
  for (const id of protectedIds) {
    assert.equal(isProtectedApp(id), true, id)
    assert.equal(isProtectedApp(id.toUpperCase() + '.helper'), true, id)
  }
  assert.equal(isProtectedApp('com.apple.ſystempreferences'), true)
  assert.equal(isProtectedApp('org.example.Editor'), false)
  const db = new DatabaseSync(':memory:')
  try {
    db.exec('CREATE TABLE outbound_settings (owner TEXT)')
    assert.equal(resolveRiskAutoSendColumnDb(db), null)
    db.exec('ALTER TABLE outbound_settings ADD COLUMN allow_larkx_auto_send INTEGER')
    assert.equal(resolveRiskAutoSendColumnDb(db), 'allow_larkx_auto_send')
    db.exec('ALTER TABLE outbound_settings ADD COLUMN allow_risk_auto_send INTEGER')
    assert.equal(resolveRiskAutoSendColumnDb(db), 'allow_risk_auto_send')
  } finally { db.close() }
  const gateway = new RemoteGateway({
    port: 0, allowedOrigins: [], nowMs: Date.now, ownerToken: 'local-fixture',
    authenticate: token => token === 'paired-fixture' ? { deviceId: 'fixture' } : null,
    dispatch(req, res) { res.end(JSON.stringify(req.headers)) },
  })
  try {
    const url = 'http://127.0.0.1:' + await gateway.listen() + '/api/status'
    const legacy = legacyHeaderPrefix + 'Source'
    const response = await fetch(url, {
      headers: { authorization: 'Bearer paired-fixture', [legacy]: 'forged', 'X-MEC-Source': 'forged', cookie: 'forged' },
    })
    assert.equal(response.status, 200)
    const headers = await response.json()
    assert.equal(headers.authorization, 'Bearer local-fixture')
    assert.equal(headers['x-mec-token'], 'local-fixture')
    assert.equal(headers[legacy.toLowerCase()], undefined)
    assert.equal(headers['x-mec-source'], undefined)
    assert.equal(headers.cookie, undefined)
  } finally { await gateway.close() }
  assert.throws(() => requireSkillReplay({}, { artifactId: 'forged', gate: { passed: true } }), /requires machine replay/)
  const tz = 'America/New_York'
  const first = Date.parse('2026-11-01T05:30:00Z')
  const second = Date.parse('2026-11-01T06:30:00Z')
  assert.equal(evaluateCronMatch('30 1 * * 0', first, tz).matches, false)
  assert.equal(evaluateCronMatch('30 1 * * 0', second, tz).matches, true)
  assert.equal(nextScheduledMinute('30 1 * * 0', first, tz), second)
  console.log('通过。受保护应用、旧审批字段、回环请求头、伪造回放和夏令时重复小时。')
}
await checkPolicies()
