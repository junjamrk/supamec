import AppKit
import Foundation
import CryptoKit
import PachatClient
import UserNotifications
import Combine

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
      "请在 Core 的账号配置中启用飞书会话。"])
  }
  let store: Inbox
  private let domain: String
  private let temporary: Bool
  private let defaults: UserDefaults
  private var feedUpdates:AnyCancellable?
  private var accountRefresh:Task<Void,Never>?
  private var accountObservers:[NSObjectProtocol]=[]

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
      store.openReminders(persist:false,ledger:defaults.bool(forKey:"v2.showPersonalLedger"))
    }
    installAccountFeed(AccountChatFeed(client:api))
  }

  func installAccountFeed(_ feed:AccountChatFeed) {
    store.accountFeed=feed
    feedUpdates=feed.objectWillChange.sink { [weak store] _ in store?.objectWillChange.send() }
  }

  func startAccountChats() {
    guard store.accountFeed != nil,accountObservers.isEmpty else { return }
    let center=NotificationCenter.default
    accountObservers.append(center.addObserver(forName:NSApplication.didResignActiveNotification,object:NSApp,queue:.main) { [weak self] _ in
      MainActor.assumeIsolated { self?.suspendAccountChats() }
    })
    accountObservers.append(center.addObserver(forName:NSApplication.didBecomeActiveNotification,object:NSApp,queue:.main) { [weak self] _ in
      MainActor.assumeIsolated { self?.resumeAccountChats() }
    })
    resumeAccountChats()
  }
  private func suspendAccountChats() {
    accountRefresh?.cancel()
    if store.isAccountRoom(store.details?.id) { store.details=nil }
    store.accountFeed?.suspend()
  }
  private func resumeAccountChats() {
    accountRefresh?.cancel()
    accountRefresh=Task { [weak self] in
      while !Task.isCancelled {
        guard let self,let feed=store.accountFeed else { return }
        if store.identity=="me" && !store.contacts {
          await feed.directory()
          guard !Task.isCancelled else { return }
          if let details=store.details,store.isAccountRoom(details.id),!store.accountRooms.contains(where:{$0.id==details.id}) { store.details=nil }
          if defaults.object(forKey:"v2.showPersonalReminders")==nil, store.selected==nil,let first=store.accountRooms.first {
            store.choose(first)
          } else { await store.readSelectedAccountRoom() }
          if !feed.enabled && feed.directoryError==nil { return }
        }
        try? await Task.sleep(nanoseconds:45_000_000_000)
      }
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

  func startReceipts(deliver: (@MainActor (UNNotificationRequest) async -> Void)? = nil) {
    store.personalInbox?.startLive(defaults: defaults) { [weak self] link in
      guard let self else { return }
      let prefs = DesktopPreferences.shared
      guard deliver != nil || prefs.notifications else { return }
      let content = UNMutableNotificationContent()
      content.title = "Pachat"
      content.body = prefs.text("你有一条个人提醒。", "You have a personal reminder.")
      content.threadIdentifier = domain
      content.userInfo = ["workspace":domain, "receipt":link.id, "decision":link.decisionID]
      if prefs.sound { content.sound = .default }
      let request = UNNotificationRequest(identifier:domain + "." + link.id, content:content, trigger:nil)
      if let deliver { await deliver(request) }
      else {
        do { try await UNUserNotificationCenter.current().add(request) }
        catch let failure as NSError where failure.domain == UNErrorDomain &&
          failure.code == UNError.Code.notificationsNotAllowed.rawValue { return }
      }
    }
  }

  func openReceipt(_ info: [AnyHashable: Any]) async -> Bool {
    guard info["workspace"] as? String == domain, let id = info["receipt"] as? String,
          let decision = info["decision"] as? Int, let link = PersonalReceiptLink(id:id, decisionID:decision),
          let reader = store.personalInbox, !store.live else { return false }
    let identity = store.identity, room = store.selected, contacts = store.contacts
    return await reader.openReceipt(link) { [weak self] in
      guard let self, !store.live, store.personalInbox === reader,
            store.identity == identity, store.selected == room, store.contacts == contacts else { return false }
      if store.sheet { store.closeSheet() }
      if store.identity != "me" { store.selectIdentity("me") }
      store.contacts = false
      store.openReminders()
      return store.remindersOpen
    }
  }

  func finish() {
    accountRefresh?.cancel()
    for observer in accountObservers { NotificationCenter.default.removeObserver(observer) }
    accountObservers.removeAll()
    store.accountFeed?.suspend()
    feedUpdates=nil
    store.personalInbox?.stopLive()
    if temporary { defaults.removePersistentDomain(forName: domain) }
  }
}
