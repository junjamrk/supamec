import AppKit
import Foundation
import SupaMecAPI
@testable import SupaMecClient

extension NativeSessionCheck {
  func checkReading(_ name: String, reader: CoreInbox) async throws {
    try check(environment["MEC_NETWORK_DISABLED"] == "1", "Isolated reading check required")
    try check(WorkbenchThemeStore.shared.active.isDark == (environment["CHECK_VARIANT"] == "dark"), "Color theme")
    try check(window.contentView?.bounds.width == (environment["CHECK_VARIANT"] == "1100" ? 1100 : 1440), "Content width")
    try await announceAccessibility()
    switch name {
    case "connect-welcome": try await firstProvider()
    case "connect-history": try await sourceHistory()
    case "connect-briefing": try await readingBriefing()
    case "connect-limits": try await readingLimits()
    case "connect-programs": try await programStatus()
    default: throw CoreError.badResponse
    }
  }

  func awaitReading(_ label: String, _ ready: () throws -> Bool) async throws {
    for _ in 0..<60 {
      if try ready() { return }
      try await wait(0.12)
    }
    throw NSError(domain: "ReadingCheck", code: 1, userInfo: [NSLocalizedDescriptionKey: label])
  }

  func checkedSheet() async throws -> NSWindow {
    try await awaitReading("Waiting for a sheet") { self.window.attachedSheet != nil }
    try await wait(0.4)
    guard let panel = window.attachedSheet, panel.sheetParent === window else { throw CoreError.forbidden }
    try await announceAccessibility()
    return panel
  }

  func hasText(_ value: String, in root: NSObject? = nil) -> Bool {
    elements(in: root).flatMap(\.text).contains { $0.contains(value) }
  }

  func changeText(_ id: String, value: String, in panel: NSWindow) async throws {
    try await clickCenter(id, in: panel)
    guard let editor = panel.firstResponder as? NSTextView else {
      throw NSError(domain: "ReadingCheck", code: 2, userInfo: [NSLocalizedDescriptionKey: "Expected editable " + id])
    }
    editor.selectAll(nil)
    editor.insertText(value, replacementRange: NSRange(location: NSNotFound, length: 0))
    try await wait()
  }

  // Sheets use a transparent backing store above AppKit's own material.
  func captureSheet(_ name: String, panel: NSWindow) throws {
    guard let view = panel.contentView, panel.sheetParent === window else { throw CoreError.forbidden }
    view.layoutSubtreeIfNeeded()
    view.displayIfNeeded()
    guard let bitmap = view.bitmapImageRepForCachingDisplay(in: view.bounds),
          let graphics = NSGraphicsContext(bitmapImageRep: bitmap) else { throw CoreError.badResponse }
    view.cacheDisplay(in: view.bounds, to: bitmap)
    NSGraphicsContext.saveGraphicsState()
    NSGraphicsContext.current = graphics
    panel.effectiveAppearance.performAsCurrentDrawingAppearance {
      NSColor.windowBackgroundColor.setFill()
      NSRect(x: 0, y: 0, width: bitmap.pixelsWide, height: bitmap.pixelsHigh).fill(using: .destinationOver)
    }
    NSGraphicsContext.restoreGraphicsState()
    try save(bitmap, name)
  }

