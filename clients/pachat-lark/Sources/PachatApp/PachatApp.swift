import AppKit
import SwiftUI
import PachatClient

@main
enum PachatLauncher {
  @MainActor static func main() {
    guard let mode = ReadOnlyLaunchMode(arguments: Array(CommandLine.arguments.dropFirst())) else {
      FileHandle.standardError.write(Data("Usage: PachatLark [--fixture | --check-fixture]\n".utf8))
      exit(64)
    }
    do {
      let inbox = try ReadOnlyInbox()
      switch mode {
      case .checkFixture: print(inbox.summary)
      case .fixture:
        let app = NSApplication.shared
        let delegate = FixtureDelegate(inbox)
        app.delegate = delegate
        app.setActivationPolicy(.regular)
        withExtendedLifetime(delegate) { app.run() }
      }
    } catch {
      FileHandle.standardError.write(Data((error.localizedDescription + "\n").utf8))
      exit(1)
    }
  }
}

@MainActor
private final class FixtureDelegate: NSObject, NSApplicationDelegate {
  private let inbox: ReadOnlyInbox
  private var window: NSWindow?
  init(_ inbox: ReadOnlyInbox) { self.inbox = inbox }

  func applicationDidFinishLaunching(_ notification: Notification) {
    let window = NSWindow(contentViewController: NSHostingController(rootView: ChatView(inbox: inbox)))
    window.title = "Pachat Lark · 只读样例"
    window.setContentSize(NSSize(width: 1024, height: 650))
    window.center()
    window.makeKeyAndOrderFront(nil)
    NSApp.activate(ignoringOtherApps: true)
    self.window = window
  }
  func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { true }
}
