import AppKit
import SwiftUI

@MainActor
private struct DesktopRootView: View {
  let inbox: Inbox
  let prepare: () async throws -> Void
  @ObservedObject var preferences: DesktopPreferences
  @ObservedObject var settings: DesktopSettingsPresentation
  @Environment(\.accessibilityReduceMotion) private var systemReduced

  var body: some View {
    ZStack {
      ChatView(inbox: inbox, prepareConnection: prepare)
        .disabled(settings.isShowing).accessibilityHidden(settings.isShowing)
      if settings.isShowing {
        DesktopSettingsView(preferences: preferences, onDismiss: { settings.close() })
          .zIndex(1).transition(.opacity)
      }
    }.ignoresSafeArea()
      .animation(
        systemReduced || preferences.reduceMotion ? nil : .easeOut(duration: 0.18),
        value: settings.isShowing
      )
      .onReceive(NotificationCenter.default.publisher(for: .supamecOpenSettings)) { _ in
        NSApp.keyWindow?.makeFirstResponder(nil)
        settings.show(.general, preferences: preferences)
      }
      .onReceive(NotificationCenter.default.publisher(for: .supamecOpenAbout)) { _ in
        NSApp.keyWindow?.makeFirstResponder(nil)
        settings.show(.about, preferences: preferences)
      }
      .onReceive(NotificationCenter.default.publisher(for: .supamecCloseSettings)) { _ in
        settings.close()
      }
  }
}

@MainActor
func makeWindow(
  inbox: Inbox, size: NSSize, preferences: DesktopPreferences? = nil,
  settings: DesktopSettingsPresentation? = nil, prepare: @escaping () async throws -> Void
) -> NSWindow {
  let window = NSWindow(
    contentRect: NSRect(origin: .zero, size: size),
    styleMask: [.titled, .closable, .miniaturizable, .resizable, .fullSizeContentView],
    backing: .buffered, defer: false)
  window.title = "SupaMec · Super Agent"
  window.titleVisibility = .hidden
  window.titlebarAppearsTransparent = true
  window.titlebarSeparatorStyle = .none
  window.isReleasedWhenClosed = false
  window.contentMinSize = NSSize(width: 960, height: 600)
  window.appearance = NSAppearance(named: .aqua)
  window.backgroundColor = .white
  let hosting = NSHostingView(
    rootView: DesktopRootView(
      inbox: inbox, prepare: prepare,
      preferences: preferences ?? .shared, settings: settings ?? .shared))
  hosting.sizingOptions = []
  window.contentView = hosting
  window.setContentSize(size)
  window.center()
  return window
}
