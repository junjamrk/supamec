import Foundation
#if os(macOS)
import AppKit
import CoreAudio
import CoreGraphics
import IOKit.ps
#endif

public struct ActiveWorkspaceContext: Equatable, Sendable {
  public let activeRepoPath: String?
  public let gitBranch: String?
  public let sanitizedWindowTitle: String?

  public init(activeRepoPath: String? = nil, gitBranch: String? = nil, sanitizedWindowTitle: String? = nil) {
    self.activeRepoPath = activeRepoPath
    self.gitBranch = gitBranch
    self.sanitizedWindowTitle = sanitizedWindowTitle
  }
}

public struct PresenceSnapshot: Codable, Equatable, Sendable {
  public let idle: Double
  public let frontApp: String
  public let micBusy: Bool
  public let locked: Bool
  public let focus: String
  public let inMeeting: Bool
  public let charging: Bool?
  public let onAcPower: Bool?
  public let batteryPercent: Int?
  public let canNotify: Bool
  public let source: String?
  public let updatedAt: Int64
  public let activeRepoPath: String?
  public let gitBranch: String?
  public let sanitizedWindowTitle: String?

  public init(
    idle: Double,
    frontApp: String,
    micBusy: Bool,
    locked: Bool,
    focus: String,
    inMeeting: Bool,
    charging: Bool? = nil,
    onAcPower: Bool? = nil,
    batteryPercent: Int? = nil,
    canNotify: Bool,
    source: String? = "macos-state-probe",
    updatedAt: Int64,
    activeRepoPath: String? = nil,
    gitBranch: String? = nil,
    sanitizedWindowTitle: String? = nil
  ) {
    self.idle = idle
    self.frontApp = frontApp
    self.micBusy = micBusy
    self.locked = locked
    self.focus = focus
    self.inMeeting = inMeeting
    self.charging = charging
    self.onAcPower = onAcPower
    self.batteryPercent = batteryPercent
    self.canNotify = canNotify
    self.source = source
    self.updatedAt = updatedAt
    self.activeRepoPath = activeRepoPath
    self.gitBranch = gitBranch
    self.sanitizedWindowTitle = sanitizedWindowTitle
  }
}

public enum PresenceWorkflowState: String, Codable, Equatable, Sendable {
  case deepFlow = "DEEP_FLOW"
  case inMeeting = "IN_MEETING"
  case idle = "IDLE"
  case active = "ACTIVE"

  public init?(coreWorkflowState raw: String) {
    switch raw.uppercased() {
    case "DEEP_FLOW": self = .deepFlow
    case "IN_MEETING": self = .inMeeting
    case "IDLE": self = .idle
    case "NORMAL_ACTIVE", "ACTIVE", "STUCK_THRASHING", "CONTEXT_SWITCH_RESUMPTION", "POST_MEETING_ACTION_WINDOW":
      self = .active
    default: return nil
    }
  }
}

public enum PresenceReleaseBoundary: String, Codable, Equatable, Sendable {
  case gitCommit = "git_commit"
  case windowFocus5s = "window_focus_5s"
  case micReleased15s = "mic_released_15s"
}

public struct PresenceEvaluationResult: Equatable, Sendable {
  public let snapshot: PresenceSnapshot
  public let workflowState: PresenceWorkflowState
  public let releaseBoundary: PresenceReleaseBoundary?
  public let shouldReport: Bool
  public let debounced: Bool
  public let heartbeatCoalesced: Bool

  public init(
    snapshot: PresenceSnapshot,
    workflowState: PresenceWorkflowState,
    releaseBoundary: PresenceReleaseBoundary? = nil,
    shouldReport: Bool,
    debounced: Bool = false,
    heartbeatCoalesced: Bool = false
  ) {
    self.snapshot = snapshot
    self.workflowState = workflowState
    self.releaseBoundary = releaseBoundary
    self.shouldReport = shouldReport
    self.debounced = debounced
    self.heartbeatCoalesced = heartbeatCoalesced
  }
}

public struct PresenceCoalescerConfig: Equatable, Sendable {
  public var heartbeatIntervalSeconds: TimeInterval
  public var windowDebounceSeconds: TimeInterval
  public var windowFocusReleaseSeconds: TimeInterval
  public var micReleasedGraceSeconds: TimeInterval
  public var idleThresholdSeconds: TimeInterval
  public var deepFlowCodingThresholdSeconds: TimeInterval

