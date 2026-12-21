import SwiftUI
import SupaMecAPI

private typealias R = NativeReadingText
private typealias Limits = GetReadingLimitsResponse
private typealias Patch = UpdateReadingLimitsBody

@MainActor
struct NativeReadingLimits: View {
  private struct Field {
    let name: String
    let range: ClosedRange<Int>
    let current: KeyPath<Limits.Settings, Int?>
    let update: WritableKeyPath<Patch, Int?>

    init(_ name: String, _ range: ClosedRange<Int>, _ current: KeyPath<Limits.Settings, Int?>,
         _ update: WritableKeyPath<Patch, Int?>) {
      self.name = name
      self.range = range
      self.current = current
      self.update = update
    }
  }

  private static let daily = [
    Field("dailyTokens", 0...1_000_000_000, \.dailyTokens, \.dailyTokens),
    Field("historyTokens", 0...1_000_000_000, \.historyTokens, \.historyTokens),
    Field("reservePercent", 0...80, \.reservePercent, \.reservePercent),
    Field("slowFactor", 2...24, \.slowFactor, \.slowFactor),
  ]
  private static let subscription = [
    Field("subscriptionPercent", 0...80, \.subscriptionPercent, \.subscriptionPercent),
    Field("subscriptionHistoryPercent", 0...80, \.subscriptionHistoryPercent, \.subscriptionHistoryPercent),
    Field("estimatedCalls", 1...100_000, \.estimatedCalls, \.estimatedCalls),
    Field("windowMinutes", 1...43_200, \.windowMinutes, \.windowMinutes),
  ]

  let scope: NativeMarketScope
  let programs: [ListProgramsResponse.Program]
  let initial: GetReadingLimitsResponse
  let save: (UpdateReadingLimitsBody) async throws -> Void
  let close: () -> Void
  @StateObject private var action = NativeConnectionAction()
  @State private var edits = [String: String]()

  var body: some View {
    NativeMarketSheet(title: R.label("controls"), busy: action.busy, close: close) {
      status
      fields(Self.daily)
      NativeMarketHeading(title: "reading_subscription")
      fields(Self.subscription)
      Text(R.label("share_hint")).font(.caption).foregroundStyle(.secondary)
      Text(R.label("local")).font(.caption).foregroundStyle(.secondary)
    } footer: {
      if exceedsShare {
        Text(R.label("share_hint")).font(.callout).foregroundStyle(.orange)
          .fixedSize(horizontal: false, vertical: true)
          .accessibilityIdentifier("settings.reading.share")
      } else if let error = action.error {
        Text(verbatim: error).font(.callout).foregroundStyle(.orange)
          .fixedSize(horizontal: false, vertical: true)
          .accessibilityIdentifier("settings.reading.error")
      }
      Spacer(minLength: 4)
      Button(sessionText("settings_save")) { submit() }
        .buttonStyle(.borderedProminent)
        .disabled(patch == nil || exceedsShare)
        .accessibilityIdentifier("settings.reading.save")
    }
    .onDisappear { action.cancel() }
  }

  @ViewBuilder private var status: some View {
    let rows = initial.current.filter { $0.pool == initial.pool }
    if let pool = initial.pool, !rows.isEmpty {
      VStack(alignment: .leading, spacing: 5) {
        Text(verbatim: R.pool(pool, programs)).font(.headline)
        ForEach(rows, id: \.lane) { row in
          let mode = R.mode(row.mode.rawValue, lane: row.lane.rawValue)
          let renewal = row.renews.map { sessionText("reading_renews", ["time": R.time($0)]) }
          Text(verbatim: R.join(R.label(row.lane.rawValue), mode, row.readingQuota, renewal))
            .font(.callout)
            .accessibilityIdentifier("settings.reading.quota." + row.lane.rawValue)
        }
        if !initial.readingHint.isEmpty {
          Text(verbatim: initial.readingHint).font(.caption).foregroundStyle(.secondary)
        }
      }
      .fixedSize(horizontal: false, vertical: true)
      .nativeMarketCard()
    }
  }

  private func raw(_ field: Field) -> String {
    edits[field.name] ?? initial.settings[keyPath: field.current].map(String.init) ?? ""
  }

  private func value(_ field: Field) -> Int? {
    guard let number = Int(raw(field)), field.range.contains(number) else { return nil }
    return number
  }

  private func fields(_ fields: [Field]) -> some View {
    VStack(alignment: .leading, spacing: 8) {
      ForEach(fields, id: \.name) { field in
        LabeledContent(R.label(field.name)) {
          if value(field) == nil {
            Text("\(field.range.lowerBound) – \(field.range.upperBound)").font(.caption).foregroundStyle(.orange)
          }
          TextField(R.label(field.name), text: Binding(get: { raw(field) }, set: { edits[field.name] = $0 }))
            .labelsHidden().multilineTextAlignment(.trailing).frame(width: 126)
            .accessibilityIdentifier("settings.reading.limit." + field.name)
        }
      }
    }
  }

