import AppKit
import SwiftUI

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
  window.contentMinSize = NSSize(width: 960, height: 600)
  window.appearance = NSAppearance(named: .aqua)
  window.backgroundColor = .white
  let hosting = NSHostingView(rootView: ChatView(inbox: inbox).ignoresSafeArea())
  hosting.sizingOptions = []
  window.contentView = hosting
  window.setContentSize(size)
  window.center()
  return window
}
