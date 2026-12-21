import AppKit
import Foundation
import SupaMecAPI
@testable import SupaMecClient

private let prefix = "settings.reading."

extension NativeSessionCheck {
  func checkFreshReceipts() async throws {
    _ = try await find(prefix + "empty")
    try await press(prefix + "receipts")
    let receipt = try await checkedSheet()
    _ = try await find(prefix + "noMatch", in: receipt)
    try captureSheet("receipt-empty", panel: receipt)
    try await press("settings.sheet.close", in: receipt)
    try await awaitReading("Empty receipt closed") { self.window.attachedSheet == nil }
    try await press(prefix + "limits")
    let panel = try await checkedSheet()
    let live = prefix + "limit.subscriptionPercent"
    let history = prefix + "limit.subscriptionHistoryPercent"
    try await revealReading(history, in: panel)
    try await changeText(live, value: "80", in: panel)
    try await changeText(history, value: "20", in: panel)
    _ = try await find(prefix + "share", in: panel)
    let save = try await find(prefix + "save", in: panel)
    try check(!save.enabled, "Invalid share should not be saved")
    try captureSheet("invalid-share", panel: panel)
    try await changeText(live, value: "10", in: panel)
    try await changeText(history, value: "2", in: panel)
    let daily = prefix + "limit.dailyTokens"
    try await revealReading(daily, in: panel)
    try await changeText(daily, value: "12345", in: panel)
    // Simulate a second client writing between open and save, using this same isolated Core.
    let other = try await client.send(CoreAPI.updateReadingLimits(.init(dailyTokens: 501000)))
    try check(other.settings.subscriptionPercent == 10 && other.settings.subscriptionHistoryPercent == 2, "Share changed")
    try await press(prefix + "save", in: panel)
    let stale = try await find(prefix + "error", in: panel)
    try check(stale.text.contains(sessionText("connect_changed")), "Missing stale settings warning")
    let current = try await client.send(CoreAPI.getReadingLimits())
    try check(current.revision == other.revision && current.settings.dailyTokens == 501000, "Lost a concurrent edit")
    try captureSheet("conflict", panel: panel)
    try await press("settings.sheet.close", in: panel)
    try await awaitReading("Stale settings closed") { self.window.attachedSheet == nil }
    try await press(prefix + "limits")
    let next = try await checkedSheet()
    try check(hasText("501000", in: next), "Reopened the previous revision")
    try await changeText(daily, value: "500000", in: next)
    try await press(prefix + "save", in: next)
    try await awaitReading("Updated daily allowance") { self.window.attachedSheet == nil }
    let saved = try await client.send(CoreAPI.getReadingLimits())
    try check(saved.settings.dailyTokens == 500000, "Latest settings were not saved")
    print("PASS Mac empty receipt, invalid subscription split blocked, stale edit refused and new revision saved")
  }

  private func status(_ mode: String) async throws {
    let state = try await find(prefix + "mode." + mode)
    let limits = try await client.send(CoreAPI.getReadingLimits())
    let live = limits.current.first { $0.pool == limits.pool && $0.lane == .live }
    if let live, let ceiling = live.ceiling {
      let label = state.text.joined()
      try check(label.contains(NativeReadingText.number(live.used)) && label.contains(NativeReadingText.number(ceiling)),
                "Stale allowance: " + label)
      try check(live.mode.rawValue == mode, "Mode differs from API")
    }
  }

  private func limit(_ mode: String, _ ratio: Double? = nil) async throws {
    let limits = try await client.send(CoreAPI.getReadingLimits())
    let live = limits.current.first { $0.pool == limits.pool && $0.lane == .live }
    guard let used = live?.used else { throw CoreError.badResponse }
    let cap = ratio.map { Int(used / $0) } ?? 500000
    try await press(prefix + "limits")
    let panel = try await checkedSheet()
    if mode == "no_deep" {
      try captureSheet("limits", panel: panel)
      try await revealReading(prefix + "limit.windowMinutes", in: panel)
      try captureSheet("subscription-limits", panel: panel)
      try await revealReading(prefix + "limit.dailyTokens", in: panel)
    }
    try await changeText(prefix + "limit.dailyTokens", value: String(cap), in: panel)
    try await press(prefix + "save", in: panel)
    try await awaitReading("Saved budget") { self.window.attachedSheet == nil }
    try await status(mode)
    let after = try await client.send(CoreAPI.getReadingLimits())
    try check(after.settings.dailyTokens == cap, "Limit was not saved")
    try capture(mode)
  }

  private func checkChanges(_ name: String) async throws {
    try await press(prefix + "changes")
    let panel = try await checkedSheet()
    let limits = try await client.send(CoreAPI.getReadingLimits())
    let ids = controls(in: panel).map(\.identifier)
    try check(ids.filter { $0.hasPrefix(prefix + "change.") }.count == limits.changes.count, "Missing change rows")
    try check(ids.filter { $0.hasPrefix(prefix + "wait.") }.count == limits.waiting.count, "Missing waits")
    if name == "waiting" { try check(!limits.waiting.isEmpty, "Expected pending rows") }
    try captureSheet(name, panel: panel)
    try await press("settings.sheet.close", in: panel)
  }

