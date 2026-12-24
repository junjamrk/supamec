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
  private var privacyObservers:[NSObjectProtocol]=[]
  private var workspaceObservers:[NSObjectProtocol]=[]
  private var stateProbe: StateProbe?
  private var notificationTracker: NotificationAuthorizationTracker?

  convenience init(url: URL, token: String, temporary: Bool = false) throws {
    let api = try CoreClient(baseURL: url, token: token)
    let profile = SHA256.hash(data: Data((url.absoluteString + "\n" + token).utf8))
      .map { String(format: "%02x", $0) }.joined()
    let owner = Identity(label: DesktopPreferences.shared.text("我", "Me"), icon: "me")
    self.init(reader: CoreInbox(client: api), demo: DemoData(chats: [], messages: [], identities: [owner]), profile: temporary ? nil : profile)
    if defaults.object(forKey: "v2.showPersonalReminders") as? Bool ?? (store.selected == nil) {
      let showLedger = defaults.object(forKey: "v2.showPersonalLedger") as? Bool ?? false
      store.openReminders(persist:false,ledger:showLedger)
    }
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

  func startSessionWorkspace() {
    guard store.personalInbox != nil, privacyObservers.isEmpty else { return }
    let center=NotificationCenter.default
    privacyObservers.append(center.addObserver(forName:NSApplication.didResignActiveNotification,object:NSApp,queue:.main) { [weak self] _ in
      MainActor.assumeIsolated {
        guard let self, self.defaults.bool(forKey: "v2.strictHideOnResign") else { return }
        self.maskSessions()
      }
    })
    let wsCenter = NSWorkspace.shared.notificationCenter
    workspaceObservers.append(wsCenter.addObserver(forName:NSWorkspace.screensDidSleepNotification,object:nil,queue:.main) { [weak self] _ in
      MainActor.assumeIsolated {
        self?.maskSessions()
      }
    })
    workspaceObservers.append(wsCenter.addObserver(forName:NSWorkspace.screensDidWakeNotification,object:nil,queue:.main) { [weak self] _ in
      MainActor.assumeIsolated {
        _ = Task { await self?.store.personalInbox?.desk.refresh() }
      }
    })
    Task { [weak self] in await self?.store.personalInbox?.desk.refresh() }
  }
  private func maskSessions() {
    guard let reader = store.personalInbox else { return }
    reader.desk.privacyMasked = true
    reader.superAgent.navigation.sheet = nil
    reader.superAgent.pendingDispatch = nil
    reader.superAgent.settingsOpen = false
    reader.superAgent.profileOpen = false
    reader.desk.paletteOpen = false
    reader.desk.walSheetOpen = false
    reader.superAgent.addCliOpen = false
    reader.superAgent.toastMessage = nil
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

  private let alertKey = "sessions.recentAlerts"
  private var recentAlerts: [String] { defaults.stringArray(forKey: alertKey) ?? [] }

  private func routeHash(for row: SessionRecord, alert: String) -> String {
    SHA256.hash(data: Data((alert + "\n" + row.owner + "\n" + row.id).utf8))
      .map { String(format: "%02x", $0) }.joined()
  }

  private func current(_ reader: CoreInbox) -> Bool {
    guard !Task.isCancelled, reader === store.personalInbox, !reader.desk.privacyMasked,
          let connection = reader.superAgent.transport.client else { return false }
    return connection.baseURL == reader.api.baseURL && connection.token == reader.api.token
  }

  func startReceipts(deliver: (@MainActor (UNNotificationRequest) async -> Void)? = nil) {
    guard let reader = store.personalInbox else { return }
    reader.startLive(defaults: defaults)
    reader.superAgent.voice.onSessionAlert = { [weak self, weak reader] alert in
      guard let self, let reader, current(reader), !recentAlerts.contains(alert.id) else { return }
      let prefs = DesktopPreferences.shared
      guard prefs.notifications, let rows = try? await reader.api.send(CoreAPI.listSessions()).sessions,
            current(reader), alert.isCurrent(at: Date()), prefs.notifications,
            !recentAlerts.contains(alert.id),
            let chief = rows.first(where: { $0.kind == .superagent }),
            reader.superAgent.navigation.chief?.owner == chief.owner else { return }
      let destination = alert.sessionId ?? chief.id
      guard let row = rows.first(where: { $0.id == destination && $0.owner == chief.owner }),
            !row.muted, row.level != .observe else { return }
      let content = UNMutableNotificationContent()
      content.title = "SupaMec"
      content.body = alert.text ?? sessionText(alert.kind == .waiting ? "session_alert_waiting" : "session_alert_deadline")
      content.threadIdentifier = domain
      content.userInfo = ["workspace": domain, "alert": alert.id, "target": routeHash(for: row, alert: alert.id)]
      if prefs.sound { content.sound = .default }
      let request = UNNotificationRequest(identifier: domain + "." + alert.id, content: content, trigger: nil)
      defaults.set(Array((recentAlerts + [alert.id]).suffix(256)), forKey: alertKey)
      if let deliver { await deliver(request) }
      else {
        do { try await UNUserNotificationCenter.current().add(request) }
        catch { defaults.set(recentAlerts.filter { $0 != alert.id }, forKey: alertKey) }
      }
    }
    reader.superAgent.ensureCoreEventsSubscribed()
  }

  func openAlert(_ info: [AnyHashable: Any]) async -> Bool {
    guard info["workspace"] as? String == domain, let id = info["alert"] as? String,
          recentAlerts.contains(id), let target = info["target"] as? String,
          let reader = store.personalInbox, current(reader) else { return false }
    let navigation = reader.superAgent.navigation
    let selection = navigation.selection
    await navigation.reload(reader.api)
    guard current(reader), !navigation.failed, selection == nil || selection == navigation.selection,
          let row = navigation.rows.first(where: { routeHash(for: $0, alert: id) == target }),
          !row.muted, row.level != .observe else { return false }
    navigation.sheet = nil
    navigation.open(row.id)
    return navigation.current?.id == row.id
  }

  func finish() {
    for observer in privacyObservers { NotificationCenter.default.removeObserver(observer) }
    privacyObservers.removeAll()
    for observer in workspaceObservers { NSWorkspace.shared.notificationCenter.removeObserver(observer) }
    workspaceObservers.removeAll()
    store.personalInbox?.closeSessionWorkspace()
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
    if inbox.identity != "me" { inbox.selectIdentity("me") }
    desk.subView = sub
    inbox.openReminders(ledger: true)
  }

  private func openChief() {
    if inbox.identity != "me" { inbox.selectIdentity("me") }
    inbox.openReminders(ledger: false)
  }

  private func focusSlot(_ index: Int) {
    let rows = superAgent.navigation.railAssistants
    guard rows.indices.contains(index) else { return }
    superAgent.navigation.open(rows[index].id)
  }

  @ViewBuilder var body: some View {
    if !desk.privacyMasked { shortcuts }
  }

  private var shortcuts: some View {
    ZStack {
      Button("") { openDesk(.queue) }.keyboardShortcut("1", modifiers: .command)
      Button("") { openDesk(.canvas) }.keyboardShortcut("2", modifiers: .command)
      Button("") { openChief() }.keyboardShortcut("3", modifiers: .command)
      Button("") { superAgent.navigation.showBrain() }.keyboardShortcut("0", modifiers: .command)
      Button("") { desk.paletteOpen = true }.keyboardShortcut("k", modifiers: .command)
      Button("") { superAgent.dockCollapsed.toggle() }.keyboardShortcut("b", modifiers: [.command, .shift])
      Button("") { superAgent.navigation.showSettings() }.keyboardShortcut(",", modifiers: .command)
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

  @ViewBuilder var body: some View {
    if !desk.privacyMasked { overlays }
  }

  private var overlays: some View {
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
            accountID: reader.superAgent.navigation.chief?.owner,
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
