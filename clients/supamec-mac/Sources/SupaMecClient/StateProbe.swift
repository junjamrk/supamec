import Foundation
#if os(macOS)
import AppKit
import SupaMecAPI
#endif

/// macOS OS Presence edge sensor (`NSWorkspace`, CoreGraphics HID idle, screen lock,
/// CoreAudio mic-in-use, Focus file, 15s heartbeat coalescing, and <4s debounce)
/// reporting snapshots to Core `POST /api/presence`.
@MainActor
public final class StateProbe {
  public nonisolated static let didCollectSnapshotNotification = Notification.Name("supamec.stateProbe.didCollectSnapshot")
  public nonisolated static let didDetectReleaseBoundaryNotification = Notification.Name("supamec.stateProbe.didDetectReleaseBoundary")

  public nonisolated static let workspaceAllowlistedApps = [
    "Cursor", "Visual Studio Code", "Code", "Xcode", "Terminal", "iTerm2", "Ghostty", "Warp", "Antigravity", "Zed",
  ]
  public nonisolated static let ideExtraApps = [
    "VS Code", "Windsurf", "iTerm", "IntelliJ IDEA", "GoLand", "WebStorm", "PyCharm", "Neovim", "nvim", "Vim", "Alacritty", "Kitty", "WezTerm",
  ]
  public nonisolated static let imAndSupaMecApps = [
    "SupaMec", "Lark", "Feishu", "飞书", "Slack", "WeChat", "微信", "Messages", "Discord", "Telegram", "Mail",
  ]
  public nonisolated static let workspaceAllowlistedBundleIDs: Set<String> = [
    "com.todesktop.230313mzl4w4u92", "com.microsoft.VSCode", "com.microsoft.VSCodeInsiders", "com.apple.dt.Xcode",
    "com.apple.Terminal", "com.googlecode.iterm2", "com.mitchellh.ghostty", "dev.warp.Warp-Stable", "dev.zed.Zed", "com.exafunction.windsurf",
  ]
  public nonisolated static let workspaceBlocklistedApps = [
    "Safari", "Google Chrome", "Chrome", "Firefox", "Arc", "Brave", "Microsoft Edge", "1Password", "Bitwarden",
    "Keychain Access", "LastPass", "Dashlane", "Messages", "Slack", "Lark", "Feishu", "WeChat", "Discord", "Telegram",
  ]
  public nonisolated static let knownMeetingBundleIDPrefixes = [
    "com.electron.lark", "com.larksuite.", "us.zoom.xos", "com.tencent.meeting", "com.microsoft.teams", "com.tinyspeck.slackmacgap",
  ]
  public nonisolated static let defaultMeetingApps = [
    "Lark", "Feishu", "zoom.us", "Zoom", "Meet", "Microsoft Teams", "TencentMeeting", "腾讯会议", "Slack",
  ]

  public var meetingApps: [String]
  public var macIdleThresholdS: Double {
    didSet { coalescerConfig.idleThresholdSeconds = max(1.0, macIdleThresholdS) }
  }
  public var coalescerConfig: PresenceCoalescerConfig
  public private(set) var coalescerState = PresenceCoalescerState()
  public private(set) var latestWorkflowState: PresenceWorkflowState = .active
  public private(set) var lastReleaseBoundary: PresenceReleaseBoundary?
  public let branchWatcher = WorkspaceGitBranchWatcher()

  private let canNotifyProvider: @MainActor () -> Bool
  private var reporter: @Sendable (PresenceSnapshot) async throws -> Void
  private let customWorkspaceResolver: (@MainActor (String) -> ActiveWorkspaceContext?)?
  private let clock: @Sendable () -> Date
  private let workspaceProbeCache = WorkspaceContextProbeCache(ttlSeconds: 10.0)
  private var isLocked = false
  private var lastSnapshot: PresenceSnapshot?
  private var lastReportDate: Date = .distantPast
  private var loopTask: Task<Void, Never>?
  private var observers: [NSObjectProtocol] = []
  private var distObservers: [NSObjectProtocol] = []

  public var latestSnapshot: PresenceSnapshot { lastSnapshot ?? collectSnapshot() }

  public convenience init(
    client: CoreClient,
    meetingApps: [String] = StateProbe.defaultMeetingApps,
    canNotifyProvider: @escaping @MainActor () -> Bool = { false }
  ) {
    self.init(meetingApps: meetingApps, canNotifyProvider: canNotifyProvider) { _ in }
    self.reporter = { [weak self] snapshot in
      let data = try JSONEncoder().encode(snapshot)
      let resp = try await client.requestData(["api", "presence"], method: "POST", body: data)
      if let json = try? JSONSerialization.jsonObject(with: resp.0) as? [String: Any] {
        let wf = json["workflowState"] as? String
        let rb = json["releaseBoundary"] as? String
        await self?.applyAuthoritativeCoreFeedback(workflowStateRaw: wf, releaseBoundaryRaw: rb)
      }
    }
  }

