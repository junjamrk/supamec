import AppKit
import Foundation
import SupaMecAPI
@testable import SupaMecClient

extension NativeSessionCheck {
  func revealReading(_ id: String, in panel: NSWindow? = nil) async throws {
    let host = panel ?? window!
    guard host === window || host.sheetParent === window, let view = host.contentView else { throw CoreError.forbidden }
    let item = try await find(id, in: host)
    guard let frame = item.frame, !frame.isEmpty else { return }
    let target = host.convertFromScreen(frame)
    let candidates = scrollViews(in: view).filter { scroll in
      let box = scroll.convert(scroll.bounds, to: nil)
      return scroll.window === host && box.minX <= target.midX && box.maxX >= target.midX && box.height > 80
    }
    for scroll in candidates {
      guard let document = scroll.documentView, document.bounds.height > scroll.contentSize.height else { continue }
      let place = document.convert(target, from: nil)
      if document.bounds.intersects(place) {
        document.scrollToVisible(place.insetBy(dx: 0, dy: -100))
        try await wait()
        return
      }
    }
  }

  func chooseReading(_ id: String, title: String, in panel: NSWindow) async throws {
    guard panel.sheetParent === window else { throw CoreError.forbidden }
    let item = try await find(id, in: panel)
    @MainActor final class Choice { var selected = false; var names: [String] = [] }
    let captured = Choice()
    // SwiftUI exposes a popup accessibility node and builds its NSMenu on demand.
    let center = NotificationCenter.default
    let observer = center.addObserver(forName: NSMenu.didBeginTrackingNotification, object: nil, queue: .main) { note in
      MainActor.assumeIsolated {
        guard let menu = note.object as? NSMenu, panel.sheetParent === self.window else { return }
        captured.names = menu.items.map(\.title)
        let index = menu.items.firstIndex { $0.title == title }
        RunLoop.main.perform(inModes: [.eventTracking, .default]) {
          MainActor.assumeIsolated {
            menu.cancelTrackingWithoutAnimation()
            if let index {
              menu.performActionForItem(at: index)
              captured.selected = true
            }
          }
        }
      }
    }
    defer { center.removeObserver(observer) }
    try check(item.enabled, "Picker disabled " + id)
    _ = item.press()
    try await wait(0.5)
    if !captured.selected { print("Picker", id, item.role, captured.names) }
    try check(captured.selected, "Could not select " + id)
  }

  func sourceHistory() async throws {
    navigation.showSettings(.market)
    let install = "settings.installSource.slack.user"
    try await awaitReading("Before install estimate") { self.hasText("22,000") }
    try await revealReading(install)
    try capture("before-install")
    try await press("settings.installSource.feishu.larkagentx")
    let consent = try await checkedSheet()
    let estimate = try await find("settings.sourceEstimate.feishu.larkagentx", in: consent)
    try check(estimate.text.contains { $0.contains("22,000") }, "Estimate in confirmation")
    try captureSheet("confirm-estimate", panel: consent)
    try await press("settings.sheet.close", in: consent)
    try await exchange("archive-start")
    try await press(install)
    try await wait(1.6)
    try await exchange("archive-imported")
    try await press("settings.tab.sources")
    let progress = sessionText("intake_progress", ["total": "224", "judged": "0", "digested": "0"])
    try await awaitReading("Archive progress and no reader") {
      self.hasText(progress) && self.hasText(sessionText("intake_status_none"))
    }
    try capture("source-without-reader")
    try await exchange("archive-continue")
    try await press("settings.tab.market")
    try await press("settings.tab.sources")
    try await awaitReading("Completed history") {
      self.hasText(sessionText("intake_complete", ["total": "224"])) && !self.hasText(sessionText("intake_status_none"))
    }
    try capture("history-done")
    guard let group = navigation.rows.first(where: { $0.kind == .group && $0.source?.id == "slack" }) else {
      throw CoreError.badResponse
    }
    navigation.open(group.id)
    for pin in [true,false] {
      try await press("room.reading.depth")
      let editor = try await checkedSheet()
      _ = try await find("room.reading.reason", in: editor)
      if pin { try captureSheet("depth", panel: editor) }
      try await chooseReading("room.reading.choice", title: sessionText(pin ? "intake_level_judge" : "intake_automatic"), in: editor)
      try await press("room.reading.save", in: editor)
      try await awaitReading("Reading editor close") { self.window.attachedSheet == nil }
      try await exchange(pin ? "depth-pinned" : "depth-auto")
      _ = try await find("room.reading.depth")
      let pinned = sessionText("intake_pinned", ["level": sessionText("intake_level_judge")])
      try await awaitReading("Visible depth") { self.hasText(pinned) == pin }
      try capture(pin ? "pinned" : "automatic")
    }
    print("PASS Mac estimate, no-reader status, 224 historical messages, pin and automatic depth without changing sending")
  }

