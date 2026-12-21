import AppKit
import Foundation
import SupaMecAPI
@testable import SupaMecClient

extension NativeSessionCheck {
  func readingBriefing() async throws {
    guard let chief = environment["CHECK_READING_CHIEF"], let background = environment["CHECK_READING_BACKGROUND"],
          let day = environment["CHECK_READING_DAY"], let id = environment["CHECK_READING_ID"],
          let room = environment["CHECK_READING_SESSION"], let run = environment["CHECK_READING_RUN"] else {
      throw CoreError.badResponse
    }
    func notes(_ kind: String) -> [Element] {
      controls().filter { $0.identifier.hasPrefix("briefing.note." + kind + ".") }
    }
    func issue(_ name: String) async throws {
      try await awaitReading("Expected one published usage note in " + name) { notes("usage").count == 1 }
      let usage = notes("usage")[0]
      let label = usage.text.joined(separator: " ")
      try check(label.contains(chief) && label.contains(background) && label.contains(day), "Brief numbers: " + label)
      try check(notes("depth").count == 1 && notes("limit").count >= 1, "Missing depth or limit")
      try check(notes("depth")[0].text.joined().contains(L10n.isEnglish ? "Pinned" : "已固定"), "Pin note")
      if environment["CHECK_VARIANT"] == "dark" {
        try check(label.contains("未报告") && label.contains("估算"), "Missing estimate or unreported label")
      }
      try await wait()
      try capture(name)
      print("PASS", name, label)
    }
    try await issue("chief")
    try check(notes("limit").count == 2, "Missing pending pause")
    try await press(notes("usage")[0].identifier)
    _ = try await find("settings.reading.summary.slack")
    try await press("pinned.chief")
    try await press("briefing.open")
    try await issue("briefing")
    try await press(notes("depth")[0].identifier)
    try await awaitReading("Depth should open the right conversation") { self.navigation.current?.id == room }
    _ = try await find("room.reading.depth")
    try await press("pinned.chief")
    let row = "automation.row." + id
    try await revealReading(row)
    let waiting = nativeRoutineWait("paused")
    let amount = sessionText("reading_tokens", ["n": run])
    try await awaitReading("Waiting and amount in task list") { self.hasText(amount) && self.hasText(waiting) }
    try capture("tasks")
    guard let spec = navigation.chief?.specId else { throw CoreError.badResponse }
    navigation.sheet = .setup(spec)
    let assistant = try await checkedSheet()
    try await revealReading(row, in: assistant)
    try check(hasText(amount, in: assistant) && hasText(waiting, in: assistant), "Scoped task list")
    try captureSheet("assistant-tasks", panel: assistant)
    try await press("setup.close", in: assistant)
    try await awaitReading("Assistant setup close") { self.window.attachedSheet == nil }
    try await press(row)
    let panel = try await checkedSheet()
    let mean = try await find("automation.average." + id, in: panel)
    let status = try await find("automation.wait." + id, in: panel)
    try check(mean.text.joined().contains(amount), "Per-run average: " + mean.text.joined())
    try check(status.text.joined().contains(waiting), "Expected wait")
    try captureSheet("average", panel: panel)
    let historical = try await find("automation.usage.1", in: panel)
    try check(historical.text.joined().contains(amount), "Billed run")
    _ = try await find("automation.history.waiting.0", in: panel)
    try await revealReading("automation.usage.1", in: panel)
    try captureSheet("runs", panel: panel)
    try await press("automation.run." + id, in: panel)
    _ = try await find("automation.usage.2", in: panel)
    try check(!controls(in: panel).contains { ["automation.usage.0","automation.usage.1"].contains($0.identifier) },
              "Waiting runs should not be charged")
    try await exchange("read-routine")
    try await press("automation.receipt." + id, in: panel)
    _ = try await find("settings.reading.summary.slack")
    print("PASS published and pending notes, depth opens original room, receipts, task charges and manual wait")
  }
}
