import Foundation
import SupaMecAPI
import SwiftUI

/// Twin Controls (`1.5` per-session `[AI分身]` toggle without localStorage,
/// `E4` Shadow-Draft 1-click level-up banner & auto-demotion notice) and
/// 7-Day Weekly Decision Log Analytics (`B5`).
@MainActor
struct NativeSessionAiLabelToggle: View {
  let session: SessionRecord
  let client: CoreClient
  let onChanged: () async -> Void

  @State private var enabled = true
  @State private var loaded = false
  @State private var saving = false
  @State private var errorMessage: String?

  var body: some View {
    HStack(spacing: 6) {
      Toggle(isOn: Binding(
        get: { enabled },
        set: { next in Task { await update(next) } }
      )) {
        Text(sessionText("twin_ai_label"))
          .font(Theme.font(11.5, .medium))
      }
      .toggleStyle(.switch)
      .controlSize(.mini)
      .disabled(saving || (!loaded && errorMessage != nil))
      .help(errorMessage ?? sessionText("twin_ai_label_sample"))
      .accessibilityIdentifier("session.aiLabel." + session.id)

      if let errorMessage {
        Image(systemName: "exclamationmark.triangle.fill")
          .font(.caption2)
          .foregroundStyle(.red)
          .help(errorMessage)
      }
    }
    .task(id: session.id) {
      if !loaded { await loadInitial() }
    }
  }

  private func loadInitial() async {
    do {
      let raw = try await client.send(CoreRequest<JSONValue>(method: .get, path: ["api", "sessions", session.id]))
      if case .bool(let flag) = raw["session"]?["aiLabel"] {
        enabled = flag
      } else {
        enabled = true
      }
      errorMessage = nil
      loaded = true
    } catch {
      errorMessage = error.localizedDescription
    }
  }

  private func update(_ next: Bool) async {
    guard !saving else { return }
    saving = true
    let previous = enabled
    enabled = next
    errorMessage = nil
    defer { saving = false }
    do {
      _ = try await client.send(CoreRequest<JSONValue>(
        method: .patch, path: ["api", "sessions", session.id], body: JSONValue.object(["aiLabel": .bool(next)])
      ), serverMessages: true)
      await onChanged()
    } catch {
      enabled = previous
      errorMessage = error.localizedDescription
    }
  }
}

@MainActor
struct NativeShadowCalibrationBannerView: View {
  struct ResolvedCalibration: Equatable, Sendable {
    enum Kind: String, Equatable, Sendable {
      case upgrade = "suggest_one_click_upgrade"
      case downgrade = "applied_automatic_downgrade"
    }

    let kind: Kind
    let calibrationId: String?
    let recommendedLevel: String
    let comparedSampleCount: Int?
    let shadowMatchRatePercent: Int?
    let fallbackSummaryText: String?
  }

  let session: SessionRecord
  var sessionResults: [SessionDetail.ResultValue]? = nil
  let client: CoreClient
  let onPromoted: () async -> Void

  @State private var calibration: ResolvedCalibration?
  @State private var busy = false
  @State private var errorMessage: String?

  var body: some View {
    VStack(alignment: .leading, spacing: 6) {
      if let cal = calibration {
        if cal.kind == .upgrade {
          let bannerCopy: String = {
            if let count = cal.comparedSampleCount, let rate = cal.shadowMatchRatePercent {
              return sessionText("twin_shadow_promote", [
                "count": String(count),
                "rate": String(rate),
                "level": autonomyLevelLabel(cal.recommendedLevel),
              ])
            }
            if let text = cal.fallbackSummaryText?.trimmingCharacters(in: .whitespacesAndNewlines), !text.isEmpty {
              return text
            }
            return autonomyLevelLabel(cal.recommendedLevel)
          }()
          HStack(spacing: 10) {
            Text(verbatim: "✦ " + bannerCopy)
              .font(Theme.font(12, .semibold))
            Spacer(minLength: 6)
            if let calId = cal.calibrationId, !calId.isEmpty {
              Button(sessionText("twin_shadow_promote_btn")) {
                Task { await promote(calibrationId: calId) }
              }
              .buttonStyle(.borderedProminent)
              .controlSize(.small)
              .disabled(busy)
            }
          }
          .padding(12)
          .background(Color(rgb: 0x14b8a6).opacity(0.14), in: RoundedRectangle(cornerRadius: 12))
          .overlay(RoundedRectangle(cornerRadius: 12).stroke(Color(rgb: 0x14b8a6), lineWidth: 1.2))
          .accessibilityIdentifier("session.calibration.promote")
        } else if cal.kind == .downgrade {
          HStack(spacing: 8) {
            Text(verbatim: "↓ " + sessionText("twin_auto_demoted", ["level": autonomyLevelLabel(cal.recommendedLevel)]))
              .font(Theme.font(12, .medium))
              .foregroundStyle(Theme.ink)
            Spacer()
          }
          .padding(10)
          .background(Color(rgb: 0xeaa825).opacity(0.16), in: RoundedRectangle(cornerRadius: 10))
          .overlay(RoundedRectangle(cornerRadius: 10).stroke(Color(rgb: 0xeaa825), lineWidth: 1.1))
          .accessibilityIdentifier("session.calibration.demoted")
        }
      }
      if let errorMessage {
        NativeMarketFailure(message: errorMessage)
      }
    }
    .task(id: "\(session.id)|\(session.updatedAt)") { await load() }
  }

