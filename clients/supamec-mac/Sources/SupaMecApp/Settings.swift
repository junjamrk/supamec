import AppKit
import ServiceManagement
import SupaMecClient
import SwiftUI
import UserNotifications

@MainActor
final class DesktopPreferences: ObservableObject {
  static let shared = DesktopPreferences()
  private let defaults: UserDefaults

  @Published var showInMenuBar: Bool {
    didSet { defaults.set(showInMenuBar, forKey: "desktop.menuBar") }
  }
  @Published var sound: Bool { didSet { defaults.set(sound, forKey: "desktop.sound") } }
  @Published private(set) var notifications: Bool {
    didSet { defaults.set(notifications, forKey: "desktop.notifications") }
  }
  @Published var language: String { didSet { defaults.set(language, forKey: "desktop.language") } }
  @Published var messageFontSize: Double {
    didSet { defaults.set(messageFontSize, forKey: "desktop.fontSize") }
  }
  @Published var reduceMotion: Bool {
    didSet { defaults.set(reduceMotion, forKey: "desktop.reduceMotion") }
  }
  @Published var expandLongMessages: Bool {
    didSet { defaults.set(expandLongMessages, forKey: "desktop.expandLongMessages") }
  }
  @Published private(set) var downloadDirectory: URL {
    didSet { defaults.set(downloadDirectory.path, forKey: "desktop.downloadDirectory") }
  }
  @Published private(set) var loginItem: SMAppService.Status = .notRegistered
  @Published private(set) var permission: UNAuthorizationStatus = .notDetermined
  @Published private(set) var requesting = false
  @Published var error: String?
  @Published var feedURL: String {
    didSet {
      guard feedURL != oldValue else { return }
      defaults.set(feedURL, forKey: "desktop.updateSource")
      releaseCheck?.cancel()
      releaseState = .idle
    }
  }
  enum ReleaseState {
    case idle, checking, current
    case available(DesktopRelease)
    case failed(DesktopRelease.Issue)
  }
  @Published private(set) var releaseState: ReleaseState = .idle
  private var releaseCheck: Task<Void, Never>?
  private var languageObserver: NSObjectProtocol?
  let installedVersion =
    Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "—"
  let buildNumber = Bundle.main.object(forInfoDictionaryKey: "CFBundleVersion") as? String ?? "—"