  public init(
    heartbeatIntervalSeconds: TimeInterval = 15.0,
    windowDebounceSeconds: TimeInterval = 4.0,
    windowFocusReleaseSeconds: TimeInterval = 5.0,
    micReleasedGraceSeconds: TimeInterval = 15.0,
    idleThresholdSeconds: TimeInterval = 60.0,
    deepFlowCodingThresholdSeconds: TimeInterval = 720.0
  ) {
    self.heartbeatIntervalSeconds = max(1.0, heartbeatIntervalSeconds)
    self.windowDebounceSeconds = max(0.0, windowDebounceSeconds)
    self.windowFocusReleaseSeconds = max(0.0, windowFocusReleaseSeconds)
    self.micReleasedGraceSeconds = max(0.0, micReleasedGraceSeconds)
    self.idleThresholdSeconds = max(1.0, idleThresholdSeconds)
    self.deepFlowCodingThresholdSeconds = max(1.0, deepFlowCodingThresholdSeconds)
  }
}

public struct PresenceCoalescerState: Equatable, Sendable {
  public var lastReportedSnapshot: PresenceSnapshot?
  public var lastReportDate: Date?
  public var pendingWindowApp: String?
  public var pendingWindowSince: Date?
  public var ideCodingStartedAt: Date?
  public var ideNonCodingGapSince: Date?
  public var wasIDEBeforeSwitch = false
  public var imFocusEnteredAt: Date?
  public var imFocusBoundaryFired = false
  public var wasMicBusy = false
  public var micReleasedAt: Date?
  public var micBoundaryFired = false
  public var lastWorkflowState: PresenceWorkflowState = .active
  public init() {}
}

extension StateProbe {
  public nonisolated static func hasNonWindowMeaningfulChange(
    from prev: PresenceSnapshot,
    to next: PresenceSnapshot,
    idleThreshold: Double = 60.0
  ) -> Bool {
    if prev.micBusy != next.micBusy || prev.locked != next.locked || prev.focus != next.focus { return true }
    if prev.inMeeting != next.inMeeting || prev.charging != next.charging || prev.onAcPower != next.onAcPower { return true }
    if ((prev.batteryPercent ?? 100) < 20) != ((next.batteryPercent ?? 100) < 20) { return true }
    if prev.canNotify != next.canNotify || prev.activeRepoPath != next.activeRepoPath { return true }
    if prev.gitBranch != next.gitBranch || prev.sanitizedWindowTitle != next.sanitizedWindowTitle { return true }
    return (prev.idle < idleThreshold) != (next.idle < idleThreshold)
  }

  public nonisolated static func evaluateInMeeting(
    micBusy: Bool,
    frontApp: String,
    frontBundleId: String? = nil,
    runningApps: [(name: String, bundleId: String?)] = [],
    meetingApps: [String]
  ) -> Bool {
    guard micBusy else { return false }
    if matchesAnyMeetingApp(appName: frontApp, bundleId: frontBundleId, meetingApps: meetingApps) { return true }
    return runningApps.contains { matchesAnyMeetingApp(appName: $0.name, bundleId: $0.bundleId, meetingApps: meetingApps) }
  }

  private nonisolated static func matchesAnyMeetingApp(appName: String, bundleId: String?, meetingApps: [String]) -> Bool {
    let cleanName = appName.trimmingCharacters(in: .whitespacesAndNewlines)
    let cleanBundle = bundleId?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() ?? ""
    if !cleanBundle.isEmpty && knownMeetingBundleIDPrefixes.contains(where: { cleanBundle.hasPrefix($0) }) { return true }
    guard !cleanName.isEmpty else { return false }
    for token in meetingApps {
      let trimmed = token.trimmingCharacters(in: .whitespacesAndNewlines)
      guard !trimmed.isEmpty else { continue }
      if trimmed.caseInsensitiveCompare("Meet") == .orderedSame {
        if cleanName.caseInsensitiveCompare("Meet") == .orderedSame || cleanName.caseInsensitiveCompare("Google Meet") == .orderedSame {
          return true
        }
      } else if cleanName.localizedCaseInsensitiveContains(trimmed) {
        return true
      }
    }
    return false
  }

  public nonisolated static func isWorkspaceAllowlistedApp(_ appName: String, bundleIdentifier: String? = nil) -> Bool {
    let clean = appName.trimmingCharacters(in: .whitespacesAndNewlines)
    let cleanBundle = bundleIdentifier?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    guard !clean.isEmpty || !cleanBundle.isEmpty else { return false }
    if workspaceBlocklistedApps.contains(where: { clean.localizedCaseInsensitiveCompare($0) == .orderedSame }) { return false }
    if !cleanBundle.isEmpty && workspaceAllowlistedBundleIDs.contains(where: { $0.caseInsensitiveCompare(cleanBundle) == .orderedSame }) { return true }
    return workspaceAllowlistedApps.contains { clean.localizedCaseInsensitiveCompare($0) == .orderedSame }
  }

