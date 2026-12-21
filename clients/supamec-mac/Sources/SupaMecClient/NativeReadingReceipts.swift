import SwiftUI
import SupaMecAPI

private typealias R = NativeReadingText
private typealias Report = GetReadingReceiptsResponse

private protocol ReadingVolume {
  var calls: Int { get }
  var input: Int { get }
  var output: Int { get }
  var estimated: Int { get }
  var unreported: Int { get }
  var costUsd: Double? { get }
}

extension Report.Item: ReadingVolume {}
extension Report.Totals: ReadingVolume {}
extension Report.Totals.Reading: ReadingVolume {}

private extension ReadingVolume {
  // Input already includes cached tokens. A call without a report must never look free.
  var volume: String {
    if unreported == calls { return R.count("unreported", calls) }
    return R.count(unreported > 0 ? "known_tokens" : "tokens", input + output)
  }

  var price: String {
    guard let costUsd else { return R.label("unpriced") }
    let value = costUsd.formatted(.currency(code: "USD").locale(R.locale).precision(.fractionLength(2...8)))
    return estimated > 0 ? sessionText("reading_cost_estimate", ["price": value]) : value
  }

  var amount: String { R.join(R.count("calls", calls), volume, price) }
}

private extension Report.Item {
  var key: String { source ?? origin.rawValue }

  var sourceName: String {
    if origin == .owner { return R.label("owner") }
    guard let source else { return R.label("other") }
    if source == "gitea-forge" { return "Gitea" }
    let keys = [
      "slack": "slack", "telegram": "telegram", "github-read": "github", "dingtalk-dws": "dingtalk",
      "feishu-read": "feishu_larkagentx", "feishu-cli": "feishu_cli", "wechat-reader": "wechat_reader",
      "wechat-desktop": "wechat_desktop", "wechat-pad": "wechat_pad", "wecom-reader": "wecom_reader",
      "wecom-desktop": "wecom_desktop",
    ]
    return keys[source].map { sessionText("source_" + $0) } ?? source
  }

  private func parts(_ pairs: [(String, Int)]) -> String {
    pairs.compactMap { $0.1 > 0 ? R.count($0.0, $0.1) : nil }.joined(separator: " · ")
  }

  var findings: String {
    parts([("tasks", tasks), ("commitments", commitments), ("deadlines", deadlines),
           ("decisions", decisions), ("changes", changes), ("links", links),
           ("knowledge", knowledge), ("briefs", briefs)])
  }

  var summary: String {
    let result = source == nil ? R.count("calls", calls) : R.count("messages", messages)
    let status = parts([("estimated", estimated), ("unreported", unreported == calls ? 0 : unreported)])
    return R.join(sourceName, result, findings, volume, status, costUsd == nil ? nil : price)
  }

  var result: String {
    guard source != nil else { return origin == .reading ? R.label("other_hint") : "" }
    let detail = findings.isEmpty && messages > 0 ? R.label("no_findings") : findings
    return R.join(R.count("messages", messages), detail)
  }

  var tokens: String {
    guard calls > unreported else { return "" }
    return R.join(R.count("input", input), R.count("output", output), parts([("cached", cached)]))
  }

  var measurements: String {
    let state = [("pending", pending), ("failed", failed)]
    if calls <= unreported { return parts(state) }
    return parts([("measured", measured), ("estimated", estimated), ("unreported", unreported)] + state)
  }

  func progress(_ history: GetReadingHistoryResponse?) -> String {
    guard let source, let progress = history?.items.first(where: { $0.source == source })?.progress else { return "" }
    let done = progress.total > 0 ? sessionText("reading_history_done", [
      "n": R.number(Double(progress.complete)), "total": R.number(Double(progress.total)),
    ]) : nil
    return R.join(done, parts([("gaps", progress.gaps)]))
  }
}

@MainActor
struct NativeReadingSummary: View {
  let report: GetReadingReceiptsResponse?

  var body: some View {
    VStack(alignment: .leading, spacing: 4) {
      if let report {
        if report.items.isEmpty {
          Text(R.label("zero")).foregroundStyle(.secondary)
            .accessibilityIdentifier("settings.reading.empty")
        } else {
          let reading = report.items.filter { $0.origin == .reading }
          let shown = Array(reading.prefix(2)) + report.items.filter { $0.origin == .owner }
          ForEach(shown, id: \.key) { row in
            Text(verbatim: row.summary)
              .accessibilityIdentifier("settings.reading.summary." + row.key)
          }
          if reading.count > 2 { Text(R.count("more_sources", reading.count - 2)).foregroundStyle(.secondary) }
        }
      } else {
        Text(R.label("refresh_error")).foregroundStyle(.secondary)
      }
    }
    .font(.callout)
    .fixedSize(horizontal: false, vertical: true)
  }
}

