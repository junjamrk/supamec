import AppKit
import SwiftUI
@preconcurrency import SupaMecClient

@main
enum SupaMecLauncher {
  @MainActor static func main() {
    let arguments = Array(CommandLine.arguments.dropFirst())
    let desktopBundle = Bundle.main.bundleIdentifier == DesktopMigration.appDomain
    var connection = DesktopMigration.currentLaunchEnvironment
    if desktopBundle && arguments.isEmpty && connection.url == nil, let layout = BundledCore.layout() {
      do {
        let core = try startBundledCore(layout)
        connection = (core.url.absoluteString, core.token, connection.headless)
      } catch {
        fail("SupaMec Core 无法启动", error.localizedDescription)
      }
    }
    guard let mode = ReadOnlyLaunchMode(arguments: arguments, coreURL: connection.url, desktopBundle: desktopBundle) else {
      if desktopBundle && arguments.isEmpty {
        fail("请连接本机 SupaMec Core", "请通过启动器传入 --core 和本机 Core 地址，或设置 MEC_CORE_URL。")
      }
      FileHandle.standardError.write(Data("Usage: SupaMecMac [--fixture | --check-fixture | --core <loopback-url>]\n".utf8))
      exit(64)
    }
    do {
      switch mode {
      case .checkFixture: print(try ReadOnlyInbox().summary)
      case .fixture:
        run(SupaMecClient.ChatView(inbox: try ReadOnlyInbox()), title: "SupaMec · 只读样例")
      case .core(let url):
        if desktopBundle {
          DesktopMigration.migrateAppPreferences()
        }
        let app = NSApplication.shared
        let delegate = DesktopDelegate(coreURL: url, token: connection.token ?? "")
        app.delegate = delegate
        app.setActivationPolicy(.regular)
        withExtendedLifetime(delegate) { app.run() }
      }
    } catch {
      FileHandle.standardError.write(Data((error.localizedDescription + "\n").utf8))
      exit(1)
    }
  }

  /// Starts (or reuses) the Core shipped in the app and stops it when the app quits.
  /// Outbound writes stay off until the owner opts in with `MEC_CORE_MODE=live` or the
  /// `supamec.core.liveWrites` preference; the autonomy matrix still gates every send.
  @MainActor private static func startBundledCore(_ layout: BundledCore.Layout) throws -> BundledCore {
    let environment = ProcessInfo.processInfo.environment
    let live = !BundledCore.lockedToObserve(environment: environment)
      && (environment["MEC_CORE_MODE"] == "live" || UserDefaults.standard.bool(forKey: "supamec.core.liveWrites"))
    let core = try BundledCore.start(layout: layout, stateDir: BundledCore.stateDirectory(), live: live)
    core.onRestarted = { launch in
      Task { @MainActor in
        guard let reader = (NSApp.delegate as? DesktopDelegate)?.inbox?.personalInbox else { return }
        reader.reconfigure(baseURL: launch.url, token: launch.token)
      }
    }
    bundledCore = core
    BundledCore.activeShared = core
    terminationObserver = NotificationCenter.default.addObserver(
      forName: NSApplication.willTerminateNotification, object: nil, queue: .main
    ) { _ in
      MainActor.assumeIsolated {
        NativeOutboundModeController.shared.releaseKeepAwakeAssertion()
      }
      core.stop()
    }
    return core
  }

  @MainActor private static var bundledCore: BundledCore?
  @MainActor private static var terminationObserver: NSObjectProtocol?

  @MainActor private static func fail(_ title: String, _ detail: String) -> Never {
    let app = NSApplication.shared
    app.setActivationPolicy(.regular)
    app.activate(ignoringOtherApps: true)
    let alert = NSAlert()
    alert.messageText = title
    alert.informativeText = detail
    alert.runModal()
    FileHandle.standardError.write(Data((title + ": " + detail + "\n").utf8))
    exit(64)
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
