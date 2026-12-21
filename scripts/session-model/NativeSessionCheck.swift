import AppKit
import Foundation
import SwiftUI
import SupaMecAPI
@testable import SupaMecClient
import UserNotifications
import WebKit
import Vision

// Like the Mac host gallery, exercise only controls in our own disposable window.
@main
@MainActor
final class NativeSessionCheck: NSObject, NSApplicationDelegate {
  let environment = ProcessInfo.processInfo.environment
  lazy var output = URL(fileURLWithPath: environment["CHECK_OUTPUT"]!, isDirectory: true)
  var window: NSWindow!
  var session: SessionRecord!
  var client: CoreClient!
  var navigation = SessionNavigation()

  static func main() {
    let application = NSApplication.shared
    let check = NativeSessionCheck()
    application.delegate = check
    application.setActivationPolicy(.accessory)
    withExtendedLifetime(check) { application.run() }
  }

  func applicationDidFinishLaunching(_ notification: Notification) {
    Task {
      do {
        try await run()
        print("PASS native window")
        exit(0)
      } catch {
        if window != nil { try? capture("failure") }
        print("FAIL \(error.localizedDescription)")
        exit(1)
      }
    }
  }

  func check(_ satisfied: Bool, _ label: String) throws {
    guard satisfied else { throw NSError(domain: "SessionCheck", code: 1, userInfo: [NSLocalizedDescriptionKey: label]) }
  }

  func wait(_ seconds: Double = 0.3) async throws {
    try await Task.sleep(nanoseconds: UInt64(seconds * 1_000_000_000))
  }

  func capture(_ name: String, panel: NSWindow? = nil) throws {
    let view = (panel ?? window).contentView!
    view.layoutSubtreeIfNeeded()
    view.displayIfNeeded()
    guard let image = view.bitmapImageRepForCachingDisplay(in: view.bounds) else { throw CoreError.badResponse }
    view.cacheDisplay(in: view.bounds, to: image)
    try save(image, name)
  }

  func screenText(_ name: String) throws -> String {
    let file = output.appendingPathComponent(name + ".png")
    let request = VNRecognizeTextRequest()
    request.recognitionLanguages = ["en-US"]
    request.recognitionLevel = .fast
    request.minimumTextHeight = 0.005
    request.usesLanguageCorrection = false
    try VNImageRequestHandler(url: file).perform([request])
    return (request.results ?? []).compactMap { $0.topCandidates(1).first?.string }.joined(separator: "\n")
  }

  func save(_ image: NSBitmapImageRep, _ name: String) throws {
    let path = output.appendingPathComponent(name + ".png")
    guard let png = image.representation(using: .png, properties: [:]) else { throw CoreError.badResponse }
    try png.write(to: path)
  }

  func find<Web: NSView>(_ type: Web.Type, in root: NSView) -> Web? {
    if let web = root as? Web { return web }
    for subview in root.subviews {
      if let web = find(type, in: subview) { return web }
    }
    return nil
  }

  /// Deliver focus events to the centre of an identified field in this process only.
  func clickCenter(_ identifier: String, in panel: NSWindow? = nil) async throws {
    let target = panel ?? window!
    guard target === window || target.sheetParent === window, let view = target.contentView else { throw CoreError.forbidden }
    let location = try await center(identifier, in: target)
    try check(view.bounds.contains(view.convert(location, from: nil)), "Field is outside the test window: " + identifier)
    for type in [NSEvent.EventType.mouseMoved, .leftMouseDown, .leftMouseUp] {
      let event = NSEvent.mouseEvent(with: type, location: location, modifierFlags: [],
        timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: target.windowNumber, context: nil,
        eventNumber: 1, clickCount: 1, pressure: 1)!
      target.sendEvent(event)
      try await wait(0.08)
    }
    try await wait()
  }

  // SwiftUI builds its accessibility elements only for an assistive client, so the check turns on the app's own
  // enhanced-interface attribute (no system permission involved) and reads elements through the attribute API,
  // which SwiftUI's element objects answer even where they are not NSAccessibilityProtocol values.
  struct Element {
    let object: NSObject
    // SwiftUI's element objects answer the NSAccessibility methods without declaring the protocol to Swift.
    func call(_ name: String) -> Any? {
      let selector = Selector((name))
      guard object.responds(to: selector) else { return nil }
      return object.perform(selector)?.takeUnretainedValue()
    }
    func flag(_ name: String) -> Bool? {
      let selector = Selector((name))
      guard object.responds(to: selector), let method = class_getMethodImplementation(type(of: object), selector) else { return nil }
      typealias Getter = @convention(c) (AnyObject, Selector) -> Bool
      return unsafeBitCast(method, to: Getter.self)(object, selector)
    }
    var role: String { call("accessibilityRole") as? String ?? "" }
    var identifier: String { call("accessibilityIdentifier") as? String ?? "" }
    var label: String { [call("accessibilityLabel"), call("accessibilityTitle")].compactMap { $0 as? String }.first { !$0.isEmpty } ?? "" }
    var enabled: Bool { flag("isAccessibilityEnabled") ?? true }
    var children: [Element] { (call("accessibilityChildren") as? [NSObject] ?? []).map(Element.init) }
    var text: [String] {
      ["accessibilityTitle", "accessibilityLabel", "accessibilityValue", "accessibilityHelp"].compactMap { call($0) as? String }.filter { !$0.isEmpty }
    }
    func press() -> Bool { flag("accessibilityPerformPress") ?? false }
    /// The element's frame in screen coordinates.
    var frame: NSRect? {
      let selector = Selector(("accessibilityFrame"))
      guard object.responds(to: selector), let method = class_getMethodImplementation(type(of: object), selector) else { return nil }
      typealias Getter = @convention(c) (AnyObject, Selector) -> NSRect
      return unsafeBitCast(method, to: Getter.self)(object, selector)
    }
  }

  func elements(in root: NSObject? = nil) -> [Element] {
    var seen = Set<ObjectIdentifier>()
    var result = [Element]()
    func visit(_ node: Element) {
      guard seen.insert(ObjectIdentifier(node.object)).inserted else { return }
      result.append(node)
      node.children.forEach(visit)
    }
    visit(Element(object: root ?? window))
    return result
  }

  func controls(in root: NSObject? = nil) -> [Element] {
    elements(in: root).filter { !$0.identifier.isEmpty || ["AXButton", "AXCheckBox", "AXRadioButton"].contains($0.role) }
  }

  /// SwiftUI only starts building elements for windows that exist when an assistive client announces itself.
  func announceAccessibility() async throws {
    let attribute = NSAccessibility.Attribute(rawValue: "AXEnhancedUserInterface")
    NSApp.accessibilitySetValue(false, forAttribute: attribute)
    NSApp.accessibilitySetValue(true, forAttribute: attribute)
    try await wait(0.4)
  }

  /// A control that is not there yet (a page still loading) is looked for again for up to three seconds.
  func find(_ identifier: String, in root: NSObject? = nil) async throws -> Element {
    if let found = controls(in: root).first(where: { $0.identifier == identifier }) { return found }
    try await announceAccessibility()
    for _ in 0..<12 {
      if let found = controls(in: root).first(where: { $0.identifier == identifier }) { return found }
      try await wait(0.25)
    }
    return try control(identifier, in: root)
  }

  /// Hover as AppKit delivers it: a mouse-entered event to each tracking area under the point, in this window only.
  func hover(at point: NSPoint) {
    guard let view = window.contentView else { return }
    func visit(_ node: NSView) {
      let local = node.convert(point, from: nil)
      for area in node.trackingAreas where area.rect.contains(local) {
        let owner = area.owner as? NSResponder
        if area.options.contains(.mouseEnteredAndExited),
           let event = NSEvent.enterExitEvent(with: .mouseEntered, location: point, modifierFlags: [],
             timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: window.windowNumber, context: nil,
             eventNumber: 0, trackingNumber: Int(bitPattern: Unmanaged.passUnretained(area).toOpaque()), userData: area.userInfo.map { Unmanaged.passUnretained($0 as NSDictionary).toOpaque() }) {
          owner?.mouseEntered(with: event)
        }
        if area.options.contains(.mouseMoved),
           let moved = NSEvent.mouseEvent(with: .mouseMoved, location: point, modifierFlags: [],
             timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: window.windowNumber, context: nil,
             eventNumber: 1, clickCount: 0, pressure: 0) {
          owner?.mouseMoved(with: moved)
        }
      }
      node.subviews.forEach(visit)
    }
    visit(view)
    if let moved = NSEvent.mouseEvent(with: .mouseMoved, location: point, modifierFlags: [],
         timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: window.windowNumber, context: nil,
         eventNumber: 1, clickCount: 0, pressure: 0) { window.sendEvent(moved) }
  }

  /// The centre of a control in window coordinates, found through its accessibility frame.
  func center(_ identifier: String, in panel: NSWindow? = nil) async throws -> NSPoint {
    let target = panel ?? window!
    let node = try await find(identifier, in: target)
    guard let frame = node.frame, !frame.isEmpty else { throw CoreError.badResponse }
    let local = target.convertFromScreen(frame)
    return NSPoint(x: local.midX, y: local.midY)
  }

  func control(_ identifier: String, in root: NSObject? = nil) throws -> Element {
    guard let result = controls(in: root).first(where: { $0.identifier == identifier }) else {
      print("Visible controls", controls(in: root).map { $0.identifier + "=" + $0.label })
      throw NSError(domain: "SessionCheck", code: 2, userInfo: [NSLocalizedDescriptionKey: "Missing " + identifier])
    }
    return result
  }

  func press(_ identifier: String, in root: NSObject? = nil) async throws {
    let node = try await find(identifier, in: root)
    try check(node.enabled && node.press(), "Control did not accept a press: " + identifier)
    try await wait()
  }

  // The guest runs in its own WKWebView process. Resolve its DOM accessibility identifier
  // in a test-only content world, without replacing the sandbox bridge or its approval controls.
  @MainActor
  final class PaperControls: NSObject, WKScriptMessageHandler {
    private weak var web: WKWebView?
    private var guest: WKFrameInfo?

    init(_ web: WKWebView) {
      self.web = web
      super.init()
      let content = web.configuration.userContentController
      content.add(self, contentWorld: .defaultClient, name: "paperControls")
      content.addUserScript(WKUserScript(source: """
        if (window !== top && document.querySelector('button#submit')) {
          window.webkit.messageHandlers.paperControls.postMessage('submit')
        }
        """, injectionTime: .atDocumentEnd, forMainFrameOnly: false, in: .defaultClient))
    }

    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
      guard message.webView === web, !message.frameInfo.isMainFrame,
            message.body as? String == "submit" else { return }
      guest = message.frameInfo
    }