  public nonisolated static func sanitizeWindowTitle(_ raw: String) -> String? {
    var text = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !text.isEmpty else { return nil }
    let patterns = [
      ("https?://\\S+", "[url]"),
      ("[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\\.[A-Za-z]{2,}", "[email]"),
      ("(?i)(bearer\\s+)[A-Za-z0-9._~+/=-]+", "$1[redacted]"),
      ("\\b(?:sk|pk|rk)-[A-Za-z0-9_\\-]{12,}\\b", "[redacted]"),
      ("\\b(?:ghp|gho|ghu|ghs|ghr|xoxb|xoxp|glpat)_[A-Za-z0-9_\\-]{12,}\\b", "[redacted]"),
      ("\\bAKIA[0-9A-Z]{12,}\\b", "[redacted]"),
      ("\\beyJ[A-Za-z0-9_\\-]{10,}\\.[A-Za-z0-9_\\-]{10,}\\.[A-Za-z0-9_\\-]{10,}\\b", "[redacted]"),
      ("(?i)(token|secret|password|passwd|api_?key|cookie)\\s*[=:]\\s*[^\\s,;]+", "$1=[redacted]"),
    ]
    for (pattern, replacement) in patterns {
      if let regex = try? NSRegularExpression(pattern: pattern) {
        text = regex.stringByReplacingMatches(in: text, range: NSRange(text.startIndex..., in: text), withTemplate: replacement)
      }
    }
    text = text.trimmingCharacters(in: .whitespacesAndNewlines)
    return text.isEmpty ? nil : String(text.prefix(120))
  }

  public nonisolated static func defaultWorkspaceContext(forFrontApp appName: String) -> ActiveWorkspaceContext? {
    guard isWorkspaceAllowlistedApp(appName) else { return nil }
    let rawTitle = activeWindowTitle(forAppNamed: appName)
    let sanitized = rawTitle.flatMap { sanitizeWindowTitle($0) }
    let repoPath = resolveRepoPath(fromWindowTitle: rawTitle)
    let branch = repoPath.flatMap { resolveGitBranch(atRepoPath: $0) }
    if sanitized == nil && repoPath == nil && branch == nil { return nil }
    return ActiveWorkspaceContext(activeRepoPath: repoPath, gitBranch: branch, sanitizedWindowTitle: sanitized)
  }

