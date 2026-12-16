import AppKit
import SwiftUI
import SupaMecClient

@main
enum SupaMecLauncher {
  @MainActor static func main() {
    guard let mode = ReadOnlyLaunchMode(arguments: Array(CommandLine.arguments.dropFirst())) else {
      FileHandle.standardError.write(Data("Usage: SupaMecMac [--fixture | --check-fixture | --core <loopback-url>]\n".utf8))
      exit(64)
    }
    do {
      switch mode {
      case .checkFixture: print(try ReadOnlyInbox().summary)
      case .fixture:
        run(ChatView(inbox: try ReadOnlyInbox()), title: "SupaMec Lark · 只读样例")
      case .core(let url):
        let token = getenv("SUPAMEC_CORE_TOKEN").map { String(cString: $0) } ?? ""
        let client = try CoreReadClient(baseURL: url, token: token)
        run(CoreInboxView(inbox: CoreInbox(client: client)), title: "SupaMec Lark · 个人提醒")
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
    let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 1280, height: 820),
                          styleMask: [.titled, .closable, .miniaturizable, .resizable, .fullSizeContentView],
                          backing: .buffered, defer: false)
    window.contentViewController = controller
    window.titleVisibility = .hidden
    window.titlebarAppearsTransparent = true
    window.titlebarSeparatorStyle = .none
    window.appearance = NSAppearance(named: .aqua)
    window.contentMinSize = NSSize(width: 960, height: 600)
    window.title = title
    let available = NSScreen.main?.visibleFrame.size ?? NSSize(width: 1280, height: 820)
    window.setContentSize(NSSize(width: min(1280, available.width), height: min(820, available.height)))
    window.center()
    window.makeKeyAndOrderFront(nil)
    NSApp.activate(ignoringOtherApps: true)
    self.window = window
  }
  func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { true }
}