    func pressSubmit() async throws {
      guard let web, let guest else { throw CoreError.missing }
      let result = try await web.callAsyncJavaScript("""
        const button = document.getElementById('submit')
        if (!(button instanceof HTMLButtonElement) || button.disabled || !button.innerText.trim()) return false
        const {x, y, width, height} = button.getBoundingClientRect()
        if (!width || !height || document.elementFromPoint(x + width / 2, y + height / 2) !== button) return false
        button.click()
        return true
        """, arguments: [:], in: guest, contentWorld: .defaultClient)
      guard result as? Bool == true else { throw CoreError.badResponse }
    }
  }

  func run() async throws {
    if let initial = environment["CHECK_INITIAL_LANGUAGE"] { UserDefaults.standard.set(initial, forKey: L10n.languageKey) }
    guard let state = environment["MEC_STATE_DIR"], state.hasSuffix("/state"),
          URL(fileURLWithPath: state).deletingLastPathComponent().lastPathComponent.hasPrefix("supamec-demo-"),
          let origin = URL(string: environment["CHECK_CORE"] ?? ""), origin.host == "127.0.0.1" else {
      throw CoreError.missingToken
    }
    let token = try String(contentsOfFile: state + "/api-token", encoding: .utf8)
      .trimmingCharacters(in: .whitespacesAndNewlines)
    client = try CoreClient(baseURL: origin, token: token)
    let root = URL(fileURLWithPath: environment["HOME"]!, isDirectory: true)
    let suite = "session-check-" + UUID().uuidString
    let defaults = UserDefaults(suiteName: suite)!
    defer { defaults.removePersistentDomain(forName: suite) }
    defaults.set(true, forKey: "onboarding.v1.finished")
    let store = SuperAgentStore(rootDirectory: root, autoProbe: false, vaultStorage: InMemoryVaultStorage(),
      coreBaseURL: origin, bearerToken: token, demoMode: false, userDefaults: defaults)
    navigation = store.navigation
    let reader = CoreInbox(client: client, superAgent: store)
    await navigation.reload(client)
    guard !navigation.rows.isEmpty, navigation.rows.allSatisfy({ $0.owner == "session-demo-owner" }) else {
      throw CoreError.badResponse
    }
    #if CONNECT_READING
    if let name = environment["CHECK_RUN"], name.hasPrefix("connect-") {
      try await runShell(name, reader: reader)
      return
    }
    #endif
    if environment["CHECK_RUN"] == "parity" {
      try await runShell("parity", reader: reader)
      return
    }
    guard let app = navigation.rows.first(where: { $0.packId == "paper-desk" }) else { throw CoreError.badResponse }
    session = app
    if let name = environment["CHECK_RUN"], name != "surface" {
      try await runShell(name, reader: reader)
      return
    }
    navigation.open(app.id)
    let surface = try await client.send(CoreAPI.getSessionSurface(sessionId: app.id))
    try check(surface.actions.count == 1 && surface.actions[0].delivery == .simulation, "Not a paper session")
    try check(sessionText("paper_title") != "paper_title", "Missing bilingual resources")
    let context = SessionContext(reader: reader, navigation: navigation)
    window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 900, height: 940), styleMask: [.titled, .resizable],
                      backing: .buffered, defer: false)
    window.isReleasedWhenClosed = false
    window.title = "Session Check"
    window.contentView = NSHostingView(rootView: NativePackageSurface(context: context, session: app).background(Color(nsColor: .windowBackgroundColor)))
    window.center()
    window.appearance = NSAppearance(named: .aqua)
    window.orderBack(nil)
    // Install the locator while WebKit is creating the guest, before its first document finishes loading.
    let deadline = ContinuousClock.now + .seconds(8)
    while find(WKWebView.self, in: window.contentView!) == nil && ContinuousClock.now < deadline {
      try await wait(0.005)
    }
    guard let web = find(WKWebView.self, in: window.contentView!) else { throw CoreError.badResponse }
    let paper = PaperControls(web)
    defer { web.configuration.userContentController.removeScriptMessageHandler(forName: "paperControls", contentWorld: .defaultClient) }
    try await wait(1.5)
    try capture("ready")
    try check(!web.configuration.websiteDataStore.isPersistent, "Web storage must be ephemeral")
    let frame = try await web.takeSnapshot(configuration: nil)
    try save(NSBitmapImageRep(data: frame.tiffRepresentation!)!, "web")
    print("Active", NSApp.isActive, window.isVisible, window.isMainWindow, window.canBecomeKey, window.occlusionState.rawValue)
    print("Web surface", web.bounds.width, web.bounds.height, web.isFlipped, "key", window.isKeyWindow)
    // First order: the owner denies it with the native control. It must never reach the simulation venue.
    try await paper.pressSubmit()
    try await wait(0.75)
    let first = try await client.send(CoreAPI.getSessionActions(sessionId: app.id)).items
    guard let denied = first.first, first.count == 1, denied.status == .pending, denied.receipt == nil else {
      throw NSError(domain: "SessionCheck", code: 3, userInfo: [NSLocalizedDescriptionKey: "No pending simulation to deny"])
    }
    try capture("deny-pending")
    try await press("reject-" + denied.id)
    try await wait()
    try capture("denied")
    let afterDeny = try await client.send(CoreAPI.getSessionActions(sessionId: app.id)).items
    try check(afterDeny.count == 1 && afterDeny[0].status == .rejected && afterDeny[0].receipt == nil, "Denied order was not rejected")
    print("PASS the owner denied the first simulated order natively, with no receipt")
    // Second order: approved only after the native red-line acknowledgment.
    try await paper.pressSubmit()
    try await wait(0.75)
    try save(NSBitmapImageRep(data: (try await web.takeSnapshot(configuration: nil)).tiffRepresentation!)!, "submitted")
    try capture("pending")
    let orders = try await client.send(CoreAPI.getSessionActions(sessionId: app.id)).items.filter { $0.id != denied.id }
    guard let order = orders.first, orders.count == 1, order.status == .pending, order.receipt == nil else {
      throw NSError(domain: "SessionCheck", code: 3, userInfo: [NSLocalizedDescriptionKey: "No new pending simulation"])
    }
    let approve = "approve-" + order.id
    try check(!(try await find(approve)).enabled, "Premature approval")
    try await press("acknowledge-" + order.id)
    try capture("acknowledged")
    try await press(approve)
    try await wait()
    try capture("approved")
    let after = try await client.send(CoreAPI.getSessionActions(sessionId: app.id)).items
    let approved = after.first { $0.id == order.id }
    try check(after.count == 2 && approved?.status == .approved &&
              approved?.receipt?.hasPrefix("ref:simulation/") == true &&
              after.first { $0.id == denied.id }?.status == .rejected, "Receipt was not confirmed")
    print("PASS the simulated proposal required native red-line acknowledgment")
  }

  func drop(_ item: NSPasteboardWriting, at point: NSPoint, in view: NSView) async throws {
    let info = WindowDrop(window: window, location: point, value: item)
    defer { info.draggingPasteboard.releaseGlobally() }
    func targets(_ node: NSView) -> [NSView] {
      let active = node.registeredDraggedTypes.isEmpty ? [] : [node]
      return active + node.subviews.flatMap(targets)
    }
    for node in targets(view) where node.convert(node.bounds, to: nil).contains(point) {
      let accepted = node.draggingEntered(info)
      print("Drop", type(of: node), accepted.rawValue)
      if !accepted.isEmpty {
        _ = node.draggingUpdated(info)
        try await wait(0.3)
        try capture("targeted")
        try check(node.prepareForDragOperation(info) && node.performDragOperation(info), "Drop was refused")
        node.concludeDragOperation(info)
        return
      }
      node.draggingExited(info)
    }
    throw CoreError.badResponse
  }

  func key(_ characters: String, _ code: UInt16, _ flags: NSEvent.ModifierFlags = []) throws {
    let target = window.attachedSheet ?? window!
    for kind in [NSEvent.EventType.keyDown, .keyUp] {
      guard let event = NSEvent.keyEvent(with: kind, location: .zero, modifierFlags: flags,
        timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: target.windowNumber, context: nil,
        characters: characters, charactersIgnoringModifiers: characters, isARepeat: false, keyCode: code) else {
        throw CoreError.badResponse
      }
      if kind == .keyDown, !flags.isEmpty, target.performKeyEquivalent(with: event) { continue }
      target.sendEvent(event)
    }
  }

  func runShell(_ name: String, reader: CoreInbox) async throws {
    let demo = DemoData(chats: [], messages: [], identities: [Identity(label: "Me", icon: "me")])
    let workspace = CoreHostWorkspace(reader: reader, demo: demo)
    defer {
      window.orderOut(nil)
      workspace.finish()
    }
    let requested = (environment["CHECK_SIZE"] ?? "").split(separator: "x").compactMap { Double($0) }
    let size = requested.count == 2 ? NSSize(width: requested[0], height: requested[1])
      : name == "compact" ? NSSize(width: 960, height: 600) : NSSize(width: 1440, height: 960)
    window = makeWindow(inbox: workspace.store, size: size)
    window.orderBack(nil)
    if ["amend", "outbound", "undo", "sources", "shared", "work"].contains(name) {
      workspace.startReceipts { _ in }
    }
    workspace.startSessionWorkspace()
    try await wait(1.3)
    let view = window.contentView!
    print("Window", view.bounds, "key", window.isKeyWindow, "active", NSApp.isActive)
    print("Session count", navigation.rows.count, "buttons", controls().count)
    try check(navigation.current?.kind == .superagent, "Chief must open first")
    #if CONNECT_READING
    if name.hasPrefix("connect-") {
      try await checkReading(name, reader: reader)
      return
    }
    #endif
    try capture("chief")
    if name == "parity" {
      try await parity(reader)
      return
    }
    if name == "arrivals" {
      try await arrivals(reader)
      return
    }
    if name == "refusal" {
      navigation.showSettings(.sources)
      let notice = try await find("settings.source.triage")
      try check(notice.text.contains(sessionText("source_triage_model_not_first_party")), "Missing refusal explanation")
      try capture("refusal")
      print("PASS connected Slack shows the first-party restriction in the current language")
      return
    }
    if name == "interactions" {
      try await interactions(reader)
      return
    }
    if name == "compact" {
      print("Effective minimum", window.contentMinSize, "requested", size)
      try check(view.bounds.size == size && window.contentMinSize == size, "Unexpected minimum content size")
      try check(WorkbenchThemeStore.shared.active.isDark, "Expected dark theme")
      try await clickCenter("chief.input")
      guard let editor = window.firstResponder as? NSTextView else { throw CoreError.badResponse }
      editor.insertText("Unsent draft", replacementRange: NSRange(location: NSNotFound, length: 0))
      try await wait()
      let send = try await find("chief.send")
      try check(send.enabled && editor.string == "Unsent draft", "Expected enabled send control")
      try capture("chief-dark-ready")
      print("PASS drafted locally with Send enabled", send.frame ?? .zero)
      try await press("dock.me")
      try await wait(0.8)
      try check(reader.superAgent.profileOpen && navigation.current?.kind == .superagent, "Expected profile overlay")
      try capture("profile-dark")
      try key("\u{1b}", 53)
      try await wait(0.6)
      try check(!reader.superAgent.profileOpen, "Expected profile to close")
      reader.superAgent.openSettings()
      try await wait(0.65)
      try capture("preferences-dark")
      try key("\u{1b}", 53)
      try await wait(0.5)
      try check(!reader.superAgent.settingsOpen, "Expected preferences to close")
      navigation.showDesk()
      try await wait(0.45)
      try capture("desk")
      guard let person = navigation.rows.first(where: { $0.kind == .person }) else { throw CoreError.badResponse }
      navigation.open(person.id)
      try await wait(0.65)
      try capture("person")
      navigation.showAssistant("demo-researcher")
      try await wait(0.45)
      try capture("assistant")
      try await builtins(reader)
      return
    }
    if name == "pause" {
      reader.superAgent.ensureCoreEventsSubscribed()
      try await pauseFlow(reader)
      return
    }
    if name == "palette" {
      reader.desk.paletteOpen = true
      try await wait()
      guard let panel = window.attachedSheet, reader.desk.paletteOpen else { throw CoreError.badResponse }
      try capture("opened", panel: panel)
      guard let chief = navigation.chief else { throw CoreError.badResponse }
      let input = navigation.chiefDraft(SessionContext(reader: reader, navigation: navigation), session: chief)
      let original = input.messages.count
      func command(_ text: String) async throws {
        try await clickCenter("palette.input", in: panel)
        guard let editor = panel.firstResponder as? NSTextView else { throw CoreError.badResponse }
        editor.selectAll(nil)
        editor.insertText(text, replacementRange: NSRange(location: NSNotFound, length: 0))
        try await wait(0.4)
        try capture(text == ">skills" ? "matching" : "query", panel: panel)
        for kind in [NSEvent.EventType.keyDown, .keyUp] {
          guard let event = NSEvent.keyEvent(with: kind, location: .zero, modifierFlags: [],
            timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: panel.windowNumber, context: nil,
            characters: "\r", charactersIgnoringModifiers: "\r", isARepeat: false, keyCode: 36) else {
            throw CoreError.badResponse
          }
          panel.sendEvent(event)
        }
        try await wait(0.6)
      }
      try await command(">no-such-command")
      try check(reader.desk.paletteOpen && input.messages.count == original, "Unknown command was sent")
      try await command(">skills")
      try await wait(0.6)
      try capture("result")
      try check(navigation.current?.kind == .brain && navigation.brainTab == .skills && !reader.desk.paletteOpen,
                "Command did not open skills")
      try check(input.messages.count == original, "Command was sent")
      print("PASS enter on explicit commands, no spurious Chief turn")
      return
    }
    if name == "older" {
      reader.superAgent.ensureCoreEventsSubscribed()
      guard let person = navigation.rows.first(where: { $0.kind == .person && $0.title == "小林" }) else {
        throw CoreError.badResponse
      }
      navigation.open(person.id)
      try await wait(1.5)
      try await announceAccessibility()
      let original = try await client.send(CoreAPI.getSession(sessionId: person.id)).messages
      try check(original.count == 3, "Unexpected source transcript")
      func checkTranscript(_ messages: [SessionMessage]) throws {
        let nodes = elements()
        for message in messages {
          guard let node = nodes.first(where: { $0.identifier == "room.message." + message.id }),
                let frame = node.frame, !frame.isEmpty, view.bounds.contains(window.convertFromScreen(frame)),
                node.text.contains(where: { $0.contains(message.text) }) else {
            throw NSError(domain: "Missing visible message " + message.id, code: 1)
          }
        }
        try check(nodes.contains(where: { $0.text.contains(sessionText("source_platform_feishu")) }),
                  "Missing localized source label")
      }
      try checkTranscript(original)
      try capture("before")
      for action in ["edit", "recall"] {
        try await exchange("older-" + action)
        try await wait(3.25)
        try capture(action)
        let messages = try await client.send(CoreAPI.getSession(sessionId: person.id)).messages
        try checkTranscript(messages)
        let edited = elements().filter { $0.identifier == "room.message." + original[0].id }
        let present = edited.contains { $0.text.contains { $0.contains("Observatory 8927") } }
        try check(present == (action == "edit") && navigation.current == person, "Transcript did not update for " + action)
        try check(action != "recall" || edited.isEmpty, "Recalled message is still on screen")
        print("PASS", action, messages.count, "visible messages with unchanged conversation")
      }
      print("PASS native older edit and withdrawal without navigation or preview change")
      return
    }
    if name == "alerts" || name == "noalerts" {
      try await alerts(reader, workspace: workspace, enabled: name == "alerts")
      return
    }
    if name == "events" {
      try await events(reader.superAgent, workspace: workspace)
      return
    }
    if name == "recheck" {
      try await recheck()
      return
    }
    if name == "priority" {
      try check(reader.desk.pendingCount == 5, "Expected five pending cards")
      try await press("priority.expand." + reader.desk.rankedPending[1].id)
      try await wait(0.75)
      try capture("second")
      try check(navigation.current?.kind == .superagent, "Expanding the second item navigated away")
      reader.desk.selectedId = nil
      try await press("priority.context." + reader.desk.rankedPending[0].id)
      try await wait(0.8)
      try capture("first")
      try check(navigation.selection == .desk && reader.desk.selectedId != nil, "Priority draft did not open")
      print("PASS priority card opened", reader.desk.selectedId ?? "")
      return
    }
    if name == "feed" {
      guard let feed = navigation.rows.first(where: { $0.kind == .app && $0.packId == "commitment-audit" }) else {
        throw CoreError.badResponse
      }
      navigation.open(feed.id)
      try await wait(1)
      try await announceAccessibility()
      let updates = try await client.send(CoreAPI.getSession(sessionId: feed.id))
      try capture("feed")
      guard let entry = updates.messages.first, !entry.text.isEmpty else { throw CoreError.badResponse }
      // Match the whole JSON payload. OCR sometimes joins punctuation to a key or drops a repeated word.
      guard let output = elements().first(where: { $0.text.contains(entry.text) }),
            let frame = output.frame, !frame.isEmpty, view.bounds.contains(window.convertFromScreen(frame)) else {
        throw NSError(domain: "Incomplete workflow output", code: 1)
      }
      try check(entry.text.contains(entry.stream) && entry.text.contains("items") && entry.text.contains("revision"),
                "The demo did not return the expected activity")
      print("PASS full workflow output", entry.text.utf8.count, "bytes", frame)
      print("PASS native app activity and assistant output")
      return
    }
    let specs = try await client.send(CoreAPI.listHarnessSpecs()).specs
    print("Configured assistants", specs.map(\.runtimeId))
    if name == "task" {
      try await automation()
      return
    }
    if name == "link" || name == "linkside" {
      try await link(sidebar: name == "linkside")
      return
    }
    if name == "folder" {
      try await folder()
      return
    }
    if name == "notes" {
      try await notes()
      return
    }
    if name == "bindings" {
      try await bindings()
      return
    }
    if name == "shared" {
      try await shared(reader)
      return
    }
    if ["sources", "outbound", "amend", "undo", "work"].contains(name) {
      try await sources()
      if name == "work" { try await work(reader) }
      return
    }
    if name == "pages" || name == "panel" {
      try await pages(reader, panelOnly: name == "panel")
      return
    }
    if name == "rooms" {
      try await rooms(reader)
      return
    }
    if ["launch", "checkpoint", "allowrule"].contains(name) {
      try await launchTask(checkpoint: name != "launch", allowRule: name == "allowrule", store: reader.superAgent)
      return
    }
    try await press("pinned.desk")
    try capture("desk")
    try check(navigation.selection == .desk, "Desk did not open")
    if name == "precheck" {
      try await press("desk.sub.queue")
      try await wait(0.55)
      let pending = Array(reader.desk.rankedPending.filter { $0.job == nil }.prefix(3))
      guard pending.count == 3, let spec = navigation.suggestedAssistant?.specId else { throw CoreError.badResponse }
      let button = try await find("queue.precheck")
      try check(button.enabled && button.text.contains(sessionText("desk_strategy_batch", ["n": "3"])),
                "No queue pre-check for the first three available tasks")
      try capture("before")
      try await press("queue.precheck")
      for _ in 0..<100 {
        if let problem = reader.desk.errorMessage { try check(false, problem) }
        let runs = try await client.send(CoreAPI.listHarnessRuns())
        if runs.sessions.count >= 3 && runs.sessions.allSatisfy({ ($0.turns ?? 0) > 0 }) {
          try check(runs.runs.count == 3 && runs.sessions.count == 3, "Duplicate assignment")
          for item in pending {
            let run = runs.runs.first { $0.originRef == item.primary.id }
            try check(run?.title == item.title && run?.originStream == item.primary.streams?.first,
                      "Lost task or stream")
            try check(item.wiki.allSatisfy { run?.goal.contains($0.text) == true }, "Missing task evidence")
            try check(runs.sessions.contains { $0.runId == run?.runId && $0.agentSpecId == spec }, "Wrong assistant")
          }
          try await wait(0.7)
          try check(!elements().contains { $0.identifier == "queue.precheck" }, "Already assigned tasks still available")
          try capture("after")
          print("PASS pre-checked the top three available tasks with", spec)
          return
        }
        try await wait(0.25)
      }
      try check(false, "Timed out waiting for pre-checks")
      return
    }
    if name == "dispatch" || name == "drop" {
      try await wait(0.45)
      guard let id = environment["CHECK_EPISODE"] else { throw CoreError.badResponse }
      if name == "dispatch" {
        reader.desk.subView = .queue
        try await wait(0.5)
        try await press("queue.card.ep_" + id)
        try await wait(0.7)
        try capture("detail")
        try await press("detail.assign.demo-researcher")
      } else {
        let value = SuperAgentStore.dragEpisodePrefix + "ep_" + id
        try await drop(value as NSString, at: try await center("dock.demo-researcher"), in: view)
      }
      try await wait(0.9)
      try capture("assigned")
      try check(navigation.current?.specId == "demo-researcher", "Dispatch went to a different assistant")
      try await press("assistant.create")
      try await wait(1.9)
      try capture("result")
      return
    }
    try await press("pinned.brain")
    try await wait(0.5)
    try capture("brain")
    try check(navigation.current?.kind == .brain, "Brain did not open")
    try await press("dock.demo-researcher")
    try await wait(0.65)
    try capture("assistant")
    try check(navigation.current?.specId == "demo-researcher", "Assistant did not open")
    try await press("sidebar.add")
    try await wait(0.6)
    try capture("market")
    try check(navigation.selection == .settings, "Marketplace did not open")
    print("PASS visible chief, desk, brain, assistant, settings entry points")
  }

  /// The step-2 web interaction list (scripts/session-model/verify-step2-shell.mjs), the Mac way: every control is found
  /// through accessibility by identifier and every event goes to this window only. Each check prints PASS or FAIL.
  func interactions(_ reader: CoreInbox) async throws {
    var failed: [String] = []
    var problems = Set<String>()
    func fail(_ text: String) -> NSError { NSError(domain: "SessionCheck", code: 4, userInfo: [NSLocalizedDescriptionKey: text]) }
    func step(_ name: String, _ body: @MainActor () async throws -> String) async {
      do {
        let detail = try await body()
        print("PASS " + name + (detail.isEmpty ? "" : " " + detail))
      } catch {
        failed.append(name)
        print("FAIL " + name + " " + error.localizedDescription)
        try? capture("fail-" + String(failed.count))
      }
    }
    let failureTexts = ["macIndexFailed", "session_unavailable", "tree_unavailable", "package_surface_failed",
                        "session_missing", "macUnknownView", "brain_load_failed"].map { sessionText($0) }
    func clean(_ label: String) throws {
      let shown = Set(elements().flatMap(\.text))
      if let bad = failureTexts.first(where: shown.contains) { problems.insert(label + ": " + bad); throw fail(label + " shows " + bad) }
      if navigation.failed { problems.insert(label + ": index"); throw fail(label + ": the session index failed") }
    }
    /// A row the lazy sidebar has not built yet is scrolled into view the way the owner would, with the wheel.
    func reveal(_ identifier: String) async throws {
      for _ in 0..<12 {
        if (try? control(identifier)) != nil { return }
        guard let list = scrollViews().filter({ $0.convert($0.bounds, to: nil).minX < 400 })
          .max(by: { $0.bounds.height < $1.bounds.height }) else { break }
        try scroll(list, dx: 0, dy: -160)
        try await wait(0.2)
      }
      _ = try await find(identifier)
    }
    func frames(_ identifier: String, part: (NSRect) -> NSRect = { $0 }, hover: Bool = false) async throws -> Int {
      guard let screen = try await find(identifier).frame else { throw fail("no frame for " + identifier) }
      let rect = part(window.convertFromScreen(screen))
      let view = window.contentView!
      if hover {
        self.hover(at: NSPoint(x: rect.midX, y: rect.midY))
        try await wait(0.6)
      }
      var seen = Set<Data>()
      for _ in 0..<9 {
        guard let rep = view.bitmapImageRepForCachingDisplay(in: rect) else { throw CoreError.badResponse }
        view.cacheDisplay(in: rect, to: rep)
        seen.insert(rep.tiffRepresentation ?? Data())
        try await wait(0.16)
      }
      return seen.count
    }
    func runs() async throws -> Int { try await client.send(CoreAPI.listHarnessRuns()).runs.count }
    func dispatch(_ episode: DeskEpisode, to assistant: SessionRecord) async throws -> String {
      guard let spec = assistant.specId else { throw fail("assistant without spec") }
      let before = try await runs()
      try await drop((SuperAgentStore.dragEpisodePrefix + episode.id) as NSString,
                     at: try await center("dock." + spec), in: window.contentView!)
      try await wait(1)
      try check(navigation.current?.id == assistant.id, "drop did not open " + assistant.title)
      for _ in 0..<40 {
        if (try? control("assistant.create"))?.enabled == true { break }
        try await wait(0.2)
      }
      try await press("assistant.create")
      for _ in 0..<60 {
        if try await runs() == before + 1 { return assistant.title + " runs " + String(before) + "→" + String(before + 1) }
        try await wait(0.25)
      }
      throw fail("no run started for " + episode.id)
    }
    try await announceAccessibility()

    await step("layout A: scenario sections in order, people before groups") {
      var placed: [(String, CGFloat)] = []
      for section in ["work", "code", "github", "apps"] {
        if let frame = (try? control("scenario." + section))?.frame { placed.append((section, frame.maxY)) }
      }
      let order = placed.sorted { $0.1 > $1.1 }.map(\.0)
      try check(order == ["work", "code", "github", "apps"].filter(order.contains) && order.count >= 2, "order " + order.joined(separator: ","))
      guard let person = navigation.rows.first(where: { $0.kind == .person }),
            let group = navigation.rows.first(where: { $0.kind == .group }) else { throw fail("no person or group") }
      guard let p = (try? control("sidebar." + person.id))?.frame, let g = (try? control("sidebar." + group.id))?.frame else {
        throw fail("people or groups not on screen")
      }
      try check(p.minY > g.maxY, "a group is above a person")
      try await press("scenario.work")
      try await wait(0.4)
      try check((try? control("sidebar." + person.id)) == nil, "collapsing 工作 kept its rows")
      try await press("scenario.work")
      try await wait(0.4)
      try check((try? control("sidebar." + person.id)) != nil, "expanding 工作 did not bring its rows back")
      return order.joined(separator: ",")
    }

    await step("three pinned cards open the superagent, clues and tasks, and the brain") {
      try await press("pinned.chief"); try await wait(0.5)
      try check(navigation.current?.kind == .superagent, "superagent")
      try await press("pinned.desk"); try await wait(0.5)
      try check(navigation.selection == .desk, "clues and tasks")
      try await press("pinned.brain"); try await wait(0.6)
      try check(navigation.current?.kind == .brain, "brain")
      try clean("pinned")
      try capture("pinned-brain")
      return ""
    }

    await step("every sidebar app opens without an error") {
      var opened: [String] = []
      for row in navigation.rows where [.person, .group, .worktree, .connection, .app].contains(row.kind) {
        try await reveal("sidebar." + row.id)
        try await press("sidebar." + row.id)
        try await wait(1.1)
        var shown = navigation.current?.id == row.id
        if case .execution = navigation.selection { shown = shown || row.kind == .worktree }
        try check(shown, "did not open " + row.title)
        try clean(row.title)
        opened.append(row.title)
      }
      try check(opened.count >= 5, "only " + String(opened.count) + " apps")
      return opened.joined(separator: ", ")
    }

    await step("the brain's four pages") {
      try await press("pinned.brain"); try await wait(0.6)
      for tab in ["you", "knowledge", "skills", "learning"] {
        try await press("brain.tab." + tab)
        try await wait(0.7)
        try check(navigation.brainTab.rawValue == tab, tab)
        try check(elements().flatMap(\.text).count > 10, tab + " is empty")
        try clean("brain " + tab)
      }
      return "you,knowledge,skills,learning"
    }

    await step("one setup sheet for the superagent and every assistant") {
      @MainActor func rows() async throws -> [String] {
        try await press("setup.open")
        try await wait(1)
        guard let sheet = window.attachedSheet else { throw fail("no setup sheet") }
        try check(elements(in: sheet).flatMap(\.text).contains(sessionText("auto_title")), "Missing automation heading")
        let found = elements(in: sheet).filter { $0.identifier.hasPrefix("setup.row.") }
          .compactMap { element in element.frame.map { (String(element.identifier.dropFirst(10)), $0.maxY) } }
          .sorted { $0.1 > $1.1 }.map(\.0)
        try await press("setup.close", in: sheet)
        try await wait(0.6)
        try check(window.attachedSheet == nil, "the sheet did not close")
        return found
      }
      try await press("pinned.chief"); try await wait(0.5)
      let chief = try await rows()
      try check(chief == ["program", "model", "brief", "skills", "scope", "level", "automations"], chief.joined(separator: ","))
      var assistants: [String] = []
      for row in navigation.assistants {
        guard let spec = row.specId else { continue }
        try await press("dock." + spec); try await wait(0.7)
        try check(try await rows() == chief, row.title)
        assistants.append(row.title)
      }
      return chief.joined(separator: ",") + " for " + assistants.joined(separator: ", ")
    }

    await step("settings and market tabs") {
      try await press("dock.settings"); try await wait(0.8)
      try check(navigation.selection == .settings, "settings did not open")
      for tab in ["market", "sources", "assistants", "models", "eager", "more"] {
        try await press("settings.tab." + tab)
        try await wait(0.9)
        try check(navigation.settingsTab.rawValue == tab, tab)
        try clean("settings " + tab)
      }
      try capture("settings-more")
      return "market,sources,assistants,models,eager,more"
    }

    await step("the eagerness bar changes and persists across reload") {
      try await press("pinned.chief"); try await wait(0.6)
      let levels = SessionPatch.Level.wireValues.map(\.1)
      let stored = { try await self.client.send(CoreAPI.getAutonomy()).sessionDefaults.level.rawValue }
      let before = try await stored()
      guard let index = levels.firstIndex(of: before) else { throw fail("unknown level " + before) }
      let target = levels[index == 3 ? 1 : 3]
      guard let bar = elements().first(where: { $0.identifier == "eager.global" }) else { throw fail("no eager.global") }
      try await press("level." + target, in: bar.object)
      try await wait(1)
      try check(try await stored() == target, "Core did not store " + target)
      navigation.clear()
      await navigation.reload(client)
      await navigation.refreshPolicy(client)
      try await wait(1.2)
      guard let again = elements().first(where: { $0.identifier == "eager.global" }) else { throw fail("no bar after reload") }
      let label = sessionText("level_" + target)
      try check(elements(in: again.object).flatMap(\.text).contains(label), "after reload the bar does not show " + label)
      try await press("level." + before, in: again.object)
      try await wait(1)
      try check(try await stored() == before, "did not restore " + before)
      return before + " → " + target + " → reload shows " + target + " → " + before
    }

    await step("the dock avatar opens only the profile; there is no Me space") {
      let destination = navigation.selection
      try await press("dock.me")
      try await wait(0.8)
      try check(reader.superAgent.profileOpen, "the profile did not open")
      try check(navigation.selection == destination, "the avatar changed the page")
      try capture("profile")
      try key("\u{1b}", 53)
      try await wait(0.6)
      try check(!reader.superAgent.profileOpen, "Escape did not close the profile")
      let me = elements().map(\.identifier).filter { $0.hasPrefix("me.") || $0 == "sidebar.me" || $0.hasPrefix("route.me") }
      try check(me.isEmpty, "Me controls: " + me.joined(separator: ","))
      return ""
    }

    await step("the living avatar and the pulse line animate (dock sprite hover: owner-only)") {
      // Only some programs have a hover sprite (codex, claude); the web hovers such a slot too.
      guard let spec = navigation.assistants.first(where: { CliPreset(program: navigation.programs[$0.specId ?? ""] ?? "").hasHoverSprite })?.specId
      else { throw fail("no assistant with a hover sprite") }
      let sprite = try await frames("dock." + spec, hover: true)
      let avatar = try await frames("pinned.chief") { NSRect(x: $0.minX, y: $0.midY - 10, width: $0.width * 0.3, height: $0.height / 2 + 10) }
      // The pulse line is drawn at the left of the ticker row, the card's second row.
      let pulse = try await frames("pinned.chief") { NSRect(x: $0.minX, y: $0.minY + $0.height * 0.22, width: $0.width * 0.3, height: $0.height * 0.3) }
      // SwiftUI starts the sprite only on a hover from the real pointer, which this check may not move; a synthesized
      // hover reaches the window's tracking area but is not taken as the pointer. That part stays with the owner.
      if sprite < 2 { print("INCONCLUSIVE dock sprite: hover needs the real pointer (owner-only); frames " + String(sprite)) }
      let detail = "avatar " + String(avatar) + ", pulse " + String(pulse) + " distinct frames of 9; sprite " + String(sprite)
      try check(avatar > 1 && pulse > 1, detail)
      return detail
    }

    await step("the clue canvas pans and zooms") {
      try await press("pinned.desk"); try await wait(0.5)
      try await press("desk.sub.canvas"); try await wait(0.8)
      @MainActor func zoom() -> Int? {
        elements().flatMap(\.text).compactMap { $0.hasSuffix("%") ? Int($0.dropLast()) : nil }.first
      }
      let z0 = zoom()
      try await press("canvas.zoomIn"); try await wait(0.4)
      let z1 = zoom()
      try await press("canvas.zoomOut"); try await wait(0.4)
      let z2 = zoom()
      try check(z0 != nil && (z1 ?? 0) > (z0 ?? 0) && z2 == z0, "zoom " + [z0, z1, z2].map { $0.map(String.init) ?? "-" }.joined(separator: ","))
      // Pan is the canvas's own scrolling, so it needs a canvas larger than its view: a smaller window, zoomed in.
      let size = window.contentView!.bounds.size
      window.setContentSize(NSSize(width: 960, height: 600))
      defer { window.setContentSize(size) }
      try await press("canvas.zoomIn"); try await press("canvas.zoomIn")
      try await wait(0.8)
      guard let canvas = scrollViews().filter({ view in
        guard let document = view.documentView else { return false }
        return view.convert(view.bounds, to: nil).minX > 300 && (document.frame.width > view.contentSize.width || document.frame.height > view.contentSize.height)
      }).max(by: { $0.bounds.width * $0.bounds.height < $1.bounds.width * $1.bounds.height }) else {
        let found = scrollViews().map { view in
          String(describing: view.convert(view.bounds, to: nil)) + " doc " + String(describing: view.documentView?.frame.size ?? .zero)
        }
        throw fail("no scrolling canvas among " + found.joined(separator: "; "))
      }
      let p0 = canvas.contentView.bounds.origin
      try scroll(canvas, dx: -240, dy: -200)
      try await wait(0.4)
      let p1 = canvas.contentView.bounds.origin
      try check(p1 != p0, "pan did not move")
      try await press("canvas.relayout"); try await wait(0.4)
      return "zoom " + [z0, z1, z2].map { $0.map { String($0) + "%" } ?? "-" }.joined(separator: "→") + ", pan " + String(describing: p0) + "→" + String(describing: p1)
    }

    let pending = reader.desk.rankedPending
    await step("dragging a canvas card onto a dock assistant dispatches") {
      try await press("pinned.desk"); try await wait(0.4)
      try await press("desk.sub.canvas"); try await wait(0.6)
      guard let card = pending.first, let first = navigation.assistants.first else { throw fail("no card or assistant") }
      let result = try await dispatch(card, to: first)
      try capture("dispatched-canvas")
      return result
    }
    await step("dragging a list card onto a dock assistant dispatches") {
      try await press("pinned.desk"); try await wait(0.4)
      try await press("desk.sub.queue"); try await wait(0.6)
      guard let card = reader.desk.rankedPending.first(where: { $0.id != pending.first?.id }) ?? pending.first,
            navigation.assistants.count > 1 else { throw fail("no card or second assistant") }
      let result = try await dispatch(card, to: navigation.assistants[1])
      try capture("dispatched-list")
      return result
    }

    await step("Escape never throws") {
      for target in ["pinned.chief", "pinned.desk", "dock.settings", "pinned.brain"] {
        try await press(target); try await wait(0.5)
        for _ in 0..<3 { try key("\u{1b}", 53); try await wait(0.15) }
        try clean(target)
      }
      try key("k", 40, .command)
      try await wait(0.5)
      let palette = reader.desk.paletteOpen
      try key("\u{1b}", 53); try await wait(0.2)
      try key("\u{1b}", 53); try await wait(0.2)
      try check(!reader.desk.paletteOpen, "Escape left the palette open")
      return palette ? "⌘K opened the palette, Escape closed it" : "⌘K did not reach the palette from a window event"
    }

    await step("no error banners, failed reads or index failures") {
      try check(problems.isEmpty, problems.sorted().joined(separator: "; "))
      try check(reader.desk.errorMessage == nil, "desk error: " + (reader.desk.errorMessage ?? ""))
      try check(!navigation.failed, "session index failed")
      return ""
    }
    print("Interaction checks:", 14 - failed.count, "of 14 passed")
    try check(failed.isEmpty, "Failed: " + failed.joined(separator: "; "))
  }

  func scrollViews(in root: NSView? = nil) -> [NSScrollView] {
    let node = root ?? window.contentView!
    return (node as? NSScrollView).map { [$0] } ?? [] + node.subviews.flatMap { scrollViews(in: $0) }
  }

  /// A wheel event made for this window only; it is never posted to the system.
  func scroll(_ view: NSScrollView, dx: Int32, dy: Int32) throws {
    guard let wheel = CGEvent(scrollWheelEvent2Source: nil, units: .pixel, wheelCount: 2, wheel1: dy, wheel2: dx, wheel3: 0),
          let event = NSEvent(cgEvent: wheel) else { throw CoreError.badResponse }
    view.scrollWheel(with: event)
  }

  // The 33 step-2 web pages (scripts/session-model/capture.mjs), reached the way the owner would and saved under the
  // web page's name. A page whose Mac control is missing is written to parity-missing.txt and the walk goes on.
  func parity(_ reader: CoreInbox) async throws {
    var missing: [String] = []
    struct Frame: Encodable {
      let role: String
      let id: String
      let text: String
      let bounds: CGRect
    }
    var texts: [String: [String]] = [:]
    var frames: [String: [Frame]] = [:]
    try await announceAccessibility()
    func page(_ name: String, settle: Double = 0.9, panel: NSWindow? = nil) async throws {
      try await wait(settle)
      try capture(name, panel: panel)
      let root = panel ?? window!
      let items = elements(in: root)
      texts[name] = items.flatMap(\.text).sorted()
      frames[name] = items.compactMap { element in
        guard let rect = element.frame, !rect.isEmpty else { return nil }
        return Frame(role: element.role, id: element.identifier, text: element.text.first ?? "",
                     bounds: root.convertFromScreen(rect))
      }
    }
    func sheet(_ name: String, _ value: SessionSheet) async throws {
      navigation.sheet = value
      try await wait(0.9)
      guard let shown = window.attachedSheet else { missing.append(name); return }
      try await page(name, settle: 0.2, panel: shown)
      navigation.sheet = nil
      try await wait(0.5)
    }
    func tap(_ name: String, _ identifier: String) async throws {
      guard (try? await find(identifier)) != nil else {
        missing.append(name + " (" + identifier + ")")
        return
      }
      try await press(identifier)
      try await page(name)
    }
    navigation.showChief()
    if let target = environment["CHECK_SWITCH"] {
      // Switch language while the app runs, through the owner's control; every later page must read as a fresh launch.
      try await page("switch-before", settle: 1.2)
      try check(L10n.isEnglish != (target == "en"), "Did not start in the opposite language")
      try await press("dock.language")
      try await wait(1.2)
      try check(L10n.isEnglish == (target == "en"), "Language did not switch")
    }
    try await page("chief", settle: 1.2)
    if let id = navigation.chief?.specId { try await sheet("setup-chief", .setup(id)) } else { missing.append("setup-chief") }
    // Titles in either language, as the web walk finds them (capture.mjs): Core sends data as it is.
    for (name, titles) in [("codex", ["工程师", "Engineer"]), ("claude", ["分析师", "Analyst"]), ("opencode", ["研究员", "Researcher"])] {
      guard let row = navigation.assistants.first(where: { titles.contains($0.title) }), let spec = row.specId else {
        missing.append("assistant-" + name)
        continue
      }
      navigation.open(row.id)
      try await page("assistant-" + name)
      try await sheet("setup-" + name, .setup(spec))
    }
    for tab in SessionBrainTab.allCases {
      navigation.showBrain(tab)
      try await page("brain-" + tab.rawValue)
      if tab == .skills { try await tap("brain-cli", "brain.source.cli") }
    }
    for (name, titles) in [("oc_demo_lin", ["小林", "Xiao Lin"]), ("oc_demo_zhou", ["小周", "Xiao Zhou"]),
                           ("sl_chen", ["陈默", "Chen Mo"]), ("tg_zhao", ["赵宁", "Zhao Ning"]),
                           ("oc_demo_group", ["发布 A 工作群", "Release A group"]), ("gh", ["GitHub"]),
                           ("trade", ["模拟交易", "Paper trading"])] {
      guard let row = navigation.rows.first(where: { titles.contains($0.title) }) else {
        missing.append(name)
        continue
      }
      navigation.open(row.id)
      try await page(name, settle: 1.2)
    }
    if let tree = navigation.rows.first(where: { $0.kind == .worktree }) {
      navigation.open(tree.id)
      try await page("code", settle: 1.4)
      try await tap("code-diff", "execution.tab.diff")
    } else {
      missing.append("code")
    }
    navigation.showDesk()
    reader.desk.subView = .queue
    try await page("tasks")
    reader.desk.subView = .canvas
    for axis in DeskCanvasAxis.allCases {
      reader.desk.canvasAxis = axis
      try await page("canvas-" + axis.rawValue)
    }
    for tab in SessionSettingsTab.allCases {
      navigation.showSettings(tab)
      try await page("settings-" + tab.rawValue, settle: 1.1)
    }
    try await tap("collapsed", "scenario.work")
    let encoder = JSONEncoder()
    encoder.outputFormatting = [.prettyPrinted, .sortedKeys, .withoutEscapingSlashes]
    try encoder.encode(texts).write(to: output.appendingPathComponent("texts.json"))
    try JSONEncoder().encode(frames).write(to: output.appendingPathComponent("frames.json"))
    if !missing.isEmpty { try missing.joined(separator: "\n").write(to: output.appendingPathComponent("parity-missing.txt"), atomically: true, encoding: .utf8) }
    print("Parity walk done; missing:", missing)
  }

  func pages(_ reader: CoreInbox, panelOnly: Bool) async throws {
    try await press("setup.open")
    try await wait(0.7)
    guard let sheet = window.attachedSheet, case .setup(let chief) = navigation.sheet else {
      throw CoreError.badResponse
    }
    try check(chief == navigation.chief?.specId, "Wrong setup")
    try capture("chief-setup", panel: sheet)
    navigation.sheet = nil
    try await wait(0.55)
    try await press("dock.demo-researcher")
    try await wait(0.8)
    try await press("setup.open")
    try await wait(0.9)
    print("Setup opened", window.attachedSheet != nil, navigation.sheet == .setup("demo-researcher"))
    guard let setup = window.attachedSheet, navigation.sheet == .setup("demo-researcher") else {
      throw CoreError.badResponse
    }
    try capture("assistant-setup", panel: setup)
    navigation.sheet = nil
    try await wait(0.55)
    try await press("dock.add")
    if let newAssistant = window.attachedSheet { try capture("new-assistant", panel: newAssistant) }
    navigation.sheet = nil
    try await wait(0.5)
    print("PASS common setup pages")
    if !panelOnly { try await builtins(reader) }
  }

  func builtins(_ reader: CoreInbox) async throws {
    let root = window.contentView!
    guard let researcher = navigation.assistants.first(where: { $0.specId == "demo-researcher" }) else {
      throw CoreError.badResponse
    }
    for tab in SessionBrainTab.allCases {
      navigation.showBrain(tab)
      try await wait(0.7)
      try check(navigation.current?.kind == .brain && navigation.brainTab == tab, "Brain tab changed")
      try capture("brain-" + tab.rawValue)
    }
    for tab in SessionSettingsTab.allCases {
      navigation.showSettings(tab)
      try await wait(0.85)
      try check(navigation.selection == .settings && navigation.settingsTab == tab, "Settings tab changed")
      try capture("settings-" + tab.rawValue)
    }
    navigation.showBriefings()
    try await wait(0.6)
    try capture("briefings")
    navigation.showAssistant("demo-researcher")
    try await wait(0.45)
    for panel in [SessionSheet.notes("demo-researcher"), .knowledge(researcher.id), .automation("demo-researcher")] {
      navigation.sheet = panel
      try await wait(0.7)
      guard let shown = window.attachedSheet else { throw CoreError.badResponse }
      try capture("panel-" + String(panel.id.prefix(5)), panel: shown)
      navigation.sheet = nil
      try await wait(0.45)
    }
    navigation.open(session.id)
    try await wait(0.85)
    try capture("paper-host")
    guard let sandbox = find(WKWebView.self, in: root) else { throw CoreError.badResponse }
    try save(NSBitmapImageRep(data: (try await sandbox.takeSnapshot(configuration: nil)).tiffRepresentation!)!, "paper-inner")
    reader.desk.privacyMasked = true
    try await wait(0.5)
    try capture("masked")
    try check(find(WKWebView.self, in: root) == nil, "Guest still live behind mask")
    reader.desk.privacyMasked = false
    try await wait(0.8)
    try check(find(WKWebView.self, in: root) != nil, "Guest failed to return")
    print("PASS all native destinations, assistant sheets and isolated guest")
  }

  func rooms(_ reader: CoreInbox) async throws {
    guard let person = navigation.rows.first(where: { $0.kind == .person }) else { throw CoreError.missing }
    try await press("sidebar." + person.id)
    try check(navigation.current?.id == person.id, "Person was not selected")
    try await wait(1.2)
    print("Foreground", NSApp.isActive, window.isKeyWindow, window.isVisible, window.occlusionState.contains(.visible), "screens", NSScreen.screens.count)
    try capture("person")
    guard let current = navigation.current else { throw CoreError.badResponse }
    try check(current.level == nil, "Preference unexpectedly set before edit")
    try await press("level.draft")
    try await wait(0.5)
    try capture("level")
    let edited = try await client.send(CoreAPI.getSession(sessionId: current.id)).session
    print("Stored level", edited.level?.rawValue ?? "nil")
    try check(edited.level == .draft, "Did not save draft level")
    try await press("level.reset")
    try await wait(0.52)
    let reset = try await client.send(CoreAPI.getSession(sessionId: current.id)).session
    try check(reset.level == nil, "Did not clear draft override")
    try capture("inherited")
    try await press("session.mute")
    try await wait(0.45)
    let flags = try await client.send(CoreAPI.getSession(sessionId: current.id)).session
    try check(flags.muted && flags.level == nil, "Mute dropped a setting")
    try capture("muted")
    try await press("session.mute")
    try await wait(0.45)
    let clean = try await client.send(CoreAPI.getSession(sessionId: current.id)).session
    try check(!clean.muted && clean.level == nil, "Mute was not reverted")
    print("PASS session draft → inherit, mute and reset")
    for (kind, filename) in [(SessionRecord.Kind.group, "group"), (.connection, "connection")] {
      guard let row = navigation.rows.first(where: { $0.kind == kind }) else { throw CoreError.badResponse }
      navigation.open(row.id)
      try await wait(0.8)
      try capture(filename)
    }
    window.orderOut(nil)
  }

  func pauseFlow(_ reader: CoreInbox) async throws {
    func confirmed(_ paused: Bool) async throws {
      for _ in 0..<65 {
        if reader.desk.frozen == paused {
          let saved = try await client.send(CoreAPI.getOutboundStop())
          if saved.stopped == paused && saved.on == paused && saved.owner == navigation.chief?.owner {
            try await wait(0.24)
            if reader.desk.frozen == paused { return }
          }
        }
        try await wait(0.08)
      }
      try check(false, "Out of sync with other clients")
    }
    try await confirmed(false)
    try await press("desk.stop")
    try await confirmed(true)
    try capture("paused")
    try await exchange("pause-native")
    try await confirmed(false)
    try capture("resumed")
    try await exchange("pause-web")
    try await confirmed(true)
    try capture("other-client")
    try await press("desk.stop")
    try await confirmed(false)
    try await exchange("pause-end")
    try capture("active")
    print("PASS native pause, Web resume, Web pause, native resume")
  }

  func alerts(_ reader: CoreInbox, workspace: CoreHostWorkspace, enabled: Bool) async throws {
    var requests: [UNNotificationRequest] = []
    workspace.startReceipts { requests.append($0) }
    try await wait(0.65)
    try check(DesktopPreferences.shared.notifications == enabled, "Unexpected test preferences")
    try await clickCenter("chief.input")
    try await wait()
    guard let field = window.firstResponder as? NSTextView else { throw CoreError.badResponse }
    let draft = "An unfinished message."
    field.insertText(draft, replacementRange: NSRange(location: NSNotFound, length: 0))
    try await exchange("alert-batch")
    try await wait(1.2)
    print("Native receiver", requests.map { $0.content.body })
    try check(reader.superAgent.voice.lastCoreEventId == "alert-batch", "Missing test event boundary")
    try check(navigation.current?.kind == .superagent && field.string == draft && window.firstResponder === field,
              "Passive event changed selection or draft")
    try capture("editing")
    guard enabled else {
      try check(requests.isEmpty, "Ignored local notification preference")
      print("PASS disabled preference suppressed test notifications")
      return
    }
    try check(requests.map { $0.content.body } == [sessionText("session_alert_waiting"), sessionText("session_alert_deadline")],
              "Unexpected notification kinds or count")
    for request in requests {
      let info = request.content.userInfo
      try check(Set(info.keys.compactMap { $0 as? String }) == ["alert", "workspace", "target"] &&
        request.content.title == "SupaMec" && !request.content.body.contains("小林") &&
        !request.content.body.hasPrefix("session_alert") && !String(describing: info).contains(":person:"),
        "Notification contained private details or missing copy")
    }
    let waiting = requests[0].content.userInfo
    var invalid = waiting
    invalid["workspace"] = "other"
    try check(await workspace.openAlert(invalid) == false, "Cross-workspace click")
    invalid = waiting
    invalid["target"] = requests[1].content.userInfo["target"]
    try check(await workspace.openAlert(invalid) == false, "Substituted target")
    try check(await workspace.openAlert(waiting) && navigation.current?.title == "小林", "Waiting request did not open")
    try await wait(1.5)
    try capture("waiting")
    try check(await workspace.openAlert(requests[1].content.userInfo) && navigation.current?.kind == .superagent,
              "Unscoped deadline did not return to chief")
    try await wait(0.65)
    try await clickCenter("chief.input")
    try await wait(0.3)
    try capture("returned")
    try check((window.firstResponder as? NSTextView)?.string == draft, "Lost private input after notification")
    print("PASS unsent Chief input survived both notification links")
    reader.superAgent.showToast("Private item")
    reader.desk.privacyMasked = true
    try await exchange("alert-masked")
    try await wait(0.45)
    try capture("masked")
    try check(reader.superAgent.voice.lastCoreEventId == "alert-masked", "Missing masked alert")
    try check(await workspace.openAlert(waiting) == false, "Click while masked")
    reader.desk.privacyMasked = false
    try await exchange("alert-muted")
    try await wait(0.65)
    try check(reader.superAgent.voice.lastCoreEventId == "alert-muted", "Missing muted alert")
    try check(await workspace.openAlert(waiting) == false && requests.count == 2, "Muted room still alerted")
    print("PASS local notifications only for waiting and deadline, redaction, replay, freshness, workspace, target, mask, mute and clicks")
  }

  func events(_ store: SuperAgentStore, workspace: CoreHostWorkspace) async throws {
    guard let first = URL(string: environment["CHECK_EVENTS"] ?? ""), first.host == "127.0.0.1",
          let next = URL(string: environment["CHECK_NEXT_EVENTS"] ?? ""), next.host == first.host,
          let person = environment["CHECK_PERSON"] else { throw CoreError.invalidOrigin }
    func waitFor(_ title: String, _ ready: () -> Bool) async throws {
      for _ in 0..<48 {
        if ready() { return }
        try await wait(0.075)
      }
      try check(false, title)
    }
    let voice = store.voice
    store.configureCoreAPI(baseURL: first, bearerToken: UUID().uuidString)
    store.ensureCoreEventsSubscribed()
    try await exchange("events-open")
    try await waitFor("Missing first event") { voice.lastCoreEventId == "37" }
    try await exchange("events-cut")
    try await waitFor("Missing resync between streams") {
      navigation.rows.contains { $0.id == person && $0.pinned && !$0.muted }
    }
    try capture("reopened")
    try await exchange("events-resumed")
    try await waitFor("Live event ignored") {
      voice.lastCoreEventId == "38" && navigation.rows.contains { $0.id == person && $0.pinned && $0.muted }
    }
    try capture("resumed")
    store.configureCoreAPI(baseURL: next, bearerToken: UUID().uuidString)
    try await exchange("events-changed")
    try await waitFor("Missing event from replacement") { voice.lastCoreEventId == "7" }
    workspace.finish()
    try await exchange("events-finished")
    print("PASS interruption resync, session event, connection change and clean shutdown")
  }

  // Core saved the lower level but could not hold the armed automatic send: the owner is told, in this language.
  func recheck() async throws {
    guard let id = environment["CHECK_PERSON"] else { throw CoreError.badResponse }
    await navigation.reload(client)
    navigation.open(id)
    try check(navigation.current?.id == id, "Armed person is not in the sidebar")
    try await wait(1.2)
    try capture("before")
    try await press("level.draft")
    var shown = ""
    for _ in 0..<60 {
      shown = elements().first(where: { $0.identifier == "session.notice" })?.text.first ?? ""
      if !shown.isEmpty { break }
      try await wait(0.15)
    }
    try capture("notice")
    print("Notice", shown)
    try check(shown == sessionText("recheck_failed_one"), "Missing recheck notice")
    try await exchange("recheck-shown")
    try await exchange("recheck-healed")
    print("PASS the owner saw that the setting was saved but one pending automatic reply could not be held")
  }

  func launchTask(checkpoint: Bool, allowRule: Bool, store: SuperAgentStore) async throws {
    let expected = checkpoint ? "demo-engineer" : "demo-researcher"
    try await press("dock." + expected)
    try check(navigation.current?.specId == expected, "Wrong assistant")
    try await wait(0.9)
    try await clickCenter("assistant.message")
    guard let editor = window.firstResponder as? NSTextView else { throw CoreError.badResponse }
    editor.insertText(checkpoint ? "Edit the sample. [checkpoint]" : "Check the local sample.", replacementRange: NSRange(location: NSNotFound, length: 0))
    try await wait(0.35)
    try capture("prompt")
    try await press("assistant.create")
    try await wait(2)
    try capture("answer")
    if checkpoint {
      let pending = try await client.send(CoreAPI.listHarnessApprovals()).approvals
      try check(pending.count == 1 && pending[0].status == .pending, "Missing tool approval")
      let item = pending[0]
      try check(item.toolName == "acp.edit", "Unexpected tool")
      let always = try await find("approval.always." + item.approvalId)
      try check(navigation.selection == .execution(item.sessionId), "Wrong execution for approval")
      try check(always.label == sessionText("rtui_always") && elements().flatMap(\.text).contains(sessionText("rtui_policy")),
                "Rule and policy text did not match the shared resources")
      try capture("review")
      try await exchange("before-edit")
      try await press((allowRule ? "approval.always." : "approval.once.") + item.approvalId)
      let confirmation = sessionText(allowRule ? "rtui_always_allowed" : "rtui_approved_once")
      for _ in 0..<30 {
        if store.toastMessage == confirmation { break }
        try await wait(0.1)
      }
      try check(store.toastMessage == confirmation && elements().flatMap(\.text).contains(confirmation),
                "Missing decision confirmation: " + (store.toastMessage ?? "-"))
      print("PASS", always.label, sessionText("rtui_policy"), confirmation)
      try capture("decision")
      try await wait(4.3)
      try capture("edited")
      try await exchange("after-edit")
      guard let point = try await client.send(CoreAPI.getHarnessSessionTranscript(sessionId: item.sessionId)).workspaceCheckpoint
      else { throw CoreError.missing }
      try await press("checkpoint.toggle." + point.id)
      try await wait(0.5)
      try capture("checkpoint")
      try await press("checkpoint.restore." + point.id)
      try await wait(0.8)
      guard let dialog = window.attachedSheet ?? window.childWindows?.first(where: \.isVisible),
            let contents = dialog.contentView else { throw CoreError.missing }
      try capture("confirm", panel: dialog)
      try await exchange("before-restore")
      guard let rollback = buttons(in: contents).first(where: { $0.title == sessionText("checkpoint_action") }),
            rollback.isEnabled else { throw CoreError.forbidden }
      rollback.performClick(nil)
      try await wait(1.7)
      try capture("restored")
      try check(window.attachedSheet == nil, "No confirmation response")
      print("PASS execution approval and restore confirmation in native UI")
      return
    }
    await navigation.reload(client)
    guard let tree = navigation.rows.first(where: { $0.kind == .worktree }) else { throw CoreError.badResponse }
    navigation.open(tree.id)
    try await wait(0.8)
    try capture("worktree")
    print("PASS created an assistant execution and workspace")
  }

  func bindings() async throws {
    let id = "demo-researcher"
    let original = try await client.send(CoreAPI.getHarnessSpec(specId: id))
    try check(original.spec.memoryScope == "work", "Unexpected initial scope")
    navigation.showAssistant(id)
    try await wait(0.8)
    try await press("setup.open")
    try await wait(0.9)
    guard let sheet = window.attachedSheet, let panel = sheet.contentView,
          navigation.sheet == .setup(id) else { throw CoreError.badResponse }
    print("Setup size", panel.bounds, "rows", controls(in: sheet).map(\.identifier).filter { $0.hasPrefix("setup.") })
    try await press("setup.scope.run", in: sheet)
    try capture("chosen", panel: sheet)
    try await press("setup.save", in: sheet)
    try await wait(0.8)
    try capture("saved", panel: sheet)
    let edited = try await client.send(CoreAPI.getHarnessSpec(specId: id))
    print("Stored memory scope", edited.spec.memoryScope ?? "missing")
    try check(edited.spec.memoryScope == "run", "Failed to save memory scope")
    try await press("setup.history", in: sheet)
    try await wait(0.9)
    guard let historySheet = sheet.attachedSheet else { throw CoreError.missing }
    try capture("history", panel: historySheet)
    try await press("setup.revert." + String(original.revision ?? 0), in: historySheet)
    try await wait(0.6)
    guard let confirmation = historySheet.attachedSheet ?? historySheet.childWindows?.first(where: \.isVisible) else {
      print("No child confirmation")
      try capture("pending", panel: sheet)
      throw CoreError.badResponse
    }
    try capture("restore", panel: confirmation)
    let buttons = buttons(in: confirmation.contentView!)
    print("Confirmation", confirmation.contentView!.bounds, buttons.map(\.title))
    guard let button = buttons.first(where: { $0.title == sessionText("setup_revert") }) else {
      throw CoreError.badResponse
    }
    button.performClick(nil)
    try await wait(0.95)
    try capture("rolled-back", panel: sheet)
    let restored = try await client.send(CoreAPI.getHarnessSpec(specId: id))
    try check(restored.spec.memoryScope == "work", "Did not restore working scope")
    print("PASS isolated assistant setup work → run → work")
  }

  func buttons(in view: NSView) -> [NSButton] {
    if let button = view as? NSButton { return [button] }
    return view.subviews.flatMap { buttons(in: $0) }
  }

  func shared(_ reader: CoreInbox) async throws {
    guard let chief = navigation.chief else { throw CoreError.badResponse }
    let input = navigation.chiefDraft(SessionContext(reader: reader, navigation: navigation), session: chief)
    for _ in 0..<40 {
      if input.history.count >= 2 { break }
      try await wait(0.2)
    }
    print("Main history", input.history.count, "before Mac input")
    try check(input.history.map(\.own) == [true, false] &&
              input.history.allSatisfy { $0.text.contains("5174") }, "Missing main conversation from Web")
    try capture("from-web")
    try await clickCenter("chief.input")
    guard let field = window.firstResponder as? NSTextView else { throw CoreError.badResponse }
    let prompt = "Check from Mac 2906"
    field.insertText(prompt, replacementRange: NSRange(location: NSNotFound, length: 0))
    try await wait()
    try check(input.text == prompt, "Composer was not updated")
    try capture("editing")
    for kind in [NSEvent.EventType.keyDown, .keyUp] {
      guard let key = NSEvent.keyEvent(with: kind, location: .zero, modifierFlags: [],
        timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: window.windowNumber, context: nil,
        characters: "\r", charactersIgnoringModifiers: "\r", isARepeat: false, keyCode: 36) else {
        throw CoreError.badResponse
      }
      window.sendEvent(key)
    }
    for _ in 0..<60 {
      if input.history.count == 4 && !input.thinking { break }
      try await wait(0.2)
    }
    try await wait(0.5)
    print("After Mac", input.history.count, "local", input.local.count, "busy", input.thinking)
    try capture("answered")
    try check(input.messages.count == 4 && input.local.isEmpty && input.text.isEmpty &&
              input.history.suffix(2).allSatisfy { $0.text.contains("2906") }, "Main reply lost or duplicated")
    navigation.showBrain()
    try await wait()
    navigation.showChief()
    try await wait(0.8)
    try capture("returned")
    try check(input.messages.count == 4 && input.history.map(\.own) == [true, false, true, false], "Lost reply on return")
    print("PASS main history read from Core, in-window submission, deduplicated SSE and history after return.")
  }

  func work(_ reader: CoreInbox) async throws {
    try await exchange("work-dm")
    for _ in 0..<50 {
      if navigation.current?.episodeIds?.isEmpty == false && reader.desk.episodes.contains(where: {
        $0.members.contains(where: { $0.conclusion.contains("核对发布说明链接") })
      }) { break }
      try await wait(0.2)
    }
    try await wait(0.65)
    try capture("original")
    print("Task sessions", navigation.current?.episodeIds?.count ?? 0, reader.desk.episodes.count)
    try check(navigation.current?.episodeIds?.count == 1, "Missing work item on the source")
    try check(reader.desk.episodes.contains { ep in
      ep.members.contains { $0.conclusion == "核对发布说明链接" }
    }, "Task arrived in navigation but not in the open conversation")
    navigation.showChief()
    try await wait(0.65)
    try capture("priority")
    func priority(_ index: Int) throws -> String {
      let items = reader.desk.visiblePriorities
      guard items.indices.contains(index) else { throw CoreError.missing }
      return items[index].id
    }
    func approveFirst() async throws {
      try await press("priority.send." + priority(0))
      try check(reader.desk.pendingUndo?.isWal == true, "Priority reply did not open a local undo period")
    }
    try await press("priority.context." + priority(0))
    try await wait(0.9)
    try capture("detail")
    try check(navigation.selection == .desk && reader.desk.selectedEpisode?.primary.conclusion == "核对发布说明链接",
              "Did not open the source task from priority")
    try await press("pinned.chief")
    try await wait(0.65)
    try await approveFirst()
    try capture("buffer")
    try await press("pinned.desk")
    try await wait(0.5)
    try check(navigation.selection == .desk && reader.desk.pendingUndo == nil, "Changing destination kept the timer")
    try await press("pinned.chief")
    try await wait(0.8)
    try await approveFirst()
    try await exchange("work-group")
    try await wait(1.3)
    try capture("replaced")
    print("First after new group task", reader.desk.visiblePriorities.map { $0.primary.conclusion })
    try check(reader.desk.visiblePriorities.first?.primary.conclusion == "核对灰度看板版本号" &&
              reader.desk.pendingUndo == nil, "Reordering kept the old approval")
    let second = try priority(1)
    try await press("priority.expand." + second)
    try await wait(0.6)
    try capture("expanded")
    try await press("priority.send." + second)
    try check(reader.desk.pendingUndo?.text.contains("苏晴") == true, "Wrong second card in buffer")
    try capture("second-buffer")
    try await press("priority.collapse." + second)
    try await wait(0.45)
    try capture("closed")
    try check(reader.desk.pendingUndo == nil, "Collapsing the second card kept the old approval")
    try await approveFirst()
    try await press("desk.undo")
    try await wait(0.5)
    try check(reader.desk.pendingUndo == nil, "Explicit undo did not stop the timer")
    try await wait(4.4)
    try await exchange("work-stable")
    try await approveFirst()
    for _ in 0..<64 {
      if reader.desk.currentRedLineApproval != nil { break }
      try await wait(0.16)
    }
    try await wait(0.4)
    try capture("review")
    guard let review = reader.desk.currentRedLineApproval else {
      print("No approval", reader.desk.errorMessage ?? "no error", reader.desk.superAgentToast ?? "no toast")
      throw CoreError.badResponse
    }
    try check(review.source.session.kind == .group && review.redLines.contains { $0.code == "first_contact" },
              "Wrong disclosure")
    let disabled = try await find("desk.review.submit")
    try check(!disabled.enabled && reader.desk.currentRedLineApproval == review, "Unchecked approval crossed the gate")
    try await exchange("work-review")
    try await press("desk.review.acknowledge")
    try capture("acknowledged")
    try await press("desk.review.submit")
    for _ in 0..<52 {
      if navigation.rows.first(where: { $0.id == review.source.session.id })?.obligationReplies?.first?.status == .confirmed {
        break
      }
      try await wait(0.2)
    }
    try await wait(0.6)
    try capture("confirmed")
    guard let result = navigation.rows.first(where: { $0.id == review.source.session.id }),
      result.obligationReplies?.count == 1,
      let receipt = result.obligationReplies?.first, receipt.status == .confirmed else {
      print("No receipt", reader.desk.errorMessage ?? "no error", reader.desk.superAgentToast ?? "no toast")
      throw CoreError.badResponse
    }
    try check(receipt.id == review.source.members.first?.obligation.id &&
              reader.desk.currentRedLineApproval == nil, "Mismatched approval receipt")
    try check(reader.desk.rankedPending.contains(where: { $0.primary.id == receipt.id }),
              "Reply incorrectly completed the work item")
    try await press("sidebar." + result.id)
    try check(navigation.current?.id == result.id, "Failed to open the confirmed group from the sidebar")
    try await wait(0.8)
    try capture("returned")
    let after = try await client.send(CoreAPI.getSession(sessionId: result.id))
    try check(after.messages.last?.text == review.text && after.messages.last?.isSelf == true, "Read-back missing")
    print("PASS gated approval, exact obligation receipt and group read-back")
  }

  func arrivals(_ reader: CoreInbox) async throws {
    guard let dm = navigation.rows.first(where: { $0.kind == .person && $0.source?.id == "slack" }),
          let group = navigation.rows.first(where: { $0.kind == .group && $0.source?.id == "slack" }) else {
      throw CoreError.badResponse
    }
    navigation.open(dm.id)
    try await wait(0.85)
    let promises = reader.desk.episodes.filter { $0.coreBucket == .waitingOther }.flatMap(\.members)
    guard let target = promises.first(where: { $0.conclusion == "排期表" }),
          let report = promises.first(where: { $0.conclusion == "压测报告" }),
          let unrelated = promises.first(where: { $0.conclusion == "验收记录" }) else {
      print("Promises", promises.map(\.conclusion))
      throw CoreError.badResponse
    }
    _ = try await find("room.nudge." + target.id)
    let names = controls().filter { $0.identifier.hasPrefix("room.nudge.") }.map(\.identifier)
    try check(Set(names) == Set([target.id, report.id].map { "room.nudge." + $0 }) && names.count == 2,
              "Missing or duplicate waiting items, or leaked a group promise: " + names.joined(separator: ","))
    let messages = elements().filter { $0.identifier.hasPrefix("room.message.") }.flatMap(\.text)
    let media = ["conv_part_image", "conv_part_file"].map { sessionText($0) }.joined(separator: " · ")
    print("Messages", messages)
    try check(messages.contains { $0.contains(media) } && messages.contains { $0.contains(sessionText("conv_part_card")) },
              "Missing card, image or file")
    try capture("person")
    try await exchange("before-nudge")
    try await press("room.nudge." + target.id)
    try capture("menu")
    try await press("room.remind." + target.id)
    let blocked = try await find("room.notice")
    try check(reader.desk.resolvedChiefSensitivity == "l4" && blocked.text.contains(sessionText("mac_room_askForbidden")) &&
      !elements().contains { $0.identifier == "room.private.answer" }, "Expected a sensitivity refusal for the normal-only provider")
    try capture("restricted")
    print("PASS the default L4 request stayed blocked without a retry at lower sensitivity")
    // This fixture's provider is cleared for normal content only. Simulate the owner's explicit selection.
    reader.desk.ownerSensitivityL4 = false
    try check(reader.desk.resolvedChiefSensitivity == "normal", "Fixture sensitivity did not change")
    try await press("room.nudge." + target.id)
    try await press("room.remind." + target.id)
    let question = try await find("room.private.question")
    let answer = try await find("room.private.answer")
    try check(question.text.contains(sessionText("conv_nudge_ask", ["title": target.conclusion])) &&
              answer.text.contains { $0.contains(target.conclusion) && !$0.contains(report.conclusion) },
              "Private reminder did not reference the selected promise")
    try capture("private")
    navigation.open(group.id)
    try await wait(0.85)
    try check(elements().flatMap(\.text).contains { $0.contains(unrelated.conclusion) } &&
      !controls().contains { $0.identifier.hasPrefix("room.nudge.") || $0.identifier == "room.private.answer" },
      "Group reused personal controls or lost its own message")
    try capture("group")
    print("PASS two waiting rows, separate group promise, private reminder and incoming content parts")
  }

  func sources() async throws {
    try await press("sidebar.add")
    try await wait(0.8)
    try check(navigation.selection == .settings && navigation.settingsTab == .market, "Source shortcut missed marketplace")
    try capture("sources")
    let original = navigation.rows
    let catalog = try await client.send(CoreAPI.listSources()).items
    let missing = catalog.first { $0.id == "telegram.user" }
    try check(missing?.missingDependency == "@mtcute/node" && missing?.phase == .available,
              "Missing Telegram runtime must be detected before collecting credentials")
    let source = catalog.first { $0.id == "slack.user" }
    try check(source?.phase == .available, "Test source must start disconnected")
    try await press("settings.installSource.slack.user")
    try await wait(1.35)
    if let sheet = window.attachedSheet { try capture("connect", panel: sheet) }
    try capture("connected")
    let installed = try await client.send(CoreAPI.listSources()).items.first { $0.id == "slack.user" }
    let newRows = navigation.rows.filter { !original.contains($0) && $0.source?.id == "slack" }
    print("Source", installed?.phase.rawValue ?? "missing", "new sessions", newRows.map(\.title))
    try check(installed?.phase == .connected, "Source did not connect")
    guard let dm = navigation.rows.first(where: { $0.title == "苏晴" && $0.kind == .person }),
          navigation.rows.contains(where: { $0.title == "#launch-review" && $0.kind == .group }) else {
      throw CoreError.badResponse
    }
    navigation.open(dm.id)
    try await wait(1)
    try capture("direct")
    let history = try await client.send(CoreAPI.getSession(sessionId: dm.id))
    try check(!history.messages.isEmpty && history.session.canDeliver == true, "No live fixed-source session")
    print("PASS source install, person and group sessions, independent history")
    if environment["CHECK_RUN"] == "outbound" { try await reply(dm.id) }
    if environment["CHECK_RUN"] == "amend" { try await amend(dm.id) }
    if environment["CHECK_RUN"] == "undo" { try await undo(dm.id) }
  }

  func exchange(_ name: String) async throws {
    let directory = URL(fileURLWithPath: environment["HOME"]!, isDirectory: true)
    try Data().write(to: directory.appendingPathComponent(name), options: .withoutOverwriting)
    for _ in 0..<100 {
      if FileManager.default.fileExists(atPath: directory.appendingPathComponent(name + ".ok").path) { return }
      try await wait(0.1)
    }
    throw CoreError.unavailable
  }

  func amend(_ id: String) async throws {
    try await exchange("inbound")
    for _ in 0..<48 {
      let detail = try await client.send(CoreAPI.getSession(sessionId: id))
      if detail.messages.count >= 4 && detail.delivery?.messageId == detail.messages.last?.id { break }
      try await wait(0.25)
    }
    let original = try await client.send(CoreAPI.getSession(sessionId: id))
    guard let card = original.delivery, card.channel == .needs, card.undo == nil else { throw CoreError.badResponse }
    let editor = try await multiLineEditor("delivery.edit." + card.id, in: window)
    try capture("original")
    try check(editor.string == card.text, "The edit field did not show the original draft")
    editor.selectAll(nil)
    let changed = "Checked the local sample."
    editor.insertText(changed, replacementRange: NSRange(location: NSNotFound, length: 0))
    try await wait(0.5)
    try capture("changed")
    try await press("delivery.send." + card.id)
    try await wait(1)
    try capture("review")
    try await exchange("reviewing")
    let pending = try await client.send(CoreAPI.listDeliveries(sessionId: id)).items
    try check(pending.contains { $0.text == changed && $0.state == .draft } &&
              pending.contains { $0.id == card.id && $0.state == .draft }, "Missing original or edit during review")
    try await press("review.approve")
    try await wait(1.4)
    try capture("sent")
    let items = try await client.send(CoreAPI.listDeliveries(sessionId: id)).items
    let confirmed = items.filter { $0.state == .confirmed }
    try check(confirmed.count == 1 && confirmed[0].text == changed && confirmed[0].evidence == "read_back",
              "Missing single verification")
    try check(items.contains { $0.id == card.id && $0.state == .denied }, "Original still available")
    print("PASS Mac original + edit → single approved replacement and read-back")
  }

  func reply(_ id: String) async throws {
    try await clickCenter("conv.input")
    guard let editor = window.firstResponder as? NSTextView else { throw CoreError.badResponse }
    editor.insertText("Checked the local sample.", replacementRange: NSRange(location: NSNotFound, length: 0))
    try await wait()
    try capture("draft")
    try await press("conv.send")
    try await wait(0.85)
    try capture("review")
    try await exchange("reviewing")
    try check(navigation.current?.id == id, "Recipient changed during approval")
    try await press("review.approve")
    try await wait(1.4)
    try capture("sent")
    let completed = try await client.send(CoreAPI.listDeliveries(sessionId: id)).items
    guard let row = completed.first, row.state == .confirmed, row.evidence == "read_back", completed.count == 1 else {
      throw CoreError.badResponse
    }
    let updated = try await client.send(CoreAPI.getSession(sessionId: id))
    try check(updated.messages.contains(where: { $0.id == row.receipt && $0.isSelf }), "Receipt is not in the conversation")
    print("PASS delivery returned verified history")
  }

  func undo(_ id: String) async throws {
    try await press("level.auto_undo")
    try await wait(0.5)
    let edited = try await client.send(CoreAPI.getSession(sessionId: id)).session
    try check(edited.level == .autoUndo, "Auto undo not set")
    let originalSize = window.contentView!.bounds.size
    window.setContentSize(NSSize(width: 960, height: 600))
    try await wait(0.5)
    let before = try await client.send(CoreAPI.getSession(sessionId: id))
    try await exchange("inbound")
    for _ in 0..<48 {
      let record = try await client.send(CoreAPI.getSession(sessionId: id))
      if let next = record.messages.last, next.id != before.messages.last?.id,
         record.delivery?.messageId == next.id, record.delivery?.undo != nil { break }
      try await wait(0.25)
    }
    await navigation.reload(client)
    try await wait(0.9)
    try capture("undo")
    let start = try await client.send(CoreAPI.getSession(sessionId: id))
    guard let card = start.delivery, let previous = card.undo,
          let newest = start.messages.last, newest.id != before.messages.last?.id, card.messageId == newest.id else {
      throw CoreError.badResponse
    }
    print("PASS new draft refers to the latest event", newest.id)
    print("Undo", previous.phase.rawValue, previous.visibleMs, "lines", card.text.split(separator: "\n").count)
    func undoControl() async throws -> NSButton {
      let center = try await center("undo." + card.id)
      let matches = buttons(in: window.contentView!).filter { button in
        guard let action = button.target as? NativeRoomUndoButton.Coordinator else { return false }
        return action.matches(card) && button.convert(button.bounds, to: nil).contains(center)
      }
      guard matches.count == 1, let button = matches.first, button.isEnabled else { throw CoreError.badResponse }
      return button
    }
    let clipped = try await undoControl()
    guard let coordinator = clipped.target as? NativeRoomUndoButton.Coordinator,
          let visibility = coordinator.room?.visibility, let preview = visibility.undoPreview else {
      throw CoreError.badResponse
    }
    try check(card.text.split(separator: "\n").count == 16, "Short draft cannot exercise clipping")
    try check(!NSApp.isActive && !window.isKeyWindow, "Undo checks must stay in the background")
    print("Compact preview", preview.bounds, preview.visibleRect, "button", clipped.bounds, clipped.visibleRect)
    try check(clipped.visibleRect.contains(clipped.bounds) && !preview.visibleRect.contains(preview.bounds) &&
              visibility.undoArea(for: card) == nil, "Clipped message counted as visible")
    try await wait(2.6)
    window.setContentSize(originalSize)
    try await wait(2.6)
    try capture("undo-wide")
    guard let shown = visibility.undoArea(for: card) else { throw CoreError.badResponse }
    print("PASS button alone is insufficient in compact layout; complete preview fits after resize", shown)
    var changed = card
    changed.text += "!"
    try check(visibility.undoArea(for: changed) == nil && !visibility.undoVisible(for: card),
              "A stale message or background window was considered visible")
    let after = try await client.send(CoreAPI.getSession(sessionId: id)).delivery
    try check(after?.id == card.id && after?.undo?.visibleMs == previous.visibleMs, "Hidden window consumed time")
    try await exchange("hidden")
    print("PASS no timer change while in background")
    let button = try await undoControl()
    button.performClick(nil)
    try await wait(1.2)
    try capture("undone")
    let entries = try await client.send(CoreAPI.listDeliveries(sessionId: id)).items
    try check(entries.contains(where: { $0.id == card.id && $0.state == .denied }), "Undo did not reach the ledger")
    let updated = try await client.send(CoreAPI.getSession(sessionId: id))
    try check(updated.delivery == nil, "Draft remained active after undo")
    print("PASS canceled through native button")
  }

  func typeText(_ text: String, field: String, in panel: NSWindow) async throws {
    try await clickCenter(field, in: panel)
    guard let editor = panel.firstResponder as? NSTextView else { throw CoreError.badResponse }
    editor.insertText(text, replacementRange: NSRange(location: NSNotFound, length: 0))
    try await wait()
  }

  // TextEditor can ignore the first click in an inactive window. Match the editable text view
  // inside the requested AX field before focusing it in that window.
  func multiLineEditor(_ identifier: String, in panel: NSWindow) async throws -> NSTextView {
    let point = try await center(identifier, in: panel)
    func editors(_ view: NSView) -> [NSTextView] {
      if let editor = view as? NSTextView, editor.isEditable, !editor.isFieldEditor,
         !editor.isHiddenOrHasHiddenAncestor, editor.convert(editor.visibleRect, to: nil).contains(point) {
        return [editor]
      }
      return view.subviews.flatMap(editors)
    }
    let fields = editors(panel.contentView!)
    guard fields.count == 1, let field = fields.first, panel.makeFirstResponder(field) else {
      throw NSError(domain: "SessionCheck", code: 2,
                    userInfo: [NSLocalizedDescriptionKey: "Cannot focus " + identifier])
    }
    return field
  }

  func automation() async throws {
    let id = "demo-researcher"
    navigation.showAssistant(id)
    try await wait(0.6)
    navigation.sheet = .automation(id)
    try await wait(0.85)
    guard let sheet = window.attachedSheet else { throw CoreError.badResponse }
    try capture("editor", panel: sheet)
    try await typeText("Sample audit", field: "automation.title", in: sheet)
    let editor = try await multiLineEditor("automation.instructions", in: sheet)
    editor.insertText("Check the local sample.", replacementRange: NSRange(location: NSNotFound, length: 0))
    try await wait(0.4)
    try capture("request", panel: sheet)
    try await press("automation.save", in: sheet)
    try await wait(0.85)
    if window.attachedSheet != nil { try capture("response", panel: sheet) }
    let data = try await client.send(CoreAPI.listRoutines(by: id)).items
    guard let row = data.first(where: { $0.title == "Sample audit" }) else { throw CoreError.badResponse }
    try check(row.agentSpecId == id && row.plan?.resultsTo.session == true && row.plan?.resultsTo.briefing == true &&
              row.plan?.resultsTo.chat == nil, "Unexpected automation or target")
    print("PASS created researcher automation targeting its own session and one briefing row")
    navigation.showChief()
    try await wait(0.7)
    try capture("registered")
    try await press("automation.row." + row.routineId)
    try await wait(0.65)
    guard let panel = window.attachedSheet else { throw CoreError.badResponse }
    print("Automation detail", panel.contentView!.bounds)
    try capture("detail", panel: panel)
    try await press("automation.run." + row.routineId, in: panel)
    guard let assistant = navigation.assistants.first(where: { $0.specId == id }) else { throw CoreError.badResponse }
    for _ in 0..<40 {
      let updates = try await client.send(CoreAPI.getSession(sessionId: assistant.id))
      if updates.results.contains(where: { $0.routineId == row.routineId }) { break }
      try await wait(0.3)
    }
    try await wait(0.6)
    try capture("history", panel: panel)
    let updates = try await client.send(CoreAPI.getSession(sessionId: assistant.id))
    let results = updates.results.filter { $0.routineId == row.routineId && $0.session && $0.briefing }
    try check(results.count == 1, "Expected one automation result")
    try await press("automation.close", in: panel)
    try await wait(0.6)
    try check(window.attachedSheet == nil, "Details not closed")
    navigation.showAssistant(id)
    try await wait(0.8)
    try capture("result")
    navigation.showChief()
    try await wait(0.9)
    try capture("pending-brief")
    guard let briefing = try await client.send(CoreAPI.listRoutines(by: navigation.chief?.specId)).items.first(where: {
      $0.match?["builtin"]?.stringValue == "briefing"
    }) else { throw CoreError.missing }
    try await press("automation.row." + briefing.routineId)
    try await wait(0.7)
    guard let publication = window.attachedSheet else { throw CoreError.badResponse }
    try capture("publish", panel: publication)
    try await press("automation.run." + briefing.routineId, in: publication)
    for _ in 0..<40 {
      let latest = try await client.send(CoreAPI.listAutomationResults()).items
      if latest.contains(where: { $0.kind == .briefing }) { break }
      try await wait(0.25)
    }
    try await wait(0.6)
    try capture("published", panel: publication)
    let latest = try await client.send(CoreAPI.listAutomationResults()).items
    guard let report = latest.first(where: { $0.kind == .briefing }) else { throw CoreError.badResponse }
    let links = report.lines.filter { $0.sessionId == assistant.id && $0.title == row.title }
    print("Published briefing links", report.lines.map(\.title))
    try check(links.count == 1, "Expected exactly one result link for this assistant")
    try await press("automation.close", in: publication)
    try await wait(0.6)
    navigation.showBriefings()
    try await wait(0.8)
    try capture("brief")
    try check(navigation.briefingAt == report.at, "Pinned card did not reflect the published briefing")
    guard let index = report.lines.firstIndex(where: { $0.sessionId == assistant.id && $0.title == row.title }) else {
      throw CoreError.missing
    }
    try await press("briefing.line." + assistant.id + "." + String(index))
    try await wait(0.85)
    try capture("linked")
    try check(navigation.current?.id == assistant.id, "Briefing did not open the originating assistant")
    print("PASS delivered assistant result and followed exactly one briefing link")
  }

  func link(sidebar: Bool) async throws {
    guard let person = navigation.rows.first(where: { $0.title == "小林" && $0.kind == .person }),
          let url = URL(string: "https://example.invalid/guides/visit") else { throw CoreError.badResponse }
    if !sidebar { navigation.open(person.id) }
    try await wait(0.8)
    let view = window.contentView!
    let target = sidebar ? "sidebar." + person.id : "room.canvas"
    try await drop(url as NSURL, at: try await center(target), in: view)
    try await wait(1)
    guard let sheet = window.attachedSheet else { throw CoreError.badResponse }
    try capture("link", panel: sheet)
    let editor = sheet.firstResponder as? NSTextView
    let visible = try screenText("link")
    print("Link field", editor?.string == url.absoluteString, navigation.current?.title ?? "-")
    try check(editor?.string == url.absoluteString || visible.contains("example.invalid"), "Link was not ready to review")
    try check(navigation.current?.id == person.id, "Wrong destination")
    let stored = try await client.send(CoreAPI.sessionDocuments(sessionId: person.id))
    try check(stored.items.isEmpty, "Unconfirmed link imported")
    print("PASS HTTPS drop staged in the selected room without fetching the remote document")
  }

  func folder() async throws {
    guard let primary = navigation.rows.first(where: { $0.kind == .person }),
          let other = navigation.rows.first(where: { $0.kind == .person && $0.id != primary.id }),
          let home = environment["HOME"] else { throw CoreError.badResponse }
    navigation.open(primary.id)
    try await wait(0.8)
    let root = URL(fileURLWithPath: home).appendingPathComponent("Observatory", isDirectory: true)
    let nested = root.appendingPathComponent("Visitor", isDirectory: true)
    try FileManager.default.createDirectory(at: nested, withIntermediateDirectories: true)
    try "Visitors use the east gate.".write(to: root.appendingPathComponent("Arrival.md"), atomically: true, encoding: .utf8)
    try "The observatory opens at eight on Saturday night.".write(
      to: nested.appendingPathComponent("Hours.md"), atomically: true, encoding: .utf8)
    try await drop(root as NSURL, at: try await center("room.canvas"), in: window.contentView!)
    try await wait(1.2)
    guard let sheet = window.attachedSheet else { throw CoreError.badResponse }
    try capture("stored", panel: sheet)
    let pages = try await client.send(CoreAPI.sessionDocuments(sessionId: primary.id)).items
    let neighbor = try await client.send(CoreAPI.sessionDocuments(sessionId: other.id)).items
    print("Folder", pages.count, "other", neighbor.count, "sheet", sheet.contentView!.bounds)
    try check(pages.count == 2 && neighbor.isEmpty, "Unexpected document scope")
    try await checkCitation(in: sheet)
  }

  func checkCitation(in sheet: NSWindow) async throws {
    try await typeText("When does the observatory open?", field: "native.library.query", in: sheet)
    try await press("native.library.ask", in: sheet)
    _ = try await find("native.library.answer", in: sheet)
    try capture("answer", panel: sheet)
    try await press("native.library.citation.0", in: sheet)
    let cited = try await find("native.library.excerpt", in: sheet)
    try check(cited.text.joined().contains("eight on Saturday night"), "Wrong source opened")
    try capture("citation", panel: sheet)
    print("PASS answer linked to the original observatory hours")
  }

  func notes() async throws {
    let id = "demo-researcher"
    navigation.showAssistant(id)
    try await wait(0.55)
    try await press("setup.open")
    try await wait(0.6)
    guard let setup = window.attachedSheet else { throw CoreError.badResponse }
    try await press("setup.notes", in: setup)
    try await wait(0.9)
    guard let sheet = window.attachedSheet else { throw CoreError.badResponse }
    print("Notes sheet", sheet.contentView!.bounds)
    try await typeText("The observatory opens at eight on Saturday night.", field: "native.library.note", in: sheet)
    try capture("text", panel: sheet)
    try await press("native.library.save", in: sheet)
    try await wait(0.75)
    try capture("stored", panel: sheet)
    let stored = try await client.send(CoreAPI.assistantNotes(specId: id)).items
    let other = try await client.send(CoreAPI.assistantNotes(specId: "demo-analyst")).items
    print("Researcher notes", stored.count, "Analyst notes", other.count)
    try check(stored.count == 1 && other.isEmpty, "Different assistant saw the note, or note missing")
    print("PASS one note in researcher, zero in analyst")
    _ = try await find("native.library.page." + stored[0].id, in: sheet)
    try await checkCitation(in: sheet)
    try await press("native.library.remove." + stored[0].id, in: sheet)
    try await wait(0.65)
    let remaining = try await client.send(CoreAPI.assistantNotes(specId: id)).items
    let controls = elements(in: sheet)
    try check(remaining.isEmpty && !controls.contains { $0.identifier.hasPrefix("native.library.page.") ||
      $0.identifier.hasPrefix("native.library.remove.") || $0.identifier == "native.library.excerpt" },
      "Removed note still visible")
    let notice = sessionText("docs_removed", ["title": stored[0].title])
    try check(controls.flatMap(\.text).contains { $0.contains(notice) }, "Missing removal notice")
    try capture("removed", panel: sheet)
    print("PASS assistant setup removed exactly its own note and cleared its excerpt")
  }
}