  init(defaults: UserDefaults = .standard) {
    self.defaults = defaults
    showInMenuBar = defaults.object(forKey: "desktop.menuBar") as? Bool ?? true
    sound = defaults.object(forKey: "desktop.sound") as? Bool ?? true
    notifications = defaults.bool(forKey: "desktop.notifications")
    language = defaults.string(forKey: "desktop.language") ?? "system"
    let size = defaults.object(forKey: "desktop.fontSize") as? Double ?? 15.5
    messageFontSize = min(22, max(12, size))
    reduceMotion = defaults.bool(forKey: "desktop.reduceMotion")
    expandLongMessages = defaults.bool(forKey: "desktop.expandLongMessages")
    feedURL = defaults.string(forKey: "desktop.updateSource") ?? ""
    let standard =
      FileManager.default.urls(for: .downloadsDirectory, in: .userDomainMask).first
      ?? FileManager.default.homeDirectoryForCurrentUser
    downloadDirectory =
      defaults.string(forKey: "desktop.downloadDirectory")
      .map { URL(fileURLWithPath: $0, isDirectory: true) } ?? standard
    // The desk language button writes the same key via @AppStorage; follow it.
    languageObserver = NotificationCenter.default.addObserver(
      forName: UserDefaults.didChangeNotification, object: defaults, queue: .main
    ) { [weak self] _ in
      Task { @MainActor in
        guard let self else { return }
        let stored = self.defaults.string(forKey: "desktop.language") ?? "system"
        if stored != self.language { self.language = stored }
      }
    }
  }
  func text(_ zh: String, _ en: String) -> String {
    L10n.isEnglish(language: language) ? en : zh
  }
  func checkRelease() {
    releaseCheck?.cancel()
    let input = feedURL.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !input.isEmpty else {
      releaseState = .idle
      return
    }
    guard let source = DesktopRelease.secureURL(input) else {
      releaseState = .failed(.source)
      return
    }
    releaseState = .checking
    releaseCheck = Task { [weak self] in
      guard let self else { return }
      do {
        let release = try await DesktopRelease.check(
          source: source, installed: self.installedVersion)
        if !Task.isCancelled { self.releaseState = release.map(ReleaseState.available) ?? .current }
      } catch {
        if !Task.isCancelled {
          self.releaseState = .failed(error as? DesktopRelease.Issue ?? .transport)
        }
      }
    }
  }
  var allowed: Bool { permission == .authorized || permission == .provisional }
  var notificationsBlocked: Bool { permission == .denied }
  var openAtLogin: Bool { loginItem == .enabled || loginItem == .requiresApproval }
  var loginItemNeedsApproval: Bool { loginItem == .requiresApproval }
  func approveLoginItem() { SMAppService.openSystemSettingsLoginItems() }
  func openNotificationSettings() {
    if let url = URL(string: "x-apple.systempreferences:com.apple.Notifications-Settings.extension") {
      NSWorkspace.shared.open(url)
    }
  }
  private var isAppBundle: Bool { Bundle.main.bundleURL.pathExtension == "app" }
  func refreshSystemState() async {
    guard isAppBundle else { return }
    loginItem = SMAppService.mainApp.status
    permission = await UNUserNotificationCenter.current().notificationSettings().authorizationStatus
  }
  func setNotifications(_ on: Bool) async {
    guard !requesting else { return }
    if !on {
      notifications = false
      return
    }
    guard isAppBundle else {
      error = text("请在 SupaMec.app 中开启通知。", "Open SupaMec.app to enable notifications.")
      return
    }
    requesting = true
    defer { requesting = false }
    do {
      _ = try await UNUserNotificationCenter.current().requestAuthorization(options: [
        .alert, .sound, .badge,
      ])
      await refreshSystemState()
      notifications = allowed
    } catch { self.error = error.localizedDescription }
  }
  func setLoginItem(_ on: Bool) {
    do {
      if on { try SMAppService.mainApp.register() } else { try SMAppService.mainApp.unregister() }
    } catch { self.error = error.localizedDescription }
    loginItem = SMAppService.mainApp.status
  }
  func chooseDirectory(in window: NSWindow?) {
    guard let window else { return }
    let panel = NSOpenPanel()
    panel.canChooseDirectories = true
    panel.canChooseFiles = false
    panel.allowsMultipleSelection = false
    panel.canCreateDirectories = true
    panel.directoryURL = downloadDirectory
    panel.prompt = text("选择文件夹", "Choose Folder")
    panel.beginSheetModal(for: window) { [weak self] result in
      if result == .OK, let url = panel.url { self?.downloadDirectory = url }
    }
  }
}

@MainActor
struct DesktopAboutView: View {
  @ObservedObject var preferences: DesktopPreferences
  @State private var checkingLocal = false
  @State private var serviceReady: Bool?
  @State private var folderWritable = false
  @State private var showManifest = false
  @State private var copied = false
  private func t(_ zh: String, _ en: String) -> String { preferences.text(zh, en) }
  private var os: String { ProcessInfo.processInfo.operatingSystemVersionString }
  private var architecture: String {
    #if arch(arm64)
      return "arm64"
    #elseif arch(x86_64)
      return "x86_64"
    #else
      return t("未知架构", "Unknown architecture")
    #endif
  }
  private var appID: String { Bundle.main.bundleIdentifier ?? "—" }