  private func compare(_ panel: NSWindow, days: String = "1", stage: String? = nil, model: String? = nil) async throws {
    let report = try await client.send(CoreAPI.getReadingReceipts(days: days, stage: stage, model: model))
    let labels = NativeReadingText.count
    guard !report.items.isEmpty else {
      _ = try await find(prefix + "noMatch", in: panel)
      return
    }
    let totals = try await find(prefix + "totals", in: panel)
    let header = totals.text.joined()
    try check(header.contains(report.from) && header.contains(labels("calls", report.totals.calls)), "Filtered total: " + header)
    let visible = controls(in: panel).filter { $0.identifier.hasPrefix(prefix + "row.") }
    try check(visible.count == report.items.count, "Source count")
    for row in report.items {
      let key = row.source ?? row.origin.rawValue
      let control = try await find(prefix + "row." + key, in: panel)
      let line = control.text.joined()
      var expected = [labels("calls", row.calls)]
      if row.source != nil { expected.append(labels("messages", row.messages)) }
      if row.calls > row.unreported {
        expected += [labels("input",row.input),labels("output",row.output),
                     labels(row.unreported > 0 ? "known_tokens" : "tokens", row.input + row.output)]
      }
      for (kind, value) in [("tasks",row.tasks), ("links",row.links), ("changes",row.changes),
                            ("deadlines",row.deadlines), ("cached",row.cached), ("estimated",row.estimated),
                            ("unreported",row.unreported)] where value > 0 {
        expected.append(labels(kind, value))
      }
      for text in expected { try check(line.contains(text), "Missing " + text + " in " + line) }
      if let cost = row.costUsd {
        let decimal = cost.formatted(.number.locale(Locale(identifier:"en_US")).precision(.fractionLength(2...8)))
        try check(line.contains(decimal), "Expected price: " + decimal)
      }
      print("PASS receipt", days, stage ?? "all", model ?? "all", key, row.calls, row.input, row.output)
    }
  }

  private func filters() async throws {
    try await press(prefix + "receipts")
    let panel = try await checkedSheet()
    try await compare(panel)
    try captureSheet("receipt", panel: panel)
    try await revealReading(prefix + "row.owner", in: panel)
    try captureSheet("receipt-owner", panel: panel)
    try await revealReading(prefix + "days", in: panel)
    let week = sessionText("reading_week")
    guard let seven = elements(in: panel).first(where: { $0.label == week && $0.role == "AXRadioButton" }) else {
      print("Days", elements(in: panel).filter { $0.text.contains(week) }.map { [$0.role, $0.identifier] })
      throw CoreError.badResponse
    }
    func segments(in view: NSView) -> [NSSegmentedControl] {
      if let control = view as? NSSegmentedControl { return [control] }
      return view.subviews.flatMap(segments)
    }
    if let bar = segments(in: panel.contentView!).first(where: {
      $0.window === panel && $0.segmentCount == 2 && $0.label(forSegment: 1) == week
    }) {
      bar.selectedSegment = 1
      try check(bar.sendAction(bar.action, to: bar.target), "Week selector")
    } else {
      print("Week control", type(of: seven.object), seven.frame ?? .zero)
      _ = seven.press()
    }
    try await wait(0.5)
    try await compare(panel, days: "7")
    for stage in ["judge","deep","history","digest"] {
      try await chooseReading(prefix + "stage", title: NativeReadingText.stage(stage), in: panel)
      try await compare(panel, days: "7", stage: stage)
      try captureSheet("filter-" + stage, panel: panel)
    }
    try await chooseReading(prefix + "model", title: "fixture-a", in: panel)
    try await compare(panel, days: "7", stage: "digest", model: "fixture-a")
    try captureSheet("filtered", panel: panel)
    try await chooseReading(prefix + "model", title: "fixture-b", in: panel)
    try await compare(panel, days: "7", stage: "digest", model: "fixture-b")
    try captureSheet("no-match", panel: panel)
    try await chooseReading(prefix + "stage", title: sessionText("reading_all_stage"), in: panel)
    try await compare(panel, days: "7", model: "fixture-b")
    try captureSheet("owner", panel: panel)
    try await press("settings.sheet.close", in: panel)
  }

  func readingLimits() async throws {
    navigation.showSettings(.models)
    try await status("full")
    try capture("full")
    try await limit("no_deep",0.5)
    try await exchange("lowered")
    try await limit("slow",0.64)
    try await exchange("decelerated")
    try await limit("judge",0.75)
    try await exchange("reserved")
    try await limit("rules",1)
    try check(hasText(sessionText("reading_rules")), "Rules-only notice")
    try await exchange("exhausted")
    try await press(prefix + "refresh")
    try await wait(0.5)
    try await checkChanges("waiting")
    try await press(prefix + "toggle")
    try await status("paused")
    try await exchange("suspended")
    try await limit("paused")
    try await press(prefix + "toggle")
    try await exchange("caught-up")
    try await press(prefix + "refresh")
    try await wait(0.6)
    try await status("full")
    let source = try await find(prefix + "summary.slack")
    let row = source.text.joined()
    let report = try await client.send(CoreAPI.getReadingReceipts(days: "1"))
    guard let slack = report.items.first(where: { $0.source == "slack" }) else { throw CoreError.badResponse }
    for (key, value) in [("messages",slack.messages), ("tasks",slack.tasks), ("links",slack.links),
                        ("changes",slack.changes), ("tokens",slack.input + slack.output)] {
      try check(value > 0 && row.contains(NativeReadingText.count(key, value)), "Summary mismatch: " + row)
    }
    if environment["CHECK_VARIANT"] == "dark" { _ = try await find(prefix + "estimate") }
    try capture("restored")
    try await filters()
    try await checkChanges("changes")
    try await exchange("read-receipts")
    print("PASS Mac four depth reductions, waiting, pause and recovery. Daily and weekly receipts match every API row")
  }
}
