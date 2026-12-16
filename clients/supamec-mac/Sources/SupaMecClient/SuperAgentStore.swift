import AppKit
import Combine
import Foundation
import SwiftUI

/// Slim coordinator holding navigation/modal UI state and references to the 5 domain stores
/// (plus `DeskStore` on `CoreInbox`), ensuring streaming output in `chief`, `harness`, or `voice`
/// only re-renders the subscribing view without triggering global `SuperAgentStore` re-renders.
@MainActor
public final class SuperAgentStore: ObservableObject {
  public let transport: CoreConnection
  public lazy var onboarding = OnboardingCoordinator(connection: transport)
  public let chief: ChiefSessionStore
  public let harness: HarnessCockpitStore
  public let memory: DualBrainMemoryStore
  public let policy: PolicyAndVaultStore
  public let voice: PresenceAndVoiceStore

  public let rootURL: URL
  public let usesDefaultRoot: Bool
  public let demoMode: Bool

  // MARK: - Navigation & Modal UI State Only
  @Published public var route: SuperRoute = .normal
  @Published public var lastNonMeRoute: SuperRoute = .normal
  @Published public var meSection: SuperMeSection = .clues
  @Published public var selectedPageId: String?
  private let userDefaults: UserDefaults
  @Published public var dockCollapsed: Bool = false {
    didSet { userDefaults.set(dockCollapsed, forKey: "superagent.dockCollapsed") }
  }
  @Published public var settingsOpen: Bool = false
  @Published public var settingsTab: SuperSettingsTab = .general
  @Published public var profileOpen: Bool = false
  @Published public var profileTab: SuperProfileTab = .me
  @Published public var policySimulatorOpen: Bool = false
  @Published public var addCliOpen: Bool = false
  @Published public var pendingDispatch: PendingEpisodeDispatch?
  @Published public var createPageRequested: Bool = false
  @Published public var toastMessage: String?

  private var toastTask: Task<Void, Never>?

  public nonisolated static func isDemoLaunch() -> Bool {
    let args = CommandLine.arguments
    if args.contains("--demo") || args.contains("--demo-assets") { return true }
    let env = ProcessInfo.processInfo.environment
    if env["MEC_DEMO"] == "1" || env["SUPAMEC_DEMO"] == "1" { return true }
    return false
  }

  public nonisolated static func defaultRootURL() -> URL {
    FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent(".mec", isDirectory: true)
  }

  public init(
    rootDirectory: URL? = nil,
    autoProbe: Bool = true,
    vaultStorage: (any SecretVaultStorage)? = nil,
    coreBaseURL: URL? = nil,
    bearerToken: String? = nil,
    urlSessionConfiguration: URLSessionConfiguration = .ephemeral,
    demoMode: Bool = SuperAgentStore.isDemoLaunch(),
    voiceCaptureHook: (any ProcessTapCaptureHook)? = nil,
    micCaptureHook: (any MicCaptureHook)? = nil,
    userDefaults: UserDefaults? = nil
  ) {
    let defaultRoot = Self.defaultRootURL()
    let isDefault = rootDirectory == nil || rootDirectory?.standardizedFileURL == defaultRoot.standardizedFileURL
    self.rootURL = rootDirectory ?? defaultRoot
    self.usesDefaultRoot = isDefault
    self.demoMode = demoMode
    let resolvedDefaults: UserDefaults = {
      if let userDefaults { return userDefaults }
      if isDefault { return .standard }
      let suiteName = "com.supamec.isolated.\(UUID().uuidString)"
      let isolated = UserDefaults(suiteName: suiteName) ?? .standard
      isolated.removePersistentDomain(forName: suiteName)
      return isolated
    }()
    self.userDefaults = resolvedDefaults

    let resolvedVaultStorage: any SecretVaultStorage = {
      if let vaultStorage { return vaultStorage }
      return isDefault ? KeychainVaultStorage() : InMemoryVaultStorage()
    }()

    let transport = CoreConnection(
      coreBaseURL: coreBaseURL,
      bearerToken: bearerToken,
      urlSessionConfiguration: urlSessionConfiguration
    )
    self.transport = transport
    self.chief = ChiefSessionStore(transport: transport)
    self.harness = HarnessCockpitStore(transport: transport, demoMode: demoMode)
    self.memory = DualBrainMemoryStore(transport: transport, demoMode: demoMode)
    self.policy = PolicyAndVaultStore(transport: transport, vaultStorage: resolvedVaultStorage, demoMode: demoMode)
    self.policy.migrateLegacyPlaintextVaultIfNeeded(in: self.rootURL)
    self.voice = PresenceAndVoiceStore(
      transport: transport,
      voiceCaptureHook: voiceCaptureHook,
      micCaptureHook: micCaptureHook,
      userDefaults: resolvedDefaults
    )

    if resolvedDefaults.object(forKey: "superagent.dockCollapsed") != nil {
      self.dockCollapsed = resolvedDefaults.bool(forKey: "superagent.dockCollapsed")
    }

    wireDomainCallbacks()

    if autoProbe {
      Task { @MainActor [weak self] in
        guard let self else { return }
        if self.transport.isCoreAPIConfigured {
          await self.refreshFromCore()
          self.voice.startCoreEvents()
        } else {
          await self.harness.probeLocalCLIs()
        }
      }
    }
  }