  private static let knownAutonomyLevels = [
    "silent_auto", "notify_send", "auto_draft", "draft", "ask", "observe", "auto",
  ]

  private static func extractTrailingLevel(from text: String?) -> String? {
    guard let raw = text?.trimmingCharacters(in: .whitespacesAndNewlines), !raw.isEmpty else { return nil }
    for lvl in knownAutonomyLevels where raw.contains(lvl) {
      return lvl
    }
    return nil
  }

  static func extractCalibrationId(fromResult item: JSONValue) -> (calibrationId: String?, recommendedLevel: String?) {
    if let explicit = item["calibrationId"]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines),
       !explicit.isEmpty {
      let rec = item["recommendedLevel"]?.stringValue
        ?? extractTrailingLevel(from: item["title"]?.stringValue)
        ?? extractTrailingLevel(from: item["text"]?.stringValue)
      return (explicit, rec)
    }
    let rawId = (item["id"]?.stringValue ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
    guard rawId.hasPrefix("shadow-promote/") else { return (nil, nil) }
    let tail = String(rawId.dropFirst("shadow-promote/".count)).trimmingCharacters(in: .whitespacesAndNewlines)
    guard !tail.isEmpty else { return (nil, nil) }
    if tail.contains("/") {
      let parts = tail.split(separator: "/")
      let cid = parts.first.map(String.init)
      let rec = parts.count >= 2 ? String(parts[1]) : nil
      return (cid, rec ?? extractTrailingLevel(from: item["title"]?.stringValue))
    }
    let rec = item["recommendedLevel"]?.stringValue
      ?? extractTrailingLevel(from: item["title"]?.stringValue)
      ?? extractTrailingLevel(from: item["text"]?.stringValue)
    return (tail, rec)
  }

  static func resolveCalibration(
    sessionId: String,
    fallbackLevel: String,
    sessionDetail: JSONValue?,
    weeklyReport: JSONValue?
  ) -> ResolvedCalibration? {
    var sessionCalId: String?
    var sessionRecLevel: String?
    var sessionSummaryText: String?
    var hasDemoteResult = false
    var demoteLevel: String?
    var demoteText: String?

    if case .array(let results) = sessionDetail?["results"] {
      for item in results {
        let routineId = item["routineId"]?.stringValue ?? ""
        let rawId = item["id"]?.stringValue ?? ""
        guard routineId == "shadow-calibration" || rawId.hasPrefix("shadow-promote/") || rawId.hasPrefix("shadow-demote/") else {
          continue
        }
        if rawId.hasPrefix("shadow-demote/") {
          hasDemoteResult = true
          demoteLevel = extractTrailingLevel(from: item["title"]?.stringValue)
            ?? extractTrailingLevel(from: item["text"]?.stringValue)
          demoteText = item["text"]?.stringValue ?? item["title"]?.stringValue
        } else {
          let extracted = extractCalibrationId(fromResult: item)
          if let cid = extracted.calibrationId, !cid.isEmpty {
            sessionCalId = cid
            sessionRecLevel = extracted.recommendedLevel
            sessionSummaryText = item["text"]?.stringValue ?? item["title"]?.stringValue
          }
        }
      }
    }

    var weeklyMatch: JSONValue?
    if case .array(let arr) = weeklyReport?["calibrations"] {
      weeklyMatch = arr.first(where: { $0["sessionId"]?.stringValue == sessionId })
    }

    let weeklyKind = weeklyMatch?["kind"]?.stringValue
    let weeklyLevel = weeklyMatch?["recommendedLevel"]?.stringValue
    let weeklyCalId = weeklyMatch?["calibrationId"]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines)
    let sampleCount: Int? = {
      if case .number(let n) = weeklyMatch?["comparedSampleCount"], n.isFinite, n > 0 { return Int(n) }
      return nil
    }()
    let matchRatePct: Int? = {
      if case .number(let r) = weeklyMatch?["shadowMatchRate"], r.isFinite {
        return Int(((r <= 1.0 ? r * 100.0 : r)).rounded())
      }
      return nil
    }()

    let authoritativeCalId = (sessionCalId?.isEmpty == false ? sessionCalId : nil)
      ?? (weeklyCalId?.isEmpty == false ? weeklyCalId : nil)

    if authoritativeCalId != nil || weeklyKind == "suggest_one_click_upgrade" {
      let rec = sessionRecLevel ?? weeklyLevel ?? fallbackLevel
      return ResolvedCalibration(
        kind: .upgrade,
        calibrationId: authoritativeCalId,
        recommendedLevel: rec,
        comparedSampleCount: sampleCount,
        shadowMatchRatePercent: matchRatePct,
        fallbackSummaryText: sessionSummaryText
      )
    }