  func firstProvider() async throws {
    let welcome = try await find("chief.connect")
    try check(welcome.text.contains(sessionText("intake_welcome")), "First connection heading")
    _ = try await find("chief.reading.none")
    try capture("welcome")
    try await press("chief.connect.program")
    _ = try await find("settings.program.scan")
    try await wait()
    try capture("no-programs")
    try await press("pinned.chief")
    try await press("chief.connect.model")
    _ = try await find("settings.model.add")
    try await wait()
    try capture("models-empty")
    try await checkFreshReceipts()
    try await press("settings.model.add")
    let panel = try await checkedSheet()
    guard let url = environment["CHECK_PROVIDER"], URL(string: url)?.host == "127.0.0.1" else { throw CoreError.forbidden }
    let catalog = try await client.send(CoreAPI.connectionCatalog())
    try check(catalog.presets.count == 43, "Complete provider catalog")
    guard let preset = catalog.presets.first(where: { $0.endpoints.count > 1 }) else { throw CoreError.badResponse }
    try await chooseReading("settings.provider.preset", title: preset.name, in: panel)
    _ = try await find("settings.provider.endpoint", in: panel)
    try captureSheet("preset", panel: panel)
    try await chooseReading("settings.provider.preset", title: sessionText("connect_custom"), in: panel)
    try await changeText("settings.provider.url", value: url + "/chat/completions", in: panel)
    try captureSheet("provider-step1", panel: panel)
    try await press("settings.provider.next", in: panel)
    _ = try await find("settings.provider.name", in: panel)
    try await changeText("settings.provider.name", value: "Loopback", in: panel)
    try captureSheet("provider-step2", panel: panel)
    let secret = String(decoding: FileHandle.standardInput.readDataToEndOfFile(), as: UTF8.self)
    try check(secret.count == 48, "Missing fixture value")
    try await changeText("settings.providerKey", value: secret, in: panel)
    try await press("settings.provider.models", in: panel)
    let trust = try await find("settings.provider.trust", in: panel)
    try check(trust.text.contains(sessionText("connect_trust")), "Trust statement must be visible")
    try check(hasText("fixture-a", in: panel), "Discovered the fixture model")
    try await press("settings.provider.reading", in: panel)
    try check(!hasText(sessionText("connect_trust"), in: panel), "Trust statement stayed visible")
    try await press("settings.provider.reading", in: panel)
    try captureSheet("provider-step3", panel: panel)
    try await press("settings.provider.save", in: panel)
    try await awaitReading("Provider saved") { self.window.attachedSheet == nil }
    try await exchange("provider-added")
    let saved = try await client.send(CoreAPI.listConnections())
    guard let provider = saved.providers.first else { throw CoreError.badResponse }
    let test = "settings.model.test." + provider.id
    _ = try await find(test)
    try capture("provider-saved")
    try await press("pinned.chief")
    _ = try await find("chief.input")
    try await wait()
    try check(!controls().contains { $0.identifier == "chief.connect" || $0.identifier == "chief.reading.none" },
              "Welcome did not clear after selecting both sources")
    try await changeText("chief.input", value: "Reply 1462", in: window)
    try await press("chief.send")
    try await awaitReading("Chief did not answer") { self.hasText("Fixture reply 1462") }
    try capture("connected")
    try await exchange("chief-answer")
    navigation.showBrain(.learning)
    try await awaitReading("Missing decision history") { self.hasText(sessionText("intake_gate_measured")) }
    try await wait()
    try capture("decision-activity")
    navigation.showSettings(.assistants)
    try await awaitReading("Provider name on assistant") { self.hasText("Loopback") }
    try check(!hasText("provider:" + provider.id), "Raw provider identifier visible")
    try capture("name-in-assistants")
    try await press("settings.tab.models")
    try await reviewConnection(provider)
    try await press(test)
    _ = try await find("settings.model.result")
    try capture("provider-tested")
    try await press("settings.model.remove." + provider.id)
    let removal = try await checkedSheet()
    try captureSheet("confirm-remove", panel: removal)
    guard let remove = buttons(in: removal.contentView!).first(where: { $0.title == sessionText("connect_remove") }),
          remove.isEnabled, remove.window === removal else { throw CoreError.badResponse }
    remove.performClick(nil)
    try await wait()
    try await awaitReading("Remove provider") { self.window.attachedSheet == nil && !self.controls().contains { $0.identifier == test } }
    try await exchange("provider-removed")
    try await press("pinned.chief")
    _ = try await find("chief.connect")
    try capture("after-removal")
    print("PASS Mac welcome, 43 presets, trusted reading, chief reply, benchmark history, edit, comparison and removal")
  }

  func reviewConnection(_ provider: AddConnectionResponse) async throws {
    try await press("settings.model.manage." + provider.id)
    let editor = try await checkedSheet()
    try check(hasText(provider.baseUrl, in: editor), "Editing existing endpoint")
    try captureSheet("edit-url", panel: editor)
    try await press("settings.provider.next", in: editor)
    _ = try await find("settings.provider.clear", in: editor)
    try check(hasText(sessionText("connect_secret_keep"), in: editor), "Existing key can be retained")
    try await changeText("settings.provider.name", value: "Loopback 2", in: editor)
    try captureSheet("edit-key", panel: editor)
    try await press("settings.provider.models", in: editor)
    _ = try await find("settings.provider.trust", in: editor)
    try check(hasText("fixture-a", in: editor), "Model preserved")
    try captureSheet("edit-model", panel: editor)
    try await press("settings.provider.save", in: editor)
    try await awaitReading("Provider updated") {
      self.window.attachedSheet == nil && self.hasText("Loopback 2")
        && self.controls().contains { $0.identifier == "settings.model.use.reading" && $0.enabled }
    }
    try await press("settings.model.use.reading")
    let reader = try await checkedSheet()
    _ = try await find("settings.assignment.trust", in: reader)
    try captureSheet("reader", panel: reader)
    try await press("settings.sheet.close", in: reader)
    try await awaitReading("Reading assignment dismissed") { self.window.attachedSheet == nil }
    try await press("settings.model.use.shadow")
    let comparison = try await checkedSheet()
    try await chooseReading("settings.assignment.choice", title: "Loopback 2 · fixture-b", in: comparison)
    _ = try await find("settings.assignment.trust", in: comparison)
    try captureSheet("shadow", panel: comparison)
    try await press("settings.assignment.save", in: comparison)
    try await awaitReading("Saved comparison choice") { self.window.attachedSheet == nil && self.hasText("Loopback 2 · fixture-b") }
    try await exchange("shadow-selected")
  }
}