  public init(
    meetingApps: [String] = StateProbe.defaultMeetingApps,
    canNotifyProvider: @escaping @MainActor () -> Bool = { false },
    workspaceResolver: (@MainActor (String) -> ActiveWorkspaceContext?)? = nil,
    clock: @escaping @Sendable () -> Date = { Date() },
    coalescerConfig: PresenceCoalescerConfig = .init(),
    reporter: @escaping @Sendable (PresenceSnapshot) async throws -> Void
  ) {
    self.meetingApps = meetingApps
    self.canNotifyProvider = canNotifyProvider
    self.customWorkspaceResolver = workspaceResolver
    self.clock = clock
    self.coalescerConfig = coalescerConfig
    self.macIdleThresholdS = coalescerConfig.idleThresholdSeconds
    self.reporter = reporter
    registerLockObservers()
  }

  public func applyAuthoritativeCoreFeedback(workflowStateRaw: String?, releaseBoundaryRaw: String?) {
    if let rawWf = workflowStateRaw, let mapped = PresenceWorkflowState(coreWorkflowState: rawWf) {
      latestWorkflowState = mapped
      coalescerState.lastWorkflowState = mapped
    }
    if let rawRb = releaseBoundaryRaw, let mapped = PresenceReleaseBoundary(rawValue: rawRb) {
      lastReleaseBoundary = mapped
    }
  }

  public nonisolated static func isHeadlessEnvironment(
    environment: [String: String]? = nil
  ) -> Bool {
    #if !os(macOS)
    return true
    #else
    if let environment { return DesktopMigration.launchEnvironment(in: environment).headless }
    return DesktopMigration.currentLaunchEnvironment.headless
    #endif
  }

  public func start() {
    stop()
    loopTask = Task { [weak self] in
      while !Task.isCancelled {
        guard let self else { break }
        await self.prewarmWorkspaceContextIfNeeded()
        let snap = self.collectSnapshot()
        let now = self.clock()
        let gitChanged = self.branchWatcher.checkDidChange(forRepoPath: snap.activeRepoPath)
        let eval = self.evaluateSample(snap, at: now, gitChanged: gitChanged)
        if let boundary = eval.releaseBoundary {
          NotificationCenter.default.post(
            name: Self.didDetectReleaseBoundaryNotification,
            object: eval.snapshot,
            userInfo: ["releaseBoundary": boundary.rawValue, "workflowState": eval.workflowState.rawValue]
          )
        }
        if eval.shouldReport { self.sendSnapshot(eval.snapshot, at: now) }
        try? await Task.sleep(nanoseconds: 1_000_000_000)
      }
    }
  }

  public func stop() {
    loopTask?.cancel()
    loopTask = nil
    branchWatcher.stopWatching()
  }

  public func reportNow() async {
    await prewarmWorkspaceContextIfNeeded()
    let snap = collectSnapshot()
    let now = clock()
    _ = evaluateSample(snap, at: now, gitChanged: branchWatcher.checkDidChange(forRepoPath: snap.activeRepoPath))
    lastSnapshot = snap
    lastReportDate = now
    coalescerState.lastReportedSnapshot = snap
    coalescerState.lastReportDate = now
    try? await reporter(snap)
  }

  @discardableResult
  public func evaluateSample(_ snapshot: PresenceSnapshot, at now: Date? = nil, gitChanged: Bool = false) -> PresenceEvaluationResult {
    var state = coalescerState
    let result = Self.evaluateSample(snapshot, state: &state, at: now ?? clock(), gitChanged: gitChanged, config: coalescerConfig)
    coalescerState = state
    latestWorkflowState = result.workflowState
    if let boundary = result.releaseBoundary { lastReleaseBoundary = boundary }
    return result
  }

