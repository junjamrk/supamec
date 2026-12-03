import AppKit
import SwiftUI
import PachatClient

@main
enum PachatLauncher {
  @MainActor static func main() {
    guard let mode = ReadOnlyLaunchMode(arguments: Array(CommandLine.arguments.dropFirst())) else {
      FileHandle.standardError.write(Data("Usage: PachatLark [--fixture | --check-fixture | --core <loopback-url>]\n".utf8))
      exit(64)
    }
    do {
      switch mode {
      case .checkFixture: print(try ReadOnlyInbox().summary)
      case .fixture:
        run(ChatView(inbox: try ReadOnlyInbox()), title: "Pachat Lark · 只读样例")
      case .core(let url):
        let token = getenv("AIU_CORE_TOKEN").map { String(cString: $0) } ?? ""
        let client = try CoreReadClient(baseURL: url, token: token)
        run(CoreInboxView(inbox: CoreInbox(client: client)), title: "Pachat Lark · 个人提醒")
      }
    } catch {
      FileHandle.standardError.write(Data((error.localizedDescription + "\n").utf8))
      exit(1)
    }
  }

  @MainActor private static func run<V: View>(_ view: V, title: String) {
    let app = NSApplication.shared
    let delegate = WindowDelegate(controller: NSHostingController(rootView: view), title: title)
    app.delegate = delegate
    app.setActivationPolicy(.regular)
    withExtendedLifetime(delegate) { app.run() }
  }
}

@MainActor
private final class WindowDelegate: NSObject, NSApplicationDelegate {
  private let controller: NSViewController
  private let title: String
  private var window: NSWindow?
  init(controller: NSViewController, title: String) { self.controller = controller; self.title = title }

  func applicationDidFinishLaunching(_ notification: Notification) {
    let window = NSWindow(contentViewController: controller)
    window.title = title
    window.setContentSize(NSSize(width: 1024, height: 650))
    window.center()
    window.makeKeyAndOrderFront(nil)
    NSApp.activate(ignoringOtherApps: true)
    self.window = window
  }
  func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { true }
}