    if hasDemoteResult || weeklyKind == "applied_automatic_downgrade" {
      return ResolvedCalibration(
        kind: .downgrade,
        calibrationId: nil,
        recommendedLevel: demoteLevel ?? weeklyLevel ?? fallbackLevel,
        comparedSampleCount: sampleCount,
        shadowMatchRatePercent: matchRatePct,
        fallbackSummaryText: demoteText
      )
    }
    return nil
  }

  private func load() async {
    var detailJSON: JSONValue?
    var weeklyJSON: JSONValue?
    var loadErr: Error?

    do {
      detailJSON = try await client.send(CoreRequest<JSONValue>(method: .get, path: ["api", "sessions", session.id]))
    } catch {
      loadErr = error
      if let sessionResults {
        let fallbackItems: [JSONValue] = sessionResults.map { r in
          .object([
            "id": .string(r.id),
            "routineId": .string(r.routineId),
            "title": .string(r.title),
            "text": .string(r.text),
          ])
        }
        detailJSON = .object(["results": .array(fallbackItems)])
      }
    }

    do {
      weeklyJSON = try await client.send(CoreRequest<JSONValue>(
        method: .get,
        path: ["api", "sources", "decisions", "weekly"],
        query: [URLQueryItem(name: "days", value: "7")]
      ))
    } catch {
      if loadErr == nil { loadErr = error }
    }

    calibration = Self.resolveCalibration(
      sessionId: session.id,
      fallbackLevel: session.level?.rawValue ?? "ask",
      sessionDetail: detailJSON,
      weeklyReport: weeklyJSON
    )
    errorMessage = loadErr?.localizedDescription
  }

  private func promote(calibrationId: String) async {
    guard !busy, !calibrationId.isEmpty else { return }
    busy = true
    errorMessage = nil
    defer { busy = false }
    do {
      // Strictly validate via Core's transactional `POST /api/sessions/:id/calibration/accept` — NEVER fall back to `PATCH /api/sessions/:id`!
      let acceptBody: JSONValue = .object(["calibrationId": .string(calibrationId)])
      _ = try await client.send(CoreRequest<JSONValue>(
        method: .post, path: ["api", "sessions", session.id, "calibration", "accept"], body: acceptBody
      ), serverMessages: true)
      calibration = nil
      await onPromoted()
    } catch {
      errorMessage = error.localizedDescription
      await load()
    }
  }
}

@MainActor
struct NativeWeeklyDecisionLogSection: View {
  let scope: NativeMarketScope
  @State private var report: JSONValue?
  @State private var errorMessage: String?

  var body: some View {
    VStack(alignment: .leading, spacing: 12) {
      if let errorMessage {
        NativeMarketHeading(title: "decision_log_title")
        NativeMarketFailure(message: errorMessage)
      } else if let report {
        NativeMarketHeading(title: "decision_log_title")
        NativeMarketRow(
          symbol: "waveform.path.ecg.rectangle",
          title: sessionText("decision_log_wakes", [
            "wakes": String(intVal(report["wakeCount"])),
            "silences": String(intVal(report["silenceCount"])),
          ]),
          badge: NativeMarketPill(text: "7d", color: .green),
          detail: sessionText("decision_log_interrupts", [
            "interrupts": String(intVal(report["interruptCount"])),
            "deferred": String(intVal(report["deferredCount"] ?? report["countsByKind"]?["defer_to_briefing"])),
          ]),
          meta: summaryMeta(report)
        ) { EmptyView() }
      }
    }
    .task { await load() }
  }

  private func intVal(_ val: JSONValue?) -> Int {
    if case .number(let n) = val { return Int(n) }
    return 0
  }

  private func summaryMeta(_ report: JSONValue) -> String {
    var parts = [
      sessionText("decision_log_outcomes", [
        "adopted": String(intVal(report["adoptedCount"])),
        "edited": String(intVal(report["editedCount"])),
        "rejected": String(intVal(report["rejectedCount"])),
        "undos": String(intVal(report["undoCount"])),
      ]),
      sessionText("decision_log_owner_first", ["n": String(intVal(report["ownerHandledFirstCount"]))]),
    ]
    if case .number(let r) = report["shadowDraftMatchRate"] {
      parts.append(sessionText("decision_log_shadow_rate", ["rate": String(Int((r * 100).rounded()))]))
    }
    if case .number(let c) = report["totalCostUsd"] {
      parts.append(String(format: "$%.3f", c))
    }
    return parts.joined(separator: " · ")
  }

  private func load() async {
    do {
      report = try await scope.client.send(CoreRequest<JSONValue>(
        method: .get,
        path: ["api", "sources", "decisions", "weekly"],
        query: [URLQueryItem(name: "days", value: "7")]
      ))
      errorMessage = nil
    } catch {
      errorMessage = scope.failure(error, "source_sources_failed")
    }
  }
}