  func programStatus() async throws {
    try await press("chief.connect.program")
    let visibility = "settings.program.visibility.codex"
    let scan = "settings.program.scan"
    _ = try await find(visibility)
    try await awaitReading("Program read capability") { self.hasText(sessionText("connect_can_read")) }
    try capture("programs")
    try await press(visibility)
    try await exchange("hidden")
    try await awaitReading("Show hidden program") { self.controls().contains { $0.identifier == visibility && $0.enabled } }
    try capture("hidden")
    try await press(visibility)
    try await exchange("visible")
    for (step, label, command) in [
      ("missing", "connect_adapter_missing", "npm install -g @agentclientprotocol/codex-acp"),
      ("logout", "connect_signed_out", "codex login")
    ] {
      try await awaitReading("Probe enabled") { self.controls().contains { $0.identifier == scan && $0.enabled } }
      try await press(scan)
      try await awaitReading("Program state " + step) { self.hasText(sessionText(label)) && self.hasText(command) }
      try capture("programs-" + step)
      try await exchange(step)
    }
    try await press(scan)
    _ = try await find("settings.program.visibility.opencode")
    try capture("new-program")
    try await press("settings.tab.models")
    try await press("settings.model.use.reading")
    let warning = try await checkedSheet()
    try await chooseReading("settings.assignment.choice", title: "Claude Code", in: warning)
    _ = try await find("settings.assignment.notice", in: warning)
    let save = try await find("settings.assignment.save", in: warning)
    try check(!save.enabled, "A CLI subscription requires an explicit decision")
    try captureSheet("subscription-notice", panel: warning)
    try await press("settings.sheet.close", in: warning)
    try await exchange("unconfirmed")
    for (label, id, event) in [("Codex", "codex", "program-chief"), ("Claude Code", "claude", "claude-chief")] {
      if id == "claude" { navigation.showSettings(.models) }
      try await press("settings.model.use.thinking")
      let setup = try await checkedSheet()
      try await chooseReading("settings.assignment.choice", title: label, in: setup)
      try await changeText("settings.assignment.model", value: "fixture-a", in: setup)
      try captureSheet("select-" + id, panel: setup)
      try await press("settings.assignment.save", in: setup)
      try await awaitReading("Assignment sheet close") { self.window.attachedSheet == nil }
      try await press("pinned.chief")
      _ = try await find("chief.reading.none")
      try check(!controls().contains { $0.identifier == "chief.connect" }, "Chief should be ready")
      let question = "Reply " + id + " 892"
      try await changeText("chief.input", value: question, in: window)
      try await press("chief.send")
      try await awaitReading("ACP reply from " + label) { self.hasText("Fixture completed: " + question) }
      try capture("chief-" + id)
      try await exchange(event)
    }
    try await dockTasks()
    print("PASS Mac programs on PATH, missing adapter, signed out, new program, unconfirmed subscription, two Chief replies and two Dock tasks")
  }

  func dockTasks() async throws {
    guard let workspace = environment["CHECK_WORKSPACE"],
          let home = environment["HOME"], !workspace.isEmpty,
          URL(fileURLWithPath: home).deletingLastPathComponent().standardizedFileURL.path ==
            URL(fileURLWithPath: workspace).deletingLastPathComponent().deletingLastPathComponent().standardizedFileURL.path
    else { throw CoreError.forbidden }
    let programs = try await client.send(CoreAPI.listPrograms()).programs
    for id in ["codex", "claude-code"] {
      guard let spec = programs.first(where: { $0.id == id })?.specId else { throw CoreError.badResponse }
      try await press("dock." + spec)
      try check(navigation.current?.specId == spec, "Wrong program in Dock")
      try await wait(0.8)
      try await changeText("assistant.cwd", value: workspace, in: window)
      let question = "Dock run " + id
      try await changeText("assistant.message", value: question, in: window)
      try await press("assistant.create")
      try await awaitReading("Dock task from " + id) { self.hasText("Fixture completed: " + question) }
      try capture(id == "codex" ? "codex-task" : "claude-task")
    }
    try await exchange("dock-tasks")
  }
}