  private func wireDomainCallbacks() {
    let toastSink: (String) -> Void = { [weak self] msg in
      self?.showToast(msg)
    }
    let auditSink: (String) -> Void = { [weak self] msg in
      self?.policy.appendAudit(msg)
    }
    transport.onAudit = auditSink
    chief.toastHandler = toastSink
    harness.onAudit = auditSink
    harness.onToast = toastSink
    harness.onProactiveTurnSSE = { [weak self] evName, dataStr in
      self?.chief.handleProactiveTurnSSE(eventName: evName, dataString: dataStr)
    }
    memory.onAudit = auditSink
    memory.onToast = toastSink
    policy.onToast = toastSink
    voice.onAudit = auditSink
    voice.onToast = toastSink
    voice.ownerNameProvider = { [weak self] in
      self?.memory.profile.name ?? "Owner"
    }
    voice.policyScopeKeyProvider = { [weak self] in
      self?.policy.policyDialScopeKey ?? "owner"
    }
    voice.onRefreshPolicyDials = { [weak self] scope in
      await self?.policy.fetchPolicyDials(scopeKey: scope)
    }
    voice.onHarnessSSEEvent = { [weak self] evName, evId, dataStr, runId in
      await self?.harness.handleHarnessSSEEvent(
        eventName: evName,
        eventId: evId,
        dataString: dataStr,
        runId: runId
      )
    }
  }

  public var isCoreAPIConfigured: Bool {
    transport.isCoreAPIConfigured
  }

  public func configureCoreAPI(
    baseURL: URL?,
    bearerToken: String?,
    urlSessionConfiguration: URLSessionConfiguration? = nil
  ) {
    transport.configure(baseURL: baseURL, bearerToken: bearerToken, urlSessionConfiguration: urlSessionConfiguration)
  }

  public func refreshFromCore() async {
    guard transport.isCoreAPIConfigured else { return }
    _ = await policy.refreshCoreStatus()
    await harness.refreshRuntimesFromCore()
    await harness.fetchSpecsFromCore()
    await harness.refreshHarnessState()
    await harness.fetchPendingApprovalsFromCore()
    await harness.refreshRoutinesFromCore()
    await memory.refreshMemoryStatus()
    await memory.fetchMemoryFromCore()
    await memory.fetchProposalsFromCore()
    await memory.fetchPagesFromCore()
    await policy.fetchPacksFromCore()
    await policy.fetchPolicyDials(scopeKey: policy.policyDialScopeKey)
    await policy.fetchMcpServersFromCore()
  }

  public func ensureCoreEventsSubscribed() {
    voice.startCoreEvents()
  }

  public func showToast(_ text: String) {
    toastTask?.cancel()
    toastMessage = text
    toastTask = Task { @MainActor [weak self] in
      try? await Task.sleep(nanoseconds: 2_600_000_000)
      if !Task.isCancelled, self?.toastMessage == text {
        self?.toastMessage = nil
      }
    }
  }

