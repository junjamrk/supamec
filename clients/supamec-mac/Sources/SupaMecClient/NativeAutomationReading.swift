import Foundation
import SupaMecAPI

private typealias UsageNote = NativeAutomationResult.ReadingLine.Note.Usage

// Both roles carry the same usage fields.
private protocol BriefAmount {
  var calls: Int { get }
  var input: Int { get }
  var output: Int { get }
  var cached: Int { get }
  var measured: Int { get }
  var estimated: Int { get }
  var unreported: Int { get }
  var pending: Int { get }
  var costUsd: Double? { get }
}
extension UsageNote.Reading: BriefAmount {}
extension UsageNote.Owner: BriefAmount {}

private var readingLocale: Locale { Locale(identifier: L10n.isEnglish ? "en_US" : "zh_CN") }

private func number(_ n: Double) -> String {
  let precision: NumberFormatStyleConfiguration.Precision = n > 0 && n < 0.01
    ? .significantDigits(1...2) : .fractionLength(0...2)
  return n.formatted(.number.locale(readingLocale).precision(precision))
}

/// An agent reads its whole context again at every step. What it re-read is said apart from what was new.
func nativeUsageText(input: Double, output: Double, cached: Double, format: (Double) -> String) -> String {
  sessionText(cached > 0 ? "usage_reread" : "usage_new",
              ["fresh": format(input - cached), "output": format(output), "reread": format(cached)])
}

private func price(_ cost: Double) -> String {
  let amount = cost.formatted(.number.locale(readingLocale).precision(.significantDigits(1...6)))
  return sessionText("brief_read_cost", ["n": amount])
}

private func amount(_ role: String, _ value: some BriefAmount) -> String {
  let key = "brief_read_" + role + (value.calls == 1 ? "_once" : "")
  var parts = [sessionText(key, ["n": number(Double(value.calls))])]
  if value.measured > 0 || value.estimated > 0 {
    parts.append(nativeUsageText(input: Double(value.input), output: Double(value.output), cached: Double(value.cached), format: number))
  }
  if value.estimated > 0 {
    parts.append(sessionText("brief_read_estimated", ["n": number(Double(value.estimated))]))
  }
  if value.unreported > value.pending {
    parts.append(sessionText("brief_read_unreported", ["n": number(Double(value.unreported - value.pending))]))
  }
  if value.pending > 0 {
    parts.append(sessionText("brief_read_pending", ["n": number(Double(value.pending))]))
  }
  if let cost = value.costUsd { parts.append(price(cost)) }
  return parts.joined(separator: L10n.isEnglish ? ", " : "，") + (L10n.isEnglish ? "." : "。")
}

struct NativeBriefingCopy {
  let title: String
  let text: String
  let identifier: String
  let opensModels: Bool

  init(_ line: NativeAutomationResult.ReadingLine, fallbackID: String) {
    switch line.note {
    case .usage(let usage):
      title = sessionText("brief_read_usage", ["day": usage.day])
      text = [amount("reading", usage.reading), amount("owner", usage.owner)]
        .joined(separator: L10n.isEnglish ? " " : "")
      identifier = "briefing.note.usage." + usage.id
      opensModels = true
    case .limit(let limit):
      title = sessionText("brief_read_change")
      if let pool = limit.pool, let lane = limit.lane, lane.undocumentedValue == nil,
         limit.mode.undocumentedValue == nil, limit.mode != .paused {
        let kind = pool == "metered" || pool == "local" ? pool : "subscription"
        let laneLabel = sessionText("brief_read_" + lane.rawValue)
        text = sessionText("brief_read_" + kind) + " · " +
          sessionText("brief_read_" + limit.mode.rawValue, ["lane": laneLabel])
      } else if limit.pool == nil {
        text = sessionText(limit.mode == .paused ? "brief_read_paused" : "brief_read_resumed")
      } else {
        text = line.text
      }
      identifier = "briefing.note.limit." + limit.id
      opensModels = true
    case .depth(let depth):
      title = line.title
      if depth.level.undocumentedValue == nil && depth.reason.undocumentedValue == nil {
        let interval = nativeIntakeInterval(Double(depth.intervalMs))
        let level = depth.level == .digest ? interval : sessionText("intake_level_" + depth.level.rawValue)
        var parts = [sessionText(depth.pinned ? "intake_pinned" : "intake_auto", ["level": level])]
        if !depth.pinned { parts.append(sessionText("intake_reason_" + depth.reason.rawValue)) }
        if depth.level == .deep { parts.append(interval) }
        text = parts.joined(separator: " · ")
      } else {
        text = line.text
      }
      identifier = "briefing.note.depth." + depth.id
      opensModels = false
    case .undocumented, .none:
      title = line.title
      text = line.text
      identifier = fallbackID
      opensModels = false
    }
  }
}

func nativeRoutineWait(_ reason: String) -> String {
  let key: String
  switch reason {
  case "no_reading_source": key = "reading_no_source"
  case "paused": key = "reading_paused"
  case "limit", "deadline", "invalid_response", "provider_error", "privacy", "permission", "unsupported", "depth":
    key = "reading_wait_" + reason
  default: key = "reading_wait_other"
  }
  return sessionText("auto_history_waiting") + " · " + sessionText(key)
}

private func routineVolume(calls: Double, input: Double?, output: Double?, cached: Double?, estimated: Int, cost: Double?) -> String {
  var parts = [sessionText("reading_calls", ["n": number(calls)])]
  if let input, let output {
    parts.append(nativeUsageText(input: input, output: output, cached: cached ?? 0, format: number))
  } else {
    parts.append(sessionText("auto_usage_unreported"))
  }
  if estimated > 0 { parts.append(sessionText("auto_usage_estimated")) }
  if calls > 0, let cost { parts.append(price(cost)) }
  return parts.joined(separator: " · ")
}

func nativeRoutineAverage(_ usage: Routine.AverageUsage, detail: Bool = false) -> String {
  let volume = routineVolume(calls: usage.calls, input: usage.input, output: usage.output, cached: usage.cached,
                             estimated: usage.estimatedRuns, cost: usage.costUsd)
  var parts = [sessionText("auto_usage"), volume]
  if detail {
    parts.append(sessionText(usage.runs == 1 ? "auto_usage_once" : "auto_usage_count",
                             ["n": number(Double(usage.runs))]))
  }
  return parts.joined(separator: " · ")
}

func nativeRunUsage(_ usage: AutomationRun.Option1.Usage) -> String {
  routineVolume(calls: Double(usage.calls), input: usage.input, output: usage.output, cached: usage.cached,
                estimated: usage.estimated, cost: usage.costUsd)
}
