import { type CardView, type Participant, statusFieldValues } from '../core/sdk/index.ts'

export function isAlertRecovered(views: readonly CardView[], author: Participant): boolean {
  const hasAlertContext = /告警|监控|报警|\balert\b|\bmonitor(?:ing)?\b|\bargos\b|\bslardar\b|\bbytebrain\b|\bprometheus\b|\bgrafana\b/iu
    .test(author.displayName)
    || views.some(view => /(?:告警|监控|报警|巡检|\balert\b|\bmonitor(?:ing)?\b|\bargos\b|\bslardar\b|\bbytebrain\b|\bincident\b)/iu.test(view.allText))
  if (!hasAlertContext) return false
  const stillFiring = /(?:未恢复|尚未恢复|仍未恢复|待恢复|\bfiring\b|\btriggered\b)/iu
  const recovered = /(?:已恢复|告警恢复|恢复通知|自动恢复|解除告警|\bRESOLVED\b|\bRECOVERED\b|\[OK\]|【OK】|【恢复】|\[恢复\]|状态\s*[:：]\s*(?:OK|正常|恢复|已恢复)|\bstatus\s*[:=]\s*(?:ok|resolved|recovered)\b)/iu
  const recoveredStatus = /^(?:OK|正常|恢复|已恢复|RESOLVED|RECOVERED)$/iu
  return views.some(view => {
    const statuses = statusFieldValues(view)
    if (stillFiring.test(view.title) || statuses.some(value => stillFiring.test(value))) return false
    return recovered.test(view.title)
      || statuses.some(value => recoveredStatus.test(value))
      || recovered.test(view.bodyText)
  })
}