  public nonisolated static func evaluateSample(
    _ snapshot: PresenceSnapshot,
    state: inout PresenceCoalescerState,
    at now: Date,
    gitChanged: Bool = false,
    config: PresenceCoalescerConfig = .init()
  ) -> PresenceEvaluationResult {
    var boundary: PresenceReleaseBoundary? = gitChanged ? .gitCommit : nil
    if snapshot.micBusy {
      state.wasMicBusy = true
      state.micReleasedAt = nil
      state.micBoundaryFired = false
    } else if state.wasMicBusy && !state.micBoundaryFired {
      let releasedAt = state.micReleasedAt ?? now
      state.micReleasedAt = releasedAt
      if now.timeIntervalSince(releasedAt) >= config.micReleasedGraceSeconds {
        state.wasMicBusy = false
        state.micBoundaryFired = true
        boundary = boundary ?? .micReleased15s
      }
    }

    let frontIsIDE = isIDEApp(snapshot.frontApp)
    let frontIsIM = isIMOrSupaMecApp(snapshot.frontApp)
    if frontIsIDE {
      state.wasIDEBeforeSwitch = true
      state.imFocusEnteredAt = nil
      state.imFocusBoundaryFired = false
    } else if state.wasIDEBeforeSwitch && frontIsIM && !snapshot.micBusy {
      let enteredAt = state.imFocusEnteredAt ?? now
      state.imFocusEnteredAt = enteredAt
      if !state.imFocusBoundaryFired && now.timeIntervalSince(enteredAt) >= config.windowFocusReleaseSeconds {
        state.wasIDEBeforeSwitch = false
        state.imFocusBoundaryFired = true
        boundary = boundary ?? .windowFocus5s
      }
    } else if !frontIsIM {
      let sustainedNonIM = state.pendingWindowSince.map { now.timeIntervalSince($0) >= config.windowDebounceSeconds } ?? false
      if sustainedNonIM || state.lastReportedSnapshot?.frontApp == snapshot.frontApp {
        state.wasIDEBeforeSwitch = false
        state.imFocusEnteredAt = nil
        state.imFocusBoundaryFired = false
      }
    }

    guard let prev = state.lastReportedSnapshot, let lastDate = state.lastReportDate else {
      updateDeepFlowTracking(snapshot: snapshot, state: &state, at: now, config: config)
      let wf = synthesizeWorkflowState(snapshot: snapshot, state: state, at: now, config: config)
      state.lastReportedSnapshot = snapshot
      state.lastReportDate = now
      state.lastWorkflowState = wf
      return PresenceEvaluationResult(snapshot: snapshot, workflowState: wf, releaseBoundary: boundary, shouldReport: true)
    }

    let nonWindowChanged = hasNonWindowMeaningfulChange(from: prev, to: snapshot, idleThreshold: config.idleThresholdSeconds)
    let windowChanged = prev.frontApp != snapshot.frontApp
    let heartbeatDue = now.timeIntervalSince(lastDate) >= config.heartbeatIntervalSeconds
    var shouldReport = false
    var debounced = false
    var heartbeatCoalesced = false
    var effectiveSnapshot = snapshot

    if nonWindowChanged || boundary != nil {
      if !windowChanged || (!nonWindowChanged && !snapshot.micBusy && !snapshot.locked) {
        state.pendingWindowApp = nil
        state.pendingWindowSince = nil
      }
      shouldReport = true
    } else if windowChanged && !snapshot.micBusy && !snapshot.locked {
      if state.pendingWindowApp == snapshot.frontApp,
         let since = state.pendingWindowSince,
         now.timeIntervalSince(since) >= config.windowDebounceSeconds {
        state.pendingWindowApp = nil
        state.pendingWindowSince = nil
        shouldReport = true
      } else {
        if state.pendingWindowApp != snapshot.frontApp {
          state.pendingWindowApp = snapshot.frontApp
          state.pendingWindowSince = now
        }
        debounced = true
        effectiveSnapshot = carryFrontApp(from: prev, onto: snapshot)
      }
    } else {
      if state.pendingWindowApp != nil {
        state.pendingWindowApp = nil
        state.pendingWindowSince = nil
        debounced = true
      }
      if heartbeatDue {
        shouldReport = true
      } else {
        heartbeatCoalesced = true
      }
    }

    updateDeepFlowTracking(snapshot: effectiveSnapshot, state: &state, at: now, config: config)
    let wf = synthesizeWorkflowState(snapshot: effectiveSnapshot, state: state, at: now, config: config)
    state.lastWorkflowState = wf
    if shouldReport {
      state.lastReportedSnapshot = effectiveSnapshot
      state.lastReportDate = now
    }
    return PresenceEvaluationResult(
      snapshot: effectiveSnapshot,
      workflowState: wf,
      releaseBoundary: boundary,
      shouldReport: shouldReport,
      debounced: debounced,
      heartbeatCoalesced: heartbeatCoalesced
    )
  }