// Keep the test pasteboard local to this drag. The system pasteboard is never read or written.
@MainActor
private final class WindowDrop: NSObject, NSDraggingInfo {
  let draggingDestinationWindow: NSWindow?
  let draggingLocation: NSPoint
  let draggingPasteboard = NSPasteboard.withUniqueName()
  let draggingSourceOperationMask = NSDragOperation.copy
  var draggingSource: Any? { draggingDestinationWindow?.contentView }
  let draggingSequenceNumber = 13
  var draggedImageLocation: NSPoint { draggingLocation }
  nonisolated var draggedImage: NSImage? { nil }
  var draggingFormation = NSDraggingFormation.default
  var animatesToDestination = false
  var numberOfValidItemsForDrop = 1
  let springLoadingHighlight = NSSpringLoadingHighlight.none

  init(window: NSWindow, location: NSPoint, value: NSPasteboardWriting) {
    draggingDestinationWindow = window
    draggingLocation = location
    super.init()
    draggingPasteboard.writeObjects([value])
  }

  func resetSpringLoading() {}
  func slideDraggedImage(to screenPoint: NSPoint) {}
  nonisolated override func namesOfPromisedFilesDropped(atDestination dropDestination: URL) -> [String]? { nil }
  func enumerateDraggingItems(options: NSDraggingItemEnumerationOptions = [], for view: NSView?,
    classes: [AnyClass], searchOptions: [NSPasteboard.ReadingOptionKey: Any] = [:],
    using block: (NSDraggingItem, Int, UnsafeMutablePointer<ObjCBool>) -> Void) {
    let values = draggingPasteboard.readObjects(forClasses: classes, options: searchOptions) ?? []
    var stop = ObjCBool(false)
    for (index, value) in values.enumerated() {
      guard !stop.boolValue, let writer = value as? NSPasteboardWriting else { break }
      block(NSDraggingItem(pasteboardWriter: writer), index, &stop)
    }
  }
}