  // Compare against the exact revision that populated this sheet, including after a failed save.
  private var patch: Patch? {
    guard let revision = Int(exactly: initial.revision) else { return nil }
    var result = Patch(revision: revision)
    for field in Self.daily + Self.subscription {
      guard let number = value(field) else { return nil }
      if number != initial.settings[keyPath: field.current] { result[keyPath: field.update] = number }
    }
    return result
  }

  private var exceedsShare: Bool {
    guard let patch else { return false }
    let live = patch.subscriptionPercent ?? initial.settings.subscriptionPercent ?? 0
    let history = patch.subscriptionHistoryPercent ?? initial.settings.subscriptionHistoryPercent ?? 0
    return live + history > 90
  }

  private func submit() {
    guard !exceedsShare, let patch else { return }
    guard patch != Patch(revision: patch.revision) else { return close() }
    action.run(scope, failure: "reading_save_error") {
      try await save(patch)
      close()
    }
  }
}

@MainActor
struct NativeReadingChanges: View {
  let scope: NativeMarketScope
  let programs: [ListProgramsResponse.Program]
  let limits: GetReadingLimitsResponse
  let refreshed: (GetReadingLimitsResponse) -> Void
  let close: () -> Void
  @StateObject private var action = NativeConnectionAction()

  var body: some View {
    NativeMarketSheet(title: R.label("changes_open"), busy: action.busy, close: close) {
      if let count = limits.readingWaiting {
        VStack(alignment: .leading, spacing: 5) {
          Text(verbatim: count).font(.headline).accessibilityIdentifier("settings.reading.waiting")
          ForEach(Array(limits.waiting.enumerated()), id: \.offset) { _, row in
            Text(verbatim: R.join(R.label(row.lane.rawValue), R.stage(row.stage.rawValue),
                                  R.number(row.count), reason(row.reason)))
              .font(.callout)
              .accessibilityIdentifier("settings.reading.wait." + row.lane.rawValue + "." + row.stage.rawValue + "." + row.reason)
          }
          Text(R.label("wait_hint")).font(.caption).foregroundStyle(.secondary)
        }
        .fixedSize(horizontal: false, vertical: true)
        .nativeMarketCard()
      }
      HStack {
        NativeMarketHeading(title: "reading_transitions")
        Spacer()
        Button(sessionText("computer_refresh")) {
          action.run(scope, failure: "reading_refresh_error") {
            refreshed(try await scope.connection(CoreAPI.getReadingLimits()))
          }
        }
        .accessibilityIdentifier("settings.reading.changes.refresh")
      }
      if let error = action.error { NativeMarketFailure(message: error) }
      if limits.changes.isEmpty && limits.waiting.isEmpty {
        Text(R.label("no_changes")).font(.callout).foregroundStyle(.secondary)
          .accessibilityIdentifier("settings.reading.unchanged")
      }
      ForEach(limits.changes, id: \.seq) { row in change(row) }
    } footer: { EmptyView() }
    .onDisappear { action.cancel() }
  }

  private func reason(_ code: String) -> String {
    switch code {
    case "no_reading_source": return R.label("no_source")
    case "paused": return R.label("paused")
    case "limit", "deadline", "invalid_response", "provider_error", "privacy", "permission", "unsupported", "depth":
      return R.label("wait_" + code)
    default: return R.label("wait_other")
    }
  }

  private func change(_ row: Limits.Change) -> some View {
    let detail: String?
    switch row.reason {
    case "settings": detail = R.label("adjusted")
    case "bound", "excess": detail = R.label(row.reason)
    default: detail = nil
    }
    let quota = row.ceiling.map { R.quota(row.used, $0, calls: row.pool != "metered") }
    let meta = R.join(quota, detail)
    let id = row.seq.formatted(.number.locale(Locale(identifier: "en_US")).grouping(.never))
    return VStack(alignment: .leading, spacing: 5) {
      Text(R.mode(row.mode.rawValue, lane: row.lane.rawValue)).font(.headline)
      Text(verbatim: R.join(R.pool(row.pool, programs), R.label(row.lane.rawValue), R.time(row.at))).font(.callout)
      if !meta.isEmpty { Text(verbatim: meta).font(.caption).foregroundStyle(.secondary) }
    }
    .fixedSize(horizontal: false, vertical: true)
    .nativeMarketCard()
    .accessibilityElement(children: .combine)
    .accessibilityIdentifier("settings.reading.change." + id)
  }
}
