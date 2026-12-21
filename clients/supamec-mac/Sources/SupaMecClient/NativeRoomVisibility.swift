import AppKit
import Combine
import SwiftUI
import SupaMecAPI

@MainActor
final class NativeRoomVisibility {
  weak var host: NSView?
  weak var undoButton: NSButton?
  weak var undoPreview: NativeRoomUndoPreview.Anchor?
  var invalidate: (() -> Void)?
  var enabled = true
  private var observers = Set<AnyCancellable>()
  private var sleeping = Set<Notification.Name>()
  private var earliestPulse = ContinuousClock.now
  private var visibleSince: ContinuousClock.Instant?
  private var lastCheck: ContinuousClock.Instant?

  init() {
    let center = NotificationCenter.default
    for name in [NSApplication.willResignActiveNotification, NSApplication.didResignActiveNotification,
                 NSApplication.willHideNotification] {
      center.publisher(for: name).sink { [weak self] _ in self?.invalidate?() }.store(in: &observers)
    }
    for name in [NSWindow.didResignKeyNotification, NSWindow.willMiniaturizeNotification,
                 NSWindow.willCloseNotification, NSWindow.willBeginSheetNotification,
                 NSWindow.didChangeOcclusionStateNotification] {
      center.publisher(for: name).sink { [weak self] event in
        guard let self, let window = event.object as? NSWindow, window === host?.window else { return }
        if name != NSWindow.didChangeOcclusionStateNotification || !window.occlusionState.contains(.visible) {
          invalidate?()
        }
      }.store(in: &observers)
    }
    let workspace = NSWorkspace.shared.notificationCenter
    for (stop, resume) in [(NSWorkspace.willSleepNotification, NSWorkspace.didWakeNotification),
                           (NSWorkspace.screensDidSleepNotification, NSWorkspace.screensDidWakeNotification),
                           (NSWorkspace.sessionDidResignActiveNotification, NSWorkspace.sessionDidBecomeActiveNotification)] {
      workspace.publisher(for: stop).sink { [weak self] _ in
        self?.sleeping.insert(stop)
        self?.invalidate?()
      }.store(in: &observers)
      workspace.publisher(for: resume).sink { [weak self] _ in
        self?.sleeping.remove(stop)
        self?.invalidate?()
      }.store(in: &observers)
    }
  }

  var readable: Bool {
    guard enabled, sleeping.isEmpty, !NSApp.isHidden, let host,
          !host.isHiddenOrHasHiddenAncestor, let window = host.window,
          !window.isMiniaturized else { return false }
    return true
  }

  var active: Bool {
    guard enabled, sleeping.isEmpty, NSApp.isActive, !NSApp.isHidden, NSApp.modalWindow == nil,
          let host, !host.isHiddenOrHasHiddenAncestor, !host.visibleRect.isEmpty,
          let window = host.window, window.isVisible, window === NSApp.keyWindow, window.isKeyWindow,
          window.isOnActiveSpace, window.alphaValue > 0, host.alphaValue > 0,
          !window.isMiniaturized, window.attachedSheet == nil, window.occlusionState.contains(.visible)
    else { return false }
    return true
  }

  /// The button can remain fully visible after the timer and the start of a long message scroll away.
  /// Measure the actual content in the same scroll view and require the exact card we're about to acknowledge.
  func undoArea(for card: SessionDelivery) -> NSRect? {
    guard !card.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
          let preview = undoPreview, preview.displayed == card,
          let button = undoButton, button.isEnabled,
          let target = button.target as? NativeRoomUndoButton.Coordinator, target.matches(card),
          let window = host?.window, button.window === window, preview.window === window,
          let root = window.contentView else { return nil }
    for view in [preview, button] as [NSView] {
      guard !view.isHiddenOrHasHiddenAncestor, view.alphaValue > 0, !view.bounds.isEmpty,
            view.visibleRect.contains(view.bounds) else { return nil }
    }
    let area = preview.convert(preview.bounds, to: nil).union(button.convert(button.bounds, to: nil))
    return root.visibleRect.contains(root.convert(area, from: nil)) ? area : nil
  }