  public nonisolated static func coalesceWindow(
    _ samples: [(snapshot: PresenceSnapshot, at: Date, gitChanged: Bool)],
    config: PresenceCoalescerConfig = .init()
  ) -> [PresenceEvaluationResult] {
    var state = PresenceCoalescerState()
    return samples.map { evaluateSample($0.snapshot, state: &state, at: $0.at, gitChanged: $0.gitChanged, config: config) }
  }

  public nonisolated static func coalesceWindow(
    _ snapshots: [PresenceSnapshot],
    config: PresenceCoalescerConfig = .init()
  ) -> [PresenceEvaluationResult] {
    coalesceWindow(snapshots.map { ($0, Date(timeIntervalSince1970: Double($0.updatedAt) / 1000.0), false) }, config: config)
  }

  private nonisolated static func carryFrontApp(from prev: PresenceSnapshot, onto cur: PresenceSnapshot) -> PresenceSnapshot {
    PresenceSnapshot(
      idle: cur.idle,
      frontApp: prev.frontApp,
      micBusy: cur.micBusy,
      locked: cur.locked,
      focus: cur.focus,
      inMeeting: cur.inMeeting,
      charging: cur.charging,
      onAcPower: cur.onAcPower,
      batteryPercent: cur.batteryPercent,
      canNotify: cur.canNotify,
      source: cur.source,
      updatedAt: cur.updatedAt,
      activeRepoPath: prev.activeRepoPath,
      gitBranch: prev.gitBranch,
      sanitizedWindowTitle: prev.sanitizedWindowTitle
    )
  }

  private nonisolated static func updateDeepFlowTracking(
    snapshot: PresenceSnapshot,
    state: inout PresenceCoalescerState,
    at now: Date,
    config: PresenceCoalescerConfig
  ) {
    if snapshot.locked || snapshot.inMeeting || snapshot.micBusy || snapshot.idle >= config.idleThresholdSeconds {
      state.ideCodingStartedAt = nil
      state.ideNonCodingGapSince = nil
      return
    }
    if isIDEApp(snapshot.frontApp) {
      if state.ideCodingStartedAt == nil { state.ideCodingStartedAt = now }
      state.ideNonCodingGapSince = nil
    } else {
      let gapStart = state.ideNonCodingGapSince ?? now
      state.ideNonCodingGapSince = gapStart
      let gap = now.timeIntervalSince(gapStart)
      if (isIMOrSupaMecApp(snapshot.frontApp) && gap >= config.windowDebounceSeconds) || gap >= 15.0 {
        state.ideCodingStartedAt = nil
      }
    }
  }

  public nonisolated static func synthesizeWorkflowState(
    snapshot: PresenceSnapshot,
    state: PresenceCoalescerState,
    at now: Date,
    config: PresenceCoalescerConfig = .init()
  ) -> PresenceWorkflowState {
    if snapshot.locked || (snapshot.idle >= config.idleThresholdSeconds && !snapshot.micBusy) { return .idle }
    if snapshot.inMeeting || snapshot.micBusy { return .inMeeting }
    let codingDur = state.ideCodingStartedAt.map { now.timeIntervalSince($0) } ?? 0
    if snapshot.focus.caseInsensitiveCompare("deep_work") == .orderedSame
      || (isIDEApp(snapshot.frontApp) && codingDur >= config.deepFlowCodingThresholdSeconds) {
      return .deepFlow
    }
    return .active
  }

  public nonisolated static func isIDEApp(_ appName: String, bundleIdentifier: String? = nil) -> Bool {
    if isWorkspaceAllowlistedApp(appName, bundleIdentifier: bundleIdentifier) { return true }
    let clean = appName.trimmingCharacters(in: .whitespacesAndNewlines)
    return !clean.isEmpty && ideExtraApps.contains { clean.localizedCaseInsensitiveCompare($0) == .orderedSame }
  }

  public nonisolated static func isIMOrSupaMecApp(_ appName: String) -> Bool {
    let clean = appName.trimmingCharacters(in: .whitespacesAndNewlines)
    return !clean.isEmpty && imAndSupaMecApps.contains { clean.localizedCaseInsensitiveCompare($0) == .orderedSame }
  }

  private func prewarmWorkspaceContextIfNeeded() async {
    guard customWorkspaceResolver == nil, !Self.isHeadlessEnvironment() else { return }
    #if os(macOS)
    let frontAppRef = NSWorkspace.shared.frontmostApplication
    let frontApp = frontAppRef?.localizedName ?? ""
    guard Self.isWorkspaceAllowlistedApp(frontApp, bundleIdentifier: frontAppRef?.bundleIdentifier) else { return }
    let pid = frontAppRef?.processIdentifier
    let cache = workspaceProbeCache
    _ = await Task.detached(priority: .utility) { await cache.refreshNow(appName: frontApp, pid: pid) }.value
    #endif
  }

