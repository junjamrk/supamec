import SwiftUI
import SupaMecAPI

enum NativeReadingText {
  static var locale: Locale { Locale(identifier: L10n.isEnglish ? "en_US" : "zh_CN") }

  static func label(_ key: String) -> String { sessionText("reading_" + key) }

  static func join(_ parts: String?...) -> String {
    parts.compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: " · ")
  }

  static func number(_ value: Double) -> String { value.formatted(.number.locale(locale)) }

  static func count(_ key: String, _ value: Int) -> String {
    sessionText("reading_" + key, ["n": value.formatted(.number.locale(locale))])
  }

  static func stage(_ stage: String) -> String { label(stage == "judge" ? "judge_stage" : stage) }

  static func time(_ ms: Double) -> String {
    Date(timeIntervalSince1970: ms / 1_000).formatted(
      .dateTime.month(.abbreviated).day().hour().minute().locale(locale))
  }

  static func pool(_ pool: String, _ programs: [ListProgramsResponse.Program]) -> String {
    if pool == "metered" { return sessionText("connect_remote") }
    if pool == "local" { return sessionText("connect_local") }
    return programs.first { "subscription:" + $0.id == pool }?.label ?? label("subscription")
  }

  static func mode(_ raw: String, lane: String) -> String {
    label(raw == "rules" && lane == "history" ? "history_rules" : raw)
  }

  static func quota(_ used: Double, _ ceiling: Double, calls: Bool) -> String {
    sessionText(calls ? "reading_quota_calls" : "reading_quota_tokens",
                ["used": number(used), "limit": number(ceiling)])
  }
}

private typealias R = NativeReadingText

extension GetReadingLimitsResponse.CurrentItem {
  var readingQuota: String {
    let amount = ceiling.map { R.quota(used, $0, calls: unit == .calls) } ?? R.label("unlimited")
    let held = reserved > 0 ? sessionText("reading_holding", ["n": R.number(reserved)]) : nil
    let reported = reportedPercent.map { sessionText("reading_reported", ["n": R.number($0)]) }
    return R.join(amount, held, reported)
  }
}

extension GetReadingLimitsResponse {
  var readingMode: String {
    if settings.paused == true { return "paused" }
    let mode = nativeReadingMode(self)
    return mode == "none" ? "no_source" : mode ?? "unavailable"
  }

  var readingHint: String {
    switch readingMode {
    case "no_source": return R.label("first_setup")
    case "full", "unavailable": return ""
    default: return sessionText("reading_mode_" + readingMode, ["n": settings.slowFactor.map(String.init) ?? ""])
    }
  }

  var readingWaiting: String? {
    let total = waiting.reduce(0) { $0 + $1.count }
    return total > 0 ? sessionText("reading_waiting", ["n": R.number(total)]) : nil
  }
}

@MainActor
struct NativeMarketReading: View {
  private enum Panel: Hashable, Identifiable {
    case receipts, limits(GetReadingLimitsResponse), changes
    var id: Self { self }
  }

  let scope: NativeMarketScope
  let programs: [ListProgramsResponse.Program]
  @StateObject private var action = NativeConnectionAction()
  @State private var limits: GetReadingLimitsResponse?
  @State private var report: GetReadingReceiptsResponse?
  @State private var panel: Panel?

  var body: some View {
    VStack(alignment: .leading, spacing: 10) {
      HStack {
        NativeMarketHeading(title: "reading_receipts")
        Spacer()
        if action.busy { ProgressView().controlSize(.small) }
        Button(sessionText(limits == nil || report == nil ? "brain_retry" : "computer_refresh")) { reload() }
          .accessibilityIdentifier("settings.reading.refresh")
      }
      if let error = action.error { NativeMarketFailure(message: error) }
      if let limits {
        summary(limits)
      } else if !action.busy && action.error == nil {
        NativeMarketFailure(message: R.label("refresh_error"))
      }
    }
    .disabled(action.busy)
    .onAppear { reload() }
    .onDisappear { action.cancel() }
    .sheet(item: $panel) { selection in
      switch selection {
      case .receipts:
        NativeReadingReceipts(scope: scope, today: $report, close: close)
      case .limits(let initial):
        NativeReadingLimits(scope: scope, programs: programs, initial: initial, save: save, close: close)
      case .changes:
        if let limits {
          NativeReadingChanges(scope: scope, programs: programs, limits: limits,
                               refreshed: { self.limits = $0 }, close: close)
        }
      }
    }
  }