  public nonisolated static func activeWindowTitle(forAppNamed appName: String) -> String? {
    #if os(macOS)
    guard !isHeadlessEnvironment(),
          let pid = NSWorkspace.shared.frontmostApplication?.processIdentifier,
          let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] else {
      return nil
    }
    for win in list {
      guard let ownerPID = win[kCGWindowOwnerPID as String] as? pid_t,
            ownerPID == pid,
            ((win[kCGWindowLayer as String] as? Int) ?? 0) == 0,
            let title = win[kCGWindowName as String] as? String,
            !title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
        continue
      }
      return title
    }
    #endif
    return nil
  }

  public nonisolated static func resolveRepoPath(fromWindowTitle title: String?) -> String? {
    guard let title else { return nil }
    let fm = FileManager.default
    let home = fm.homeDirectoryForCurrentUser.path
    for part in title.components(separatedBy: CharacterSet(charactersIn: "—|•")).map({ $0.trimmingCharacters(in: .whitespacesAndNewlines) }) {
      let expanded = (part as NSString).expandingTildeInPath
      var isDir: ObjCBool = false
      if expanded.hasPrefix("/"), fm.fileExists(atPath: expanded, isDirectory: &isDir), isDir.boolValue {
        return gitTopLevel(at: expanded) ?? expanded
      }
      for base in ["\(home)/Documents", "\(home)/Projects", "\(home)/Code", "\(home)/workspace", home] where !part.isEmpty && !part.contains("/") {
        let candidate = "\(base)/\(part)"
        if fm.fileExists(atPath: candidate, isDirectory: &isDir), isDir.boolValue, let top = gitTopLevel(at: candidate) {
          return top
        }
      }
    }
    return nil
  }

  public nonisolated static func gitTopLevel(at directory: String) -> String? {
    let fm = FileManager.default
    var current = URL(fileURLWithPath: directory).resolvingSymlinksInPath().standardizedFileURL
    var isDir: ObjCBool = false
    guard fm.fileExists(atPath: current.path, isDirectory: &isDir) else { return nil }
    if !isDir.boolValue { current.deleteLastPathComponent() }
    while true {
      if fm.fileExists(atPath: current.appendingPathComponent(".git").path) { return current.path }
      let parent = current.deletingLastPathComponent()
      if parent.path == current.path { return nil }
      current = parent
    }
  }

  public nonisolated static func resolveGitBranch(atRepoPath repoPath: String) -> String? {
    guard let gitDir = WorkspaceGitBranchWatcher.resolveGitDir(repoPath: repoPath) else { return nil }
    let headPath = (gitDir as NSString).appendingPathComponent("HEAD")
    guard let raw = try? String(contentsOfFile: headPath, encoding: .utf8) else { return nil }
    let line = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    if line.hasPrefix("ref: refs/heads/") {
      let branch = String(line.dropFirst("ref: refs/heads/".count))
      return branch.isEmpty ? nil : branch
    }
    if line.hasPrefix("ref: refs/") {
      let branch = String(line.dropFirst("ref: refs/".count))
      return branch.isEmpty ? nil : branch
    }
    return nil
  }

  internal static func queryIdleSeconds() -> Double {
    #if os(macOS)
    guard !isHeadlessEnvironment() else { return 0 }
    let types: [CGEventType] = [.mouseMoved, .leftMouseDown, .rightMouseDown, .otherMouseDown, .keyDown, .flagsChanged, .scrollWheel]
    let minIdle = types.map { CGEventSource.secondsSinceLastEventType(.combinedSessionState, eventType: $0) }.filter { $0.isFinite && $0 >= 0 }.min() ?? 0
    return minIdle < 1e9 ? minIdle : 0
    #else
    return 0
    #endif
  }

  internal static func readFocusFile() -> String {
    (try? String(contentsOf: FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent(".mec/state/focus"), encoding: .utf8))?
      .trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
  }

  public static func queryPowerState() -> (charging: Bool?, onAcPower: Bool?) {
    let details = queryPowerDetails()
    return (details.charging, details.onAcPower)
  }

  public static func queryPowerDetails() -> (charging: Bool?, onAcPower: Bool?, batteryPercent: Int?) {
    #if os(macOS)
    guard !isHeadlessEnvironment(), let snapshot = IOPSCopyPowerSourcesInfo()?.takeRetainedValue() else { return (nil, nil, nil) }
    let onAc = (IOPSGetProvidingPowerSourceType(snapshot)?.takeRetainedValue() as String?).map { $0 == kIOPMACPowerKey }
    var isCharging: Bool? = nil
    var batteryPct: Int? = nil
    for source in (IOPSCopyPowerSourcesList(snapshot)?.takeRetainedValue() as? [CFTypeRef]) ?? [] {
      guard let desc = IOPSGetPowerSourceDescription(snapshot, source)?.takeUnretainedValue() as? [String: Any] else { continue }
      if let flag = desc[kIOPSIsChargingKey] as? Bool {
        isCharging = (isCharging ?? false) || flag
      } else if let st = desc[kIOPSPowerSourceStateKey] as? String {
        isCharging = (st == kIOPSACPowerValue) ? (isCharging ?? true) : (isCharging ?? false)
      }
      if batteryPct == nil, let cur = desc[kIOPSCurrentCapacityKey] as? Int, let maxC = desc[kIOPSMaxCapacityKey] as? Int, maxC > 0 {
        batteryPct = max(0, min(100, Int((Double(cur) / Double(maxC) * 100.0).rounded())))
      }
    }
    return (isCharging ?? onAc, onAc, batteryPct)
    #else
    return (nil, nil, nil)
    #endif
  }

  internal static func isAnyInputDeviceRunning() -> Bool {
    #if os(macOS)
    guard !isHeadlessEnvironment() else { return false }
    var addr = AudioObjectPropertyAddress(mSelector: kAudioHardwarePropertyDevices, mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
    var size: UInt32 = 0
    guard AudioObjectGetPropertyDataSize(AudioObjectID(kAudioObjectSystemObject), &addr, 0, nil, &size) == noErr, size > 0 else { return false }
    var devices = [AudioDeviceID](repeating: 0, count: Int(size) / MemoryLayout<AudioDeviceID>.size)
    guard !devices.isEmpty, AudioObjectGetPropertyData(AudioObjectID(kAudioObjectSystemObject), &addr, 0, nil, &size, &devices) == noErr else { return false }
    for id in devices where hasInputStreams(deviceID: id) {
      var runAddr = AudioObjectPropertyAddress(mSelector: kAudioDevicePropertyDeviceIsRunningSomewhere, mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
      var running: UInt32 = 0
      var sz = UInt32(MemoryLayout<UInt32>.size)
      if AudioObjectGetPropertyData(id, &runAddr, 0, nil, &sz, &running) == noErr && running != 0 { return true }
    }
    #endif
    return false
  }

  #if os(macOS)
  private static func hasInputStreams(deviceID: AudioDeviceID) -> Bool {
    var addr = AudioObjectPropertyAddress(mSelector: kAudioDevicePropertyStreams, mScope: kAudioObjectPropertyScopeInput, mElement: kAudioObjectPropertyElementMain)
    var size: UInt32 = 0
    return AudioObjectGetPropertyDataSize(deviceID, &addr, 0, nil, &size) == noErr && size > 0
  }
  #endif
}
