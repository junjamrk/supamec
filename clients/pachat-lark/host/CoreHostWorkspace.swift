import AppKit
import Foundation
import CryptoKit
import PachatClient

// The genuine Pachat shell can be attached before the v2 account adapter is ready.
// Legacy controls cannot reach the old account service from this process.
final class UnavailableAccountTransport: URLProtocol, @unchecked Sendable {
  override class func canInit(with request: URLRequest) -> Bool { true }
  override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
  override func startLoading() {
    client?.urlProtocol(self, didFailWithError: CoreHostWorkspace.connectionError)
  }
  override func stopLoading() {}
}

@MainActor
final class CoreHostWorkspace {
  nonisolated static var connectionError: NSError {
    NSError(domain: "PachatCore", code: 1, userInfo: [NSLocalizedDescriptionKey:
      "此 Core 工作区已接入个人提醒。飞书账号会话的接入仍在进行中。"])
  }
  let store: Inbox
  private let domain: String
  private let temporary: Bool
  private let defaults: UserDefaults

  convenience init() throws {
    let env = ProcessInfo.processInfo.environment
    let args = Array(CommandLine.arguments.dropFirst())
    let input = args.isEmpty ? ["--core", env["AIU_CORE_URL"] ?? ""] : args
    guard case .core(let url) = ReadOnlyLaunchMode(arguments: input) else {
      throw NSError(domain: "PachatCore", code: 2, userInfo: [NSLocalizedDescriptionKey:
        "请通过启动器传入 --core 和本机 Core 地址，或设置 AIU_CORE_URL。"])
    }
    try self.init(url: url, token: env["AIU_CORE_TOKEN"] ?? "")
  }

  convenience init(url: URL, token: String, temporary: Bool = false) throws {
    let api = try CoreReadClient(baseURL: url, token: token)
    let profile = SHA256.hash(data: Data((url.absoluteString + "\n" + token).utf8))
      .map { String(format: "%02x", $0) }.joined()
    let owner = Identity(label: DesktopPreferences.shared.text("我", "Me"), icon: "me")
    self.init(reader: CoreInbox(client: api), demo: DemoData(chats: [], messages: [], identities: [owner]), profile: temporary ? nil : profile)
    if defaults.object(forKey: "v2.showPersonalReminders") as? Bool ?? (store.selected == nil) {
      store.openReminders()
    }
  }

  init(reader: CoreInbox?, demo: DemoData, profile: String? = nil) {
    temporary = profile == nil
    domain = "local.pachat.core.workspace." + (profile ?? UUID().uuidString)
    defaults = UserDefaults(suiteName: domain)!
    let config = URLSessionConfiguration.ephemeral
    config.protocolClasses = [UnavailableAccountTransport.self]
    let location = profile == nil ? FileManager.default.temporaryDirectory :
      FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
    let attachments = location.appendingPathComponent(domain).appendingPathComponent("MessageAttachments")
    store = Inbox(demo: demo, api: Backend(configuration: config), defaults: defaults,
                  localDisplayName: DesktopPreferences.shared.text("我", "Me"), attachmentDirectory: attachments)
    store.personalInbox = reader
  }

  func finish() { if temporary { defaults.removePersistentDomain(forName: domain) } }
}