  private func summary(_ limits: GetReadingLimitsResponse) -> some View {
    let live = limits.current.first { $0.pool == limits.pool && $0.lane == .live }
    let history = limits.current.first { $0.pool == limits.pool && $0.lane == .history }
    let usage = report?.totals.reading
    let estimated = live?.sourceKind == .metered && ((usage?.estimated ?? 0) > 0 || (usage?.unreported ?? 0) > 0)
    let title = R.join(R.label("today"), R.label("background"), live.map { R.pool($0.pool, programs) },
                       estimated ? R.label("charged") : nil, live?.readingQuota)
    let status = R.join(limits.readingHint, history.flatMap { row -> String? in
      switch row.mode {
      case .full, .paused: return nil
      case .rules: return R.label("history_rules")
      default: return R.join(R.label("history"), R.label(row.mode.rawValue))
      }
    })
    return VStack(alignment: .leading, spacing: 7) {
      HStack(spacing: 8) {
        NativeMarketPill(text: R.label(limits.readingMode), color: limits.readingMode == "full" ? .green : .orange)
          .layoutPriority(1)
        Text(verbatim: title).font(.headline)
          .accessibilityIdentifier("settings.reading.mode." + limits.readingMode)
      }
      NativeReadingSummary(report: report)
      if estimated {
        Text(R.label("quota_hint")).font(.caption).foregroundStyle(.secondary)
          .accessibilityIdentifier("settings.reading.estimate")
      }
      if !status.isEmpty {
        Text(verbatim: status).font(.callout)
          .accessibilityIdentifier("settings.reading.status")
      }
      ViewThatFits(in: .horizontal) {
        HStack(spacing: 8) { controls(limits) }.fixedSize()
        VStack(alignment: .leading, spacing: 8) { controls(limits) }
      }
    }
    .fixedSize(horizontal: false, vertical: true)
    .nativeMarketCard()
  }

  @ViewBuilder private func controls(_ limits: GetReadingLimitsResponse) -> some View {
    HStack {
      Button(R.label("open")) { panel = .receipts }
        .accessibilityIdentifier("settings.reading.receipts")
      Button(R.label("controls")) { panel = .limits(limits) }
        .accessibilityIdentifier("settings.reading.limits")
      Button(R.label(limits.settings.paused == true ? "resume" : "pause")) {
        guard let revision = Int(exactly: limits.revision) else { return }
        action.run(scope, failure: "reading_save_error") {
          try await save(.init(paused: limits.settings.paused != true, revision: revision))
        }
      }
      .accessibilityIdentifier("settings.reading.toggle")
    }
    HStack {
      if let waiting = limits.readingWaiting {
        NativeMarketPill(text: waiting, color: .orange)
          .accessibilityIdentifier("settings.reading.count")
      }
      Button(R.label("changes_open")) { panel = .changes }
        .accessibilityIdentifier("settings.reading.changes")
    }
  }

  private func close() { panel = nil }

  private func reload() {
    action.run(scope, failure: "reading_refresh_error") { try await snapshot() }
  }

  // These two reads are independent. Refreshing usage must never rescan a program or run a provider test.
  private func snapshot(after saved: GetReadingLimitsResponse? = nil) async throws {
    async let policy = try? scope.connection(CoreAPI.getReadingLimits())
    async let today = try? scope.connection(CoreAPI.getReadingReceipts(days: "1"))
    let (latest, receipt) = await (policy, today)
    try scope.check(writing: true)
    if let saved {
      limits = latest.flatMap { $0.revision >= saved.revision ? $0 : nil } ?? saved
    } else {
      limits = latest
    }
    report = receipt
  }

  private func save(_ patch: UpdateReadingLimitsBody) async throws {
    do {
      let saved = try await scope.connection(CoreAPI.updateReadingLimits(patch))
      try await snapshot(after: saved)
    } catch {
      switch error as? CoreError {
      case .server(409, _, _), .badStatus(409), .server(_, _, "settings_changed"): try await snapshot()
      default: break
      }
      throw error
    }
  }
}
