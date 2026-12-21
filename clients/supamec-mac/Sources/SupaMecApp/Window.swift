import AppKit
import SwiftUI
import SupaMecClient

@MainActor
func makeWindow(inbox: Inbox, size: NSSize) -> NSWindow {
  let window = NSWindow(
    contentRect: NSRect(origin: .zero, size: size),
    styleMask: [.titled, .closable, .miniaturizable, .resizable, .fullSizeContentView],
    backing: .buffered, defer: false)
  window.title = "SupaMec · Super Agent"
  window.titleVisibility = .hidden
  window.titlebarAppearsTransparent = true
  window.titlebarSeparatorStyle = .none
  window.isReleasedWhenClosed = false
  window.appearance = NSAppearance(named: WorkbenchThemeStore.shared.active.isDark ? .darkAqua : .aqua)
  window.backgroundColor = .windowBackgroundColor
  let viewport = NSView(frame: NSRect(origin: .zero, size: size))
  let hosting = NSHostingView(rootView: ChatView(inbox: inbox).ignoresSafeArea())
  hosting.sizingOptions = []
  hosting.frame = viewport.bounds
  hosting.autoresizingMask = [.width, .height]
  viewport.addSubview(hosting)
  window.contentView = viewport
  window.contentMinSize = NSSize(width: 960, height: 600)
  window.setContentSize(size)
  window.center()
  return window
}