  var body: some View {
    VStack(alignment: .leading, spacing: 17) {
      HStack(spacing: 12) {
        Image(nsImage: NSApp.applicationIconImage).resizable().frame(width: 46, height: 46)
        VStack(alignment: .leading, spacing: 4) {
          Text("SupaMec").font(Theme.font(17, .semibold))
          Text("\(preferences.installedVersion) · Build \(preferences.buildNumber)").font(.callout)
            .foregroundStyle(Theme.muted)
        }
      }
      section(t("版本更新", "Software updates")) {
        TextField(t("HTTPS 更新源地址", "HTTPS manifest URL"), text: $preferences.feedURL)
          .textFieldStyle(.roundedBorder).onSubmit { preferences.checkRelease() }
        if preferences.feedURL.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
          Text(t("未设置更新源", "No update feed configured")).font(.callout).foregroundStyle(Theme.muted)
        }
        HStack {
          Button(t("检查更新", "Check for updates")) { preferences.checkRelease() }
            .disabled(
              preferences.feedURL.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                || checkingRelease)
          if checkingRelease { ProgressView().controlSize(.small) }
          Spacer()
          Button(t("清单格式", "Manifest format")) { showManifest.toggle() }.buttonStyle(.link)
        }
        if showManifest {
          Text(
            """
            {"product":"com.supamec.mac",
             "version":"1.2.3","releaseNotes":"…",
             "downloadURL":"https://example.com/app.zip"}
            """
          ).font(.system(size: 10, design: .monospaced)).textSelection(.enabled)
          Text(
            t(
              "下载 URL 与清单需采用同一 HTTPS 来源。",
              "Use the same HTTPS origin for the manifest and download.")
          )
          .font(.caption).foregroundStyle(Theme.muted)
        }
        releaseResult
      }
      section(t("本机诊断", "Local diagnostics")) {
        Text("\(appID)\nmacOS · \(os) · \(architecture)").font(.system(size: 11)).foregroundStyle(
          Theme.muted
        )
        .textSelection(.enabled)
        if let serviceReady {
          Text(diagnosticStatus(serviceReady)).font(.callout).textSelection(.enabled)
        }
        HStack {
          Button(t("检查本机状态", "Check local status")) {
            checkingLocal = true
            copied = false
            Task {
              let reader = (NSApp.delegate as? DesktopDelegate)?.inbox?.personalInbox
              if let client = reader?.api {
                serviceReady = (try? await client.requestData(["api", "health"])) != nil
              } else {
                serviceReady = false
              }
              folderWritable = FileManager.default.isWritableFile(
                atPath: preferences.downloadDirectory.path)
              checkingLocal = false
            }
          }.disabled(checkingLocal)
          if checkingLocal { ProgressView().controlSize(.small) }
          if let serviceReady {
            Button(copied ? t("已复制", "Copied") : t("复制结果", "Copy results")) {
              let text =
                "SupaMec \(preferences.installedVersion) (\(preferences.buildNumber))\n\(appID)\nmacOS \(os) · \(architecture)\n"
                + diagnosticStatus(serviceReady)
              NSPasteboard.general.clearContents()
              copied = NSPasteboard.general.setString(text, forType: .string)
            }.buttonStyle(.link)
          }
        }
      }
    }
  }
  private var checkingRelease: Bool {
    if case .checking = preferences.releaseState { return true }
    return false
  }
  private func diagnosticStatus(_ ready: Bool) -> String {
    let service =
      ready
      ? t("本机 Core 可达", "Local Core reachable")
      : t("本机 Core 未响应", "Local Core unavailable")
    let folder =
      folderWritable
      ? t("保存文件夹可写", "Save folder writable") : t("保存文件夹不可写", "Save folder unavailable for writing")
    return service + "\n" + folder
  }
  @ViewBuilder private var releaseResult: some View {
    switch preferences.releaseState {
    case .idle, .checking: EmptyView()
    case .current:
      Label(t("已是当前版本", "You’re up to date"), systemImage: "checkmark.circle").font(.callout)
    case .failed(let issue): Text(issue.message(t)).font(.callout).foregroundStyle(.red)
    case .available(let release):
      Text(t("可用版本 ", "New version ") + release.version).font(Theme.font(14, .semibold))
      if !release.notes.isEmpty {
        Text(verbatim: release.notes).font(.callout).textSelection(.enabled)
      }
      Button(t("打开下载页", "Open download page") + " · " + (release.download.host ?? "")) {
        if !NSWorkspace.shared.open(release.download) {
          preferences.error = t("无法打开浏览器。", "The browser could not be opened.")
        }
      }.buttonStyle(.link)
    }
  }
  private func section<Content: View>(_ title: String, @ViewBuilder content: () -> Content)
    -> some View
  {
    VStack(alignment: .leading, spacing: 9) {
      Text(title).font(Theme.font(14, .semibold))
      content()
    }.padding(13).frame(maxWidth: .infinity, alignment: .leading)
      .background(Color(rgb: 0xf8f7f9), in: RoundedRectangle(cornerRadius: 12))
  }
}