  private func sendSnapshot(_ snap: PresenceSnapshot, at date: Date) {
    lastSnapshot = snap
    lastReportDate = date
    NotificationCenter.default.post(name: Self.didCollectSnapshotNotification, object: snap)
    let reporter = self.reporter
    Task.detached { try? await reporter(snap) }
  }

  public func collectSnapshot() -> PresenceSnapshot {
    let nowMs = Int64(clock().timeIntervalSince1970 * 1000)
    let focus = Self.readFocusFile()
    let canNotify = canNotifyProvider()
    #if os(macOS)
    if !Self.isHeadlessEnvironment() {
      let idle = Self.queryIdleSeconds()
      let frontAppRef = NSWorkspace.shared.frontmostApplication
      let frontApp = frontAppRef?.localizedName ?? ""
      let frontBundleId = frontAppRef?.bundleIdentifier
      let micBusy = Self.isAnyInputDeviceRunning()
      let runningApps: [(name: String, bundleId: String?)] = micBusy
        ? NSWorkspace.shared.runningApplications.filter { !$0.isTerminated && $0.activationPolicy != .prohibited }
            .map { ($0.localizedName ?? "", $0.bundleIdentifier) }
        : []
      let inMeeting = Self.evaluateInMeeting(
        micBusy: micBusy,
        frontApp: frontApp,
        frontBundleId: frontBundleId,
        runningApps: runningApps,
        meetingApps: meetingApps
      )
      let power = Self.queryPowerDetails()
      let isAllowed = Self.isWorkspaceAllowlistedApp(frontApp, bundleIdentifier: frontBundleId)
      let ws: ActiveWorkspaceContext? = isAllowed
        ? (customWorkspaceResolver?(frontApp) ?? workspaceProbeCache.cachedOrScheduleRefresh(appName: frontApp, pid: frontAppRef?.processIdentifier))
        : nil
      let sanitizedTitle = ws?.sanitizedWindowTitle.flatMap { Self.sanitizeWindowTitle($0) }
      return PresenceSnapshot(
        idle: (idle * 10).rounded() / 10,
        frontApp: frontApp,
        micBusy: micBusy,
        locked: isLocked,
        focus: focus,
        inMeeting: inMeeting,
        charging: power.charging,
        onAcPower: power.onAcPower,
        batteryPercent: power.batteryPercent,
        canNotify: canNotify,
        source: "macos-state-probe",
        updatedAt: nowMs,
        activeRepoPath: isAllowed ? ws?.activeRepoPath : nil,
        gitBranch: isAllowed ? ws?.gitBranch : nil,
        sanitizedWindowTitle: isAllowed ? sanitizedTitle : nil
      )
    }
    #endif
    return PresenceSnapshot(
      idle: 0,
      frontApp: "",
      micBusy: false,
      locked: isLocked,
      focus: focus,
      inMeeting: false,
      canNotify: canNotify,
      source: "headless-state-probe",
      updatedAt: nowMs
    )
  }

  public func hasMeaningfulChange(from prev: PresenceSnapshot?, to next: PresenceSnapshot) -> Bool {
    guard let prev else { return true }
    return prev.frontApp != next.frontApp || Self.hasNonWindowMeaningfulChange(from: prev, to: next, idleThreshold: macIdleThresholdS)
  }

  private func registerLockObservers() {
    #if os(macOS)
    guard !Self.isHeadlessEnvironment() else { return }
    let ws = NSWorkspace.shared.notificationCenter
    observers.append(ws.addObserver(forName: NSWorkspace.screensDidSleepNotification, object: nil, queue: .main) { [weak self] _ in
      Task { @MainActor in self?.isLocked = true }
    })
    observers.append(ws.addObserver(forName: NSWorkspace.screensDidWakeNotification, object: nil, queue: .main) { [weak self] _ in
      Task { @MainActor in self?.isLocked = false }
    })
    let dc = DistributedNotificationCenter.default()
    distObservers.append(dc.addObserver(forName: Notification.Name("com.apple.screenIsLocked"), object: nil, queue: .main) { [weak self] _ in
      Task { @MainActor in self?.isLocked = true }
    })
    distObservers.append(dc.addObserver(forName: Notification.Name("com.apple.screenIsUnlocked"), object: nil, queue: .main) { [weak self] _ in
      Task { @MainActor in self?.isLocked = false }
    })
    #endif
  }
}
