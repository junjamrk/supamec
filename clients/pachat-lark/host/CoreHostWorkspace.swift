import AppKit
import Foundation
import SwiftUI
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
  private var workspaceObservers:[NSObjectProtocol]=[]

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
    let workers = DeskWorker.allCases.map { Identity(label: $0.name, icon: $0.assetName) }
    self.init(reader: CoreInbox(client: api), demo: DemoData(chats: [], messages: [], identities: [owner] + workers), profile: temporary ? nil : profile)
    if defaults.object(forKey: "v2.showPersonalReminders") as? Bool ?? (store.selected == nil) {
      let showLedger = defaults.object(forKey: "v2.showPersonalLedger") as? Bool ?? true
      store.openReminders(persist:false,ledger:showLedger)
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
      MainActor.assumeIsolated {
        guard let self, self.defaults.bool(forKey: "v2.strictHideOnResign") else { return }
        self.suspendAccountChats()
      }
    })
    accountObservers.append(center.addObserver(forName:NSApplication.didBecomeActiveNotification,object:NSApp,queue:.main) { [weak self] _ in
      MainActor.assumeIsolated { self?.resumeAccountChats() }
    })
    let wsCenter = NSWorkspace.shared.notificationCenter
    workspaceObservers.append(wsCenter.addObserver(forName:NSWorkspace.screensDidSleepNotification,object:nil,queue:.main) { [weak self] _ in
      MainActor.assumeIsolated {
        self?.store.personalInbox?.desk.privacyMasked = true
        self?.suspendAccountChats()
      }
    })
    workspaceObservers.append(wsCenter.addObserver(forName:NSWorkspace.screensDidWakeNotification,object:nil,queue:.main) { [weak self] _ in
      MainActor.assumeIsolated {
        self?.resumeAccountChats()
        Task { await self?.store.personalInbox?.desk.refresh() }
      }
    })
    resumeAccountChats()
    Task { [weak self] in await self?.store.personalInbox?.desk.refresh() }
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
          await store.readSelectedAccountRoom()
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
    for observer in workspaceObservers { NSWorkspace.shared.notificationCenter.removeObserver(observer) }
    workspaceObservers.removeAll()
    store.accountFeed?.suspend()
    feedUpdates=nil
    store.personalInbox?.stopLive()
    if temporary { defaults.removePersistentDomain(forName: domain) }
  }
}

struct DeskHostOverlays: View {
  @ObservedObject var inbox: Inbox
  @ObservedObject var desk: DeskStore
  let reader: CoreInbox

  private func openDesk(_ sub: DeskSubView) {
    inbox.contacts = false
    if inbox.identity != "me" { inbox.selectIdentity("me") }
    desk.subView = sub
    inbox.openReminders(ledger: true)
  }

  private func openChief() {
    inbox.contacts = false
    if inbox.identity != "me" { inbox.selectIdentity("me") }
    inbox.openReminders(ledger: false)
  }

  var body: some View {
    ZStack {
      Button("") { openDesk(.queue) }.keyboardShortcut("1", modifiers: .command)
      Button("") { openDesk(.canvas) }.keyboardShortcut("2", modifiers: .command)
      Button("") { openChief() }.keyboardShortcut("3", modifiers: .command)
      Button("") { desk.paletteOpen = true }.keyboardShortcut("k", modifiers: .command)
    }
    .frame(width: 0, height: 0)
    .opacity(0)
    .accessibilityHidden(true)
    .sheet(isPresented: $desk.paletteOpen) {
      ChiefPaletteSheet(inbox: reader, onNavigateDesk: openDesk, onNavigateChief: openChief)
    }
    .sheet(isPresented: $desk.walSheetOpen) {
      DeskWalLogSheet(inbox: reader)
    }
  }
}

struct DeskPaletteButton: View {
  let title: String
  let action: () -> Void

  var body: some View {
    Button(action: action) {
      HStack(spacing: 7) {
        Image(systemName: "sparkles")
          .font(.system(size: 12.5, weight: .semibold))
          .foregroundStyle(Theme.agent)
        Text(title).font(Theme.font(13.5, .semibold)).lineLimit(1)
        Spacer(minLength: 4)
        Text("⌘K")
          .font(.system(size: 11, weight: .medium, design: .monospaced))
          .foregroundStyle(Theme.muted)
      }
      .padding(.horizontal, 14)
      .frame(maxWidth: .infinity)
      .frame(height: 38)
      .background(.white.opacity(0.92), in: Capsule())
      .overlay(Capsule().strokeBorder(Theme.ink, lineWidth: 1.5))
      .contentShape(Capsule())
    }
    .buttonStyle(.plain)
    .padding(.horizontal, 3)
    .padding(.bottom, 8)
  }
}

struct DeskSidebarLabel: View {
  let text: String
  var body: some View {
    Text(text)
      .font(Theme.font(11.5, .semibold))
      .foregroundStyle(Theme.muted)
      .frame(maxWidth: .infinity, alignment: .leading)
      .padding(.horizontal, 10)
      .padding(.top, 12)
      .padding(.bottom, 5)
  }
}