@MainActor
struct NativeReadingReceipts: View {
  private struct Filter: Equatable {
    var days = "1"
    var stage = ""
    var model = ""
    var revision = 0
    var isToday: Bool { days == "1" && stage.isEmpty && model.isEmpty }
  }
  private struct Results {
    let report: GetReadingReceiptsResponse
    let history: GetReadingHistoryResponse?
  }

  let scope: NativeMarketScope
  @Binding var today: GetReadingReceiptsResponse?
  let close: () -> Void
  @State private var filter = Filter()
  @StateObject private var results = NativeMarketResource<Results>()

  private var models: [String] {
    var names = results.value?.report.models ?? today?.models ?? []
    if !filter.model.isEmpty && !names.contains(filter.model) { names.append(filter.model) }
    return names
  }

  var body: some View {
    NativeMarketSheet(title: R.label("receipts"), busy: false, close: close) {
      HStack {
        Picker(R.label("dates"), selection: $filter.days) {
          Text(R.label("today")).tag("1")
          Text(R.label("week")).tag("7")
        }
        .pickerStyle(.segmented).labelsHidden().frame(maxWidth: 235)
        .accessibilityIdentifier("settings.reading.days")
        Spacer()
        Button(sessionText("computer_refresh")) { filter.revision += 1 }
          .accessibilityIdentifier("settings.reading.receipts.refresh")
      }
      HStack {
        Picker(R.label("stage"), selection: $filter.stage) {
          Text(R.label("all_stage")).tag("")
          ForEach(["judge", "digest", "deep", "history"], id: \.self) { key in
            Text(R.stage(key)).tag(key)
          }
        }
        .frame(width: 170)
        .accessibilityIdentifier("settings.reading.stage")
        Picker(sessionText("setup_model"), selection: $filter.model) {
          Text(R.label("all_model")).tag("")
          ForEach(models, id: \.self) { name in Text(verbatim: name).tag(name) }
        }
        .accessibilityIdentifier("settings.reading.model")
      }
      .labelsHidden()
      if results.loading {
        ProgressView(sessionText("connect_loading")).controlSize(.small)
      } else if let error = results.error {
        NativeMarketFailure(message: error)
      } else if let value = results.value {
        receipt(value.report, value.history)
      }
    } footer: { EmptyView() }
    .task(id: filter) { await load(filter) }
  }

  private func load(_ request: Filter) async {
    await results.load(scope, "reading_refresh_error") {
      async let report = scope.connection(CoreAPI.getReadingReceipts(
        days: request.days, stage: request.stage.isEmpty ? nil : request.stage,
        model: request.model.isEmpty ? nil : request.model))
      let history = request.stage == "history" ? try? await scope.connection(CoreAPI.getReadingHistory()) : nil
      let value = try await report
      try scope.check(writing: true)
      guard request == filter else { throw CancellationError() }
      if request.isToday { today = value }
      return Results(report: value, history: history)
    }
  }

  @ViewBuilder private func receipt(_ report: Report, _ history: GetReadingHistoryResponse?) -> some View {
    let date = report.from == report.through ? report.from : report.from + " – " + report.through
    if report.items.isEmpty {
      Text(verbatim: date).font(.caption).foregroundStyle(.secondary)
      Text(R.label("no_match")).nativeMarketCard().accessibilityIdentifier("settings.reading.noMatch")
    } else {
      Text(verbatim: R.join(date, report.totals.amount))
        .font(.callout).foregroundStyle(.secondary)
        .accessibilityIdentifier("settings.reading.totals")
      let reading = report.items.filter { $0.origin == .reading }
      if !reading.isEmpty {
        let total = report.totals.reading
        Text(verbatim: R.join(R.label("background"), R.count("messages", total.messages), total.volume, total.price))
          .font(.headline).accessibilityIdentifier("settings.reading.background")
        ForEach(reading, id: \.key) { row in item(row, history) }
      }
      ForEach(report.items.filter { $0.origin == .owner }, id: \.key) { row in item(row, history) }
    }
  }

  private func item(_ row: Report.Item, _ history: GetReadingHistoryResponse?) -> some View {
    let meta = [row.tokens, row.measurements, row.progress(history)].filter { !$0.isEmpty }.joined(separator: "\n")
    return VStack(alignment: .leading, spacing: 5) {
      Text(verbatim: row.sourceName).font(.headline)
      if !row.result.isEmpty { Text(verbatim: row.result).font(.callout) }
      Text(verbatim: row.amount).font(.callout)
      if !meta.isEmpty { Text(verbatim: meta).font(.caption).foregroundStyle(.secondary) }
    }
    .fixedSize(horizontal: false, vertical: true)
    .nativeMarketCard()
    .accessibilityElement(children: .combine)
    .accessibilityIdentifier("settings.reading.row." + row.key)
  }
}