  func undoVisible(for card: SessionDelivery) -> Bool {
    guard active, let area = undoArea(for: card), let button = undoButton,
          let window = button.window, let root = window.contentView else { return false }
    let center = NSPoint(x: button.bounds.midX, y: button.bounds.midY)
    guard let hit = root.hitTest(button.convert(center, to: root.superview)),
          hit === button || hit.isDescendant(of: button) else { return false }
    let screen = window.convertToScreen(area)
    guard NSScreen.screens.contains(where: { $0.visibleFrame.contains(screen) }) else { return false }
    let points = [
      window.convertPoint(toScreen: button.convert(center, to: nil)),
      NSPoint(x: screen.midX, y: screen.midY),
      NSPoint(x: screen.minX + 1, y: screen.maxY - 1), NSPoint(x: screen.maxX - 1, y: screen.maxY - 1),
      NSPoint(x: screen.minX + 1, y: screen.minY + 1), NSPoint(x: screen.maxX - 1, y: screen.minY + 1),
    ]
    return points.allSatisfy {
      NSWindow.windowNumber(at: $0, belowWindowWithWindowNumber: 0) == window.windowNumber
    }
  }

  func deferPulse() {
    earliestPulse = .now
    visibleSince = nil
    lastCheck = nil
  }

  func pulseDue() -> Bool {
    let now = ContinuousClock.now
    if let lastCheck, now - lastCheck > .seconds(1) { deferPulse() }
    lastCheck = now
    if visibleSince == nil { visibleSince = now }
    guard now >= earliestPulse else { return false }
    earliestPulse = now + .milliseconds(1800)
    return true
  }

  var continuousMs: Int {
    guard let visibleSince, let lastCheck else { return 0 }
    let observed = min(lastCheck - visibleSince, .seconds(4)).components
    return Int(observed.seconds * 1000 + observed.attoseconds / 1_000_000_000_000_000)
  }
}

@MainActor
struct NativeRoomHost: NSViewRepresentable {
  let visibility: NativeRoomVisibility

  func makeNSView(context: Context) -> NSView {
    let view = Anchor()
    visibility.host = view
    return view
  }

  private final class Anchor: NSView {
    override func hitTest(_ point: NSPoint) -> NSView? { nil }
  }

  func sizeThatFits(_ proposal: ProposedViewSize, nsView: NSView, context: Context) -> CGSize? {
    proposal.replacingUnspecifiedDimensions()
  }

  func updateNSView(_ view: NSView, context: Context) {
    visibility.host = view
    visibility.enabled = context.environment.isEnabled
  }
}

@MainActor
struct NativeRoomUndoPreview: NSViewRepresentable {
  let visibility: NativeRoomVisibility
  let card: SessionDelivery

  final class Anchor: NSView {
    var displayed: SessionDelivery?
    override func hitTest(_ point: NSPoint) -> NSView? { nil }
  }

  func makeNSView(context: Context) -> Anchor { Anchor() }

  func sizeThatFits(_ proposal: ProposedViewSize, nsView: Anchor, context: Context) -> CGSize? {
    proposal.replacingUnspecifiedDimensions()
  }

  func updateNSView(_ view: Anchor, context: Context) {
    view.displayed = card
    visibility.undoPreview = view
  }

  static func dismantleNSView(_ view: Anchor, coordinator: ()) {
    view.displayed = nil
  }
}

@MainActor
struct NativeRoomUndoButton: NSViewRepresentable {
  let room: NativeRoomModel
  let card: SessionDelivery

  @MainActor
  final class Coordinator: NSObject {
    weak var room: NativeRoomModel?
    let displayed: SessionDelivery

    init(_ card: SessionDelivery) { displayed = card }

    func matches(_ card: SessionDelivery) -> Bool {
      card.id == displayed.id && card.version == displayed.version && card.messageId == displayed.messageId && card.text == displayed.text
    }

    @objc func undo() {
      guard let room, let card = room.detail?.delivery, card.undo != nil, matches(card) else { return }
      room.dismiss(card)
    }
  }

  func makeCoordinator() -> Coordinator { Coordinator(card) }

  func makeNSView(context: Context) -> NSButton {
    let button = NSButton(title: sessionText("conv_undo"), target: context.coordinator, action: #selector(Coordinator.undo))
    button.bezelStyle = .rounded
    button.bezelColor = .controlAccentColor
    return button
  }

  func updateNSView(_ button: NSButton, context: Context) {
    context.coordinator.room = room
    button.title = sessionText("conv_undo")
    button.isEnabled = context.environment.isEnabled
    room.visibility.undoButton = button
  }

  static func dismantleNSView(_ button: NSButton, coordinator: Coordinator) {
    if let room = coordinator.room, room.visibility.undoButton === button {
      room.visibility.undoButton = nil
      room.visibility.deferPulse()
      Task { @MainActor in
        if room.visibility.undoButton == nil { room.pauseUndo() }
      }
    }
  }
}