  // MARK: - Navigation & Dispatch Helpers

  public nonisolated static let dragEpisodePrefix = "supamec-episode:"

  public nonisolated static func parseDraggedEpisodeId(_ raw: String) -> String? {
    let prefix = dragEpisodePrefix
    guard raw.hasPrefix(prefix) else { return nil }
    let rest = String(raw.dropFirst(prefix.count)).trimmingCharacters(in: .whitespacesAndNewlines)
    return rest.isEmpty ? nil : rest
  }

  public func requestDispatch(runtimeId: String, episodeId: String) {
    pendingDispatch = PendingEpisodeDispatch(runtimeId: runtimeId, episodeId: episodeId)
  }

  public func toggleMe() {
    if route == .me {
      route = lastNonMeRoute
    } else {
      lastNonMeRoute = route
      route = .me
    }
  }

  public func openMe(section: SuperMeSection? = nil, pageId: String? = nil) {
    if route != .me {
      lastNonMeRoute = route
    }
    if let section { meSection = section }
    if let pageId { selectedPageId = pageId }
    route = .me
  }

  public func exitMe() {
    route = lastNonMeRoute
  }

  public func openRuntime(_ id: String) {
    route = .runtime(id)
    lastNonMeRoute = route
  }

  public func openSession(_ id: String) {
    route = .session(id)
    lastNonMeRoute = route
  }

  public func openSettings(tab: SuperSettingsTab = .general) {
    settingsTab = tab
    settingsOpen = true
  }

  public func openProfile(tab: SuperProfileTab = .me) {
    profileTab = tab
    profileOpen = true
  }

  public func dockEdgeColor() -> Color {
    if !harness.pendingApprovals.isEmpty { return Color(rgb: 0xb45309) }
    if harness.harnessSessions.contains(where: { $0.state == .running }) { return Color(rgb: 0x17634e) }
    return Color.primary.opacity(0.14)
  }

  public func openInSystemTerminal(cwd: String, sshTarget: String? = nil) {
    let expanded = (cwd as NSString).expandingTildeInPath
    if let sshTarget, !sshTarget.isEmpty {
      let cmd = "ssh \(sshTarget) -t 'cd \(expanded) && exec $SHELL'"
      NSPasteboard.general.clearContents()
      NSPasteboard.general.setString(cmd, forType: .string)
      showToast("已复制 SSH 命令到剪贴板")
      return
    }
    let url = URL(fileURLWithPath: expanded, isDirectory: true)
    if let appURL = NSWorkspace.shared.urlForApplication(withBundleIdentifier: "com.apple.Terminal") {
      NSWorkspace.shared.open([url], withApplicationAt: appURL, configuration: NSWorkspace.OpenConfiguration())
    }
  }

  // MARK: - Forwarding for Non-Owned DiffReviewView.swift
  public var sessionDiffs: [String: HarnessDiffResponse] { harness.sessionDiffs }
  public var sessionDiffNotes: [String: [HarnessDiffNote]] { harness.sessionDiffNotes }

  @discardableResult
  public func fetchSessionDiff(sessionId: String, baseRef: String? = nil) async -> HarnessDiffResponse? {
    await harness.fetchSessionDiff(sessionId: sessionId, baseRef: baseRef)
  }

  @discardableResult
  public func addDiffNote(
    sessionId: String,
    filePath: String,
    startLine: Int,
    endLine: Int,
    body: String,
    diffIdentity: String? = nil
  ) async -> HarnessDiffNote? {
    await harness.addDiffNote(
      sessionId: sessionId,
      filePath: filePath,
      startLine: startLine,
      endLine: endLine,
      body: body,
      diffIdentity: diffIdentity
    )
  }

  @discardableResult
  public func sendDiffNotes(sessionId: String, noteIds: [String]? = nil) async -> Bool {
    await harness.sendDiffNotes(sessionId: sessionId, noteIds: noteIds)
  }
}
