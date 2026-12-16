import AppKit
import Foundation
import SwiftUI
import CryptoKit
import SupaMecClient
import UserNotifications
import Combine
import SupaMecAPI

@MainActor
final class CoreHostWorkspace {
  let store: Inbox
  private let domain: String
  private let temporary: Bool
  private let defaults: UserDefaults
  private var feedUpdates:AnyCancellable?
  private var accountRefresh:Task<Void,Never>?
  private var accountObservers:[NSObjectProtocol]=[]
  private var workspaceObservers:[NSObjectProtocol]=[]
  private var stateProbe: StateProbe?
  private var notificationTracker: NotificationAuthorizationTracker?

  convenience init(url: URL, token: String, temporary: Bool = false) throws {
    let api = try CoreClient(baseURL: url, token: token)
    let profile = SHA256.hash(data: Data((url.absoluteString + "\n" + token).utf8))
      .map { String(format: "%02x", $0) }.joined()
    let owner = Identity(label: DesktopPreferences.shared.text("我", "Me"), icon: "me")
    let workers = DeskWorker.allCases.map { Identity(label: $0.name, icon: $0.assetName) }
    self.init(reader: CoreInbox(client: api), demo: DemoData(chats: [], messages: [], identities: [owner] + workers), profile: temporary ? nil : profile)
    if defaults.object(forKey: "v2.showPersonalReminders") as? Bool ?? (store.selected == nil) {
      let showLedger = defaults.object(forKey: "v2.showPersonalLedger") as? Bool ?? false
      store.openReminders(persist:false,ledger:showLedger)
    }
    installAccountFeed(AccountChatFeed(client:api))
    let tracker = NotificationAuthorizationTracker(preferencesEnabled: {
      DesktopPreferences.shared.notifications
    })
    notificationTracker = tracker
    let probe = StateProbe(client: api, canNotifyProvider: {
      tracker.canNotify
    })
    stateProbe = probe
    probe.start()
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
        if store.identity=="me" {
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
    let workspaceID = profile ?? UUID().uuidString
    domain = DesktopMigration.workspaceDomain(for: workspaceID)
    if let profile { DesktopMigration.migrateWorkspacePreferences(for: profile) }
    defaults = UserDefaults(suiteName: domain)!
    let location = profile == nil ? FileManager.default.temporaryDirectory :
      FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
    let attachments = DesktopMigration.workspaceAttachments(for: workspaceID, under: location)
    store = Inbox(demo: demo, defaults: defaults,
                  localDisplayName: DesktopPreferences.shared.text("我", "Me"), attachmentDirectory: attachments)
    store.personalInbox = reader
  }

  func startReceipts(deliver: (@MainActor (UNNotificationRequest) async -> Void)? = nil) {
    store.personalInbox?.startLive(defaults: defaults) { [weak self] link in
      guard let self else { return }
      let prefs = DesktopPreferences.shared
      guard deliver != nil || prefs.notifications else { return }
      let content = UNMutableNotificationContent()
      content.title = "SupaMec"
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
          let reader = store.personalInbox else { return false }
    let identity = store.identity, room = store.selected
    return await reader.openReceipt(link) { [weak self] in
      guard let self, store.personalInbox === reader,
            store.identity == identity, store.selected == room else { return false }
      if store.identity != "me" { store.selectIdentity("me") }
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
  @ObservedObject var superAgent: SuperAgentStore
  @ObservedObject var harness: HarnessCockpitStore
  @ObservedObject var memory: DualBrainMemoryStore
  let reader: CoreInbox

  init(inbox: Inbox, desk: DeskStore, reader: CoreInbox) {
    self.inbox = inbox
    self.desk = desk
    let sa = reader.superAgent
    self.superAgent = sa
    self.harness = sa.harness
    self.memory = sa.memory
    self.reader = reader
  }

  private func openDesk(_ sub: DeskSubView) {
    superAgent.route = .normal
    if inbox.identity != "me" { inbox.selectIdentity("me") }
    desk.subView = sub
    inbox.openReminders(ledger: true)
  }

  private func openChief() {
    superAgent.route = .normal
    if inbox.identity != "me" { inbox.selectIdentity("me") }
    inbox.openReminders(ledger: false)
  }

  private func focusSlot(_ index: Int) {
    let visible = harness.runtimes.filter { !$0.hidden }
    guard index >= 0, index < visible.count else { return }
    let rt = visible[index]
    if let blocked = harness.sessions(for: rt.id).first(where: { $0.state == .blocked }) {
      superAgent.openSession(blocked.sessionId)
    } else {
      superAgent.openRuntime(rt.id)
    }
  }

  var body: some View {
    ZStack {
      Button("") { openDesk(.queue) }.keyboardShortcut("1", modifiers: .command)
      Button("") { openDesk(.canvas) }.keyboardShortcut("2", modifiers: .command)
      Button("") { openChief() }.keyboardShortcut("3", modifiers: .command)
      Button("") { superAgent.toggleMe() }.keyboardShortcut("0", modifiers: .command)
      Button("") { desk.paletteOpen = true }.keyboardShortcut("k", modifiers: .command)
      Button("") { superAgent.dockCollapsed.toggle() }.keyboardShortcut("b", modifiers: [.command, .shift])
      Button("") { superAgent.openSettings(tab: .general) }.keyboardShortcut(",", modifiers: .command)
      Group {
        Button("") { focusSlot(0) }.keyboardShortcut("1", modifiers: .control)
        Button("") { focusSlot(1) }.keyboardShortcut("2", modifiers: .control)
        Button("") { focusSlot(2) }.keyboardShortcut("3", modifiers: .control)
        Button("") { focusSlot(3) }.keyboardShortcut("4", modifiers: .control)
        Button("") { focusSlot(4) }.keyboardShortcut("5", modifiers: .control)
        Button("") { focusSlot(5) }.keyboardShortcut("6", modifiers: .control)
        Button("") { focusSlot(6) }.keyboardShortcut("7", modifiers: .control)
        Button("") { focusSlot(7) }.keyboardShortcut("8", modifiers: .control)
        Button("") { focusSlot(8) }.keyboardShortcut("9", modifiers: .control)
      }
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
    .supamecOnboarding(superAgent.onboarding)
  }
}

/// Reactive sidebar container switching cleanly between normal SupaMec sidebar and "我" Super Agent sidebar.
struct SuperAgentSidebarHost<NormalSidebar: View>: View {
  @ObservedObject var superAgent: SuperAgentStore
  let reduceMotion: Bool
  let onExitMe: () -> Void
  @ViewBuilder let normalSidebar: () -> NormalSidebar

  var body: some View {
    ZStack {
      if superAgent.route == .me {
        SuperAgentMeSidebar(store: superAgent, reduceMotion: reduceMotion, onExitMe: onExitMe)
          .frame(width: 274)
          .transition(reduceMotion ? .identity : .opacity.combined(with: .move(edge: .leading)))
      } else {
        normalSidebar()
          .frame(width: 274)
          .transition(reduceMotion ? .identity : .opacity)
      }
    }
    .frame(width: 274)
    .animation(reduceMotion ? nil : .easeOut(duration: 0.17), value: superAgent.route == .me)
  }
}

/// Reactive pinned desk/assistant controls synced to live SuperAgentStore route & assistant name.
struct SuperAgentNormalPinnedHost: View {
  @ObservedObject var inbox: Inbox
  @ObservedObject var superAgent: SuperAgentStore
  @ObservedObject var memory: DualBrainMemoryStore
  let reader: CoreInbox
  let reduceMotion: Bool
  let english: Bool

  init(inbox: Inbox, superAgent: SuperAgentStore, reader: CoreInbox, reduceMotion: Bool, english: Bool) {
    self.inbox = inbox
    self.superAgent = superAgent
    self.memory = superAgent.memory
    self.reader = reader
    self.reduceMotion = reduceMotion
    self.english = english
  }

  private var motion: Animation? { reduceMotion ? nil : .easeOut(duration: 0.18) }

  var body: some View {
    VStack(spacing: 0) {
      let askPrefix = english ? "Ask " : "问 "
      DeskPaletteButton(title: askPrefix + memory.profile.assistantName) {
        reader.desk.paletteOpen = true
      }
      DeskPinnedRow(
        kind: .agent,
        selected: superAgent.route == .normal && inbox.identity == "me" && inbox.remindersOpen && !inbox.ledgerOpen,
        inbox: reader
      ) {
        withAnimation(motion) {
          superAgent.route = .normal
          if inbox.identity != "me" { inbox.selectIdentity("me") }
          inbox.openReminders(ledger: false)
        }
      }
      DeskPinnedRow(
        kind: .desk,
        selected: superAgent.route == .normal && inbox.identity == "me" && inbox.remindersOpen && inbox.ledgerOpen,
        inbox: reader
      ) {
        withAnimation(motion) {
          superAgent.route = .normal
          if inbox.identity != "me" { inbox.selectIdentity("me") }
          inbox.openReminders(ledger: true)
        }
      }
      SuperAgentSidebarSessions(store: superAgent, reduceMotion: reduceMotion)
    }
  }
}

/// Reactive main-stage container routing .me / .runtime / .session cleanly atop normal SupaMec views.
struct SuperAgentStageHost<NormalStage: View>: View {
  @ObservedObject var inbox: Inbox
  @ObservedObject var superAgent: SuperAgentStore
  let reader: CoreInbox
  let reduceMotion: Bool
  @ViewBuilder let normalStage: () -> NormalStage

  private var motion: Animation? { reduceMotion ? nil : .easeOut(duration: 0.16) }

  private func openDeskEpisode(_ epId: String?, sub: DeskSubView) {
    withAnimation(motion) {
      superAgent.route = .normal
      if inbox.identity != "me" { inbox.selectIdentity("me") }
      if let epId { reader.desk.selectedId = epId }
      reader.desk.subView = sub
      inbox.openReminders(ledger: true)
    }
  }

  var body: some View {
    let customActive = superAgent.route != .normal
    ZStack {
      normalStage()
        .opacity(customActive ? 0 : 1)
        .disabled(customActive)
        .allowsHitTesting(!customActive)
        .accessibilityHidden(customActive)

      switch superAgent.route {
      case .normal:
        EmptyView()
      case .me:
        SuperAgentMeStageView(inbox: reader, reduceMotion: reduceMotion) { epId, sub in
          openDeskEpisode(epId, sub: sub)
        }
        .transition(.opacity)
      case .runtime(let id):
        SuperAgentRuntimeStageView(runtimeId: id, store: superAgent, desk: reader.desk) {
          openDeskEpisode(nil, sub: .queue)
        }
        .transition(.opacity)
      case .session(let id):
        SuperAgentSessionStageView(sessionId: id, store: superAgent, desk: reader.desk) { epId in
          openDeskEpisode(epId, sub: .queue)
        }
        .transition(.opacity)
      }
    }
    .frame(maxWidth: .infinity, maxHeight: .infinity)
    .overlay(alignment: .top) { ModelSetupBanner(onboarding: superAgent.onboarding) }
    .animation(motion, value: superAgent.route)
  }
}

/// Centered dimmed modal & toast layer matching native SupaMec 0.4.0 rounded-24 aesthetic.
struct SuperAgentModalHost: View {
  @ObservedObject var inbox: Inbox
  @ObservedObject var superAgent: SuperAgentStore
  @ObservedObject var memory: DualBrainMemoryStore
  @ObservedObject var desk: DeskStore
  @ObservedObject var prefs = DesktopPreferences.shared
  let reader: CoreInbox
  let reduceMotion: Bool

  init(inbox: Inbox, superAgent: SuperAgentStore, desk: DeskStore, reader: CoreInbox, reduceMotion: Bool) {
    self.inbox = inbox
    self.superAgent = superAgent
    self.memory = superAgent.memory
    self.desk = desk
    self.reader = reader
    self.reduceMotion = reduceMotion
  }

  private var motion: Animation? { reduceMotion ? nil : .easeOut(duration: 0.16) }

  var body: some View {
    ZStack {
      if superAgent.settingsOpen {
        modalBackdrop { superAgent.settingsOpen = false }
        SuperAgentSettingsModal(
          store: superAgent,
          desk: desk,
          bridge: SuperSettingsBridge(
            showInMenuBar: $prefs.showInMenuBar,
            notifications: prefs.notifications,
            sound: $prefs.sound,
            expandLongMessages: $prefs.expandLongMessages,
            language: $prefs.language,
            messageFontSize: $prefs.messageFontSize,
            reduceMotion: $prefs.reduceMotion,
            strictHideOnResign: inbox.strictHideOnResign,
            coreURL: reader.coreURLString,
            accountID: inbox.accountFeed?.account,
            versionLabel: "\(prefs.installedVersion) (\(prefs.buildNumber))",
            onToggleNotifications: { on in Task { await prefs.setNotifications(on) } },
            onToggleStrictHide: { inbox.toggleStrictHideOnResign() },
            onResetDemo: { desk.resetOverlays() },
            notificationsBlocked: prefs.notificationsBlocked,
            onOpenNotificationSettings: { prefs.openNotificationSettings() },
            openAtLogin: Binding(get: { prefs.openAtLogin }, set: { prefs.setLoginItem($0) }),
            openAtLoginNeedsApproval: prefs.loginItemNeedsApproval,
            onApproveLoginItem: { prefs.approveLoginItem() },
            downloadFolder: (prefs.downloadDirectory.path as NSString).abbreviatingWithTildeInPath,
            onChooseDownloadFolder: { prefs.chooseDirectory(in: NSApp.keyWindow) },
            errorMessage: prefs.error,
            about: AnyView(DesktopAboutView(preferences: prefs))
          ),
          onClose: { superAgent.settingsOpen = false }
        )
        .transition(.opacity.combined(with: .scale(scale: reduceMotion ? 1 : 0.97)))
      }

      if superAgent.profileOpen {
        modalBackdrop { superAgent.profileOpen = false }
        SuperAgentProfileModal(store: superAgent) {
          superAgent.profileOpen = false
        }
        .transition(.opacity.combined(with: .scale(scale: reduceMotion ? 1 : 0.97)))
      }

      if superAgent.addCliOpen {
        modalBackdrop { superAgent.addCliOpen = false }
        SuperAgentAddCliSheet(store: superAgent) {
          superAgent.addCliOpen = false
        }
        .transition(.opacity.combined(with: .scale(scale: reduceMotion ? 1 : 0.97)))
      }

      if let pending = superAgent.pendingDispatch {
        modalBackdrop { superAgent.pendingDispatch = nil }
        SuperAgentDispatchModal(pending: pending, store: superAgent, desk: desk) {
          superAgent.pendingDispatch = nil
        }
        .transition(.opacity.combined(with: .scale(scale: reduceMotion ? 1 : 0.97)))
      }

      // Floating bottom-center undo & micro toast
      VStack(spacing: 8) {
        Spacer()
        if let undo = memory.pendingMemoryUndo {
          HStack(spacing: 12) {
            Text(verbatim: undo.message)
              .font(Theme.font(12, .semibold))
              .foregroundStyle(.white)
            Button("撤销 (5s)") {
              memory.undoDeleteMemory()
            }
            .font(Theme.font(11.5, .bold))
            .foregroundStyle(Color(rgb: 0xd8ccff))
          }
          .padding(.horizontal, 16).padding(.vertical, 10)
          .background(Color(rgb: 0x141414).opacity(0.94), in: Capsule())
          .shadow(color: .black.opacity(0.22), radius: 14, y: 6)
          .transition(.move(edge: .bottom).combined(with: .opacity))
        }
        if let toast = superAgent.toastMessage {
          Text(verbatim: toast)
            .font(Theme.font(12, .semibold))
            .foregroundStyle(.white)
            .padding(.horizontal, 16).padding(.vertical, 9)
            .background(Color(rgb: 0x141414).opacity(0.9), in: Capsule())
            .shadow(color: .black.opacity(0.18), radius: 12, y: 5)
            .transition(.move(edge: .bottom).combined(with: .opacity))
            .allowsHitTesting(false)
        }
      }
      .padding(.bottom, 22)
    }
    .task(id: superAgent.settingsOpen) {
      guard superAgent.settingsOpen else { return }
      prefs.error = nil
      await prefs.refreshSystemState()
    }
    .onReceive(NotificationCenter.default.publisher(for: NSApplication.didBecomeActiveNotification)) { _ in
      if superAgent.settingsOpen { Task { await prefs.refreshSystemState() } }
    }
    .animation(motion, value: superAgent.settingsOpen)
    .animation(motion, value: superAgent.profileOpen)
    .animation(motion, value: superAgent.addCliOpen)
    .animation(motion, value: superAgent.pendingDispatch)
    .animation(motion, value: superAgent.toastMessage)
    .animation(motion, value: memory.pendingMemoryUndo?.item.id)
  }

  private func modalBackdrop(action: @escaping () -> Void) -> some View {
    Button(action: action) {
      Color(rgb: 0x141028).opacity(0.28).contentShape(Rectangle())
    }
    .buttonStyle(.plain)
    .focusable(false)
    .accessibilityHidden(true)
    .ignoresSafeArea()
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
