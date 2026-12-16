import AppKit
import CoreAudio
import CoreGraphics
import Foundation
import IOKit.ps
import UserNotifications

public struct PresenceSnapshot: Codable, Equatable, Sendable {
  public let idle: Double
  public let frontApp: String
  public let micBusy: Bool
  public let locked: Bool
  public let focus: String
  public let inMeeting: Bool
  public let charging: Bool?
  public let onAcPower: Bool?
  public let canNotify: Bool
  public let source: String?
  public let updatedAt: Int64

  public init(
    idle: Double,
    frontApp: String,
    micBusy: Bool,
    locked: Bool,
    focus: String,
    inMeeting: Bool,
    charging: Bool? = nil,
    onAcPower: Bool? = nil,
    canNotify: Bool,
    source: String? = "macos-state-probe",
    updatedAt: Int64
  ) {
    self.idle = idle
    self.frontApp = frontApp
    self.micBusy = micBusy
    self.locked = locked
    self.focus = focus
    self.inMeeting = inMeeting
    self.charging = charging
    self.onAcPower = onAcPower
    self.canNotify = canNotify
    self.source = source
    self.updatedAt = updatedAt
  }
}

/// Ported macOS OS Presence probe (`NSWorkspace` active app, CoreGraphics HID idle,
/// screen lock/sleep notifications, CoreAudio mic-in-use meeting detection, Focus mode file)
/// reporting snapshots to Core `POST /api/presence`.
@MainActor
public final class StateProbe {
  public var meetingApps: [String]
  public var macIdleThresholdS: Double = 60.0

  private let canNotifyProvider: @MainActor () -> Bool
  private let reporter: @Sendable (PresenceSnapshot) async throws -> Void
  private var isLocked: Bool = false
  private var lastSnapshot: PresenceSnapshot?
  private var lastReportDate: Date = .distantPast
  private var loopTask: Task<Void, Never>?
  private var observers: [NSObjectProtocol] = []
  private var distObservers: [NSObjectProtocol] = []

  public var latestSnapshot: PresenceSnapshot {
    lastSnapshot ?? collectSnapshot()
  }

  public convenience init(
    client: CoreReadClient,
    meetingApps: [String] = ["Lark", "Feishu", "zoom.us", "Zoom", "Meet", "Slack"],
    canNotifyProvider: @escaping @MainActor () -> Bool = { false }
  ) {
    self.init(
      meetingApps: meetingApps,
      canNotifyProvider: canNotifyProvider,
      reporter: { snapshot in
        let data = try JSONEncoder().encode(snapshot)
        _ = try await client.requestData(["api", "presence"], method: "POST", body: data)
      }
    )
  }

  public init(
    meetingApps: [String] = ["Lark", "Feishu", "zoom.us", "Zoom", "Meet", "Slack"],
    canNotifyProvider: @escaping @MainActor () -> Bool = { false },
    reporter: @escaping @Sendable (PresenceSnapshot) async throws -> Void
  ) {
    self.meetingApps = meetingApps
    self.canNotifyProvider = canNotifyProvider
    self.reporter = reporter
    registerLockObservers()
  }

  public func start() {
    stop()
    loopTask = Task { [weak self] in
      while !Task.isCancelled {
        guard let self else { break }
        let snap = self.collectSnapshot()
        let now = Date()
        let changed = self.hasMeaningfulChange(from: self.lastSnapshot, to: snap)
        let heartbeatDue = now.timeIntervalSince(self.lastReportDate) >= 5.0
        if changed || heartbeatDue {
          self.sendSnapshot(snap, at: now)
        }
        try? await Task.sleep(nanoseconds: 1_000_000_000)
      }
    }
  }

  public func stop() {
    loopTask?.cancel()
    loopTask = nil
  }

  public func reportNow() async {
    let snap = collectSnapshot()
    lastSnapshot = snap
    lastReportDate = Date()
    try? await reporter(snap)
  }

  private func sendSnapshot(_ snap: PresenceSnapshot, at date: Date) {
    lastSnapshot = snap
    lastReportDate = date
    let reporter = self.reporter
    Task.detached {
      try? await reporter(snap)
    }
  }

  public func collectSnapshot() -> PresenceSnapshot {
    let idle = Self.queryIdleSeconds()
    let frontApp = NSWorkspace.shared.frontmostApplication?.localizedName ?? ""
    let micBusy = Self.isAnyInputDeviceRunning()
    let focus = Self.readFocusFile()
    let inMeeting = micBusy && meetingApps.contains { app in
      frontApp.localizedCaseInsensitiveContains(app)
    }
    let powerState = Self.queryPowerState()
    let canNotify = canNotifyProvider()
    let nowMs = Int64(Date().timeIntervalSince1970 * 1000)
    return PresenceSnapshot(
      idle: (idle * 10).rounded() / 10,
      frontApp: frontApp,
      micBusy: micBusy,
      locked: isLocked,
      focus: focus,
      inMeeting: inMeeting,
      charging: powerState.charging,
      onAcPower: powerState.onAcPower,
      canNotify: canNotify,
      source: "macos-state-probe",
      updatedAt: nowMs
    )
  }

  public func hasMeaningfulChange(from prev: PresenceSnapshot?, to next: PresenceSnapshot) -> Bool {
    guard let prev else { return true }
    if prev.frontApp != next.frontApp { return true }
    if prev.micBusy != next.micBusy { return true }
    if prev.locked != next.locked { return true }
    if prev.focus != next.focus { return true }
    if prev.inMeeting != next.inMeeting { return true }
    if prev.charging != next.charging { return true }
    if prev.onAcPower != next.onAcPower { return true }
    if prev.canNotify != next.canNotify { return true }
    if (prev.idle < macIdleThresholdS) != (next.idle < macIdleThresholdS) { return true }
    return false
  }

  private func registerLockObservers() {
    let wsCenter = NSWorkspace.shared.notificationCenter
    observers.append(
      wsCenter.addObserver(
        forName: NSWorkspace.screensDidSleepNotification,
        object: nil,
        queue: .main
      ) { [weak self] _ in
        Task { @MainActor in self?.isLocked = true }
      }
    )
    observers.append(
      wsCenter.addObserver(
        forName: NSWorkspace.screensDidWakeNotification,
        object: nil,
        queue: .main
      ) { [weak self] _ in
        Task { @MainActor in self?.isLocked = false }
      }
    )

    let distCenter = DistributedNotificationCenter.default()
    distObservers.append(
      distCenter.addObserver(
        forName: Notification.Name("com.apple.screenIsLocked"),
        object: nil,
        queue: .main
      ) { [weak self] _ in
        Task { @MainActor in self?.isLocked = true }
      }
    )
    distObservers.append(
      distCenter.addObserver(
        forName: Notification.Name("com.apple.screenIsUnlocked"),
        object: nil,
        queue: .main
      ) { [weak self] _ in
        Task { @MainActor in self?.isLocked = false }
      }
    )
  }

  private static func queryIdleSeconds() -> Double {
    let eventTypes: [CGEventType] = [
      .mouseMoved,
      .leftMouseDown,
      .rightMouseDown,
      .otherMouseDown,
      .keyDown,
      .flagsChanged,
      .scrollWheel,
    ]
    var minIdle = Double.greatestFiniteMagnitude
    for type in eventTypes {
      let secs = CGEventSource.secondsSinceLastEventType(.combinedSessionState, eventType: type)
      if secs.isFinite && secs >= 0 && secs < minIdle {
        minIdle = secs
      }
    }
    return minIdle.isFinite && minIdle < 1e9 ? minIdle : 0
  }

  private static func readFocusFile() -> String {
    let url = FileManager.default.homeDirectoryForCurrentUser
      .appendingPathComponent(".supamec/state/focus")
    guard let raw = try? String(contentsOf: url, encoding: .utf8) else {
      return ""
    }
    return raw.trimmingCharacters(in: .whitespacesAndNewlines)
  }

  public static func queryPowerState() -> (charging: Bool?, onAcPower: Bool?) {
    guard let snapshot = IOPSCopyPowerSourcesInfo()?.takeRetainedValue() else {
      return (nil, nil)
    }
    let providingType = IOPSGetProvidingPowerSourceType(snapshot)?.takeRetainedValue() as String?
    let onAc: Bool? = providingType.map { $0 == kIOPMACPowerKey }

    var isCharging: Bool? = nil
    if let sources = IOPSCopyPowerSourcesList(snapshot)?.takeRetainedValue() as? [CFTypeRef] {
      for source in sources {
        guard let desc = IOPSGetPowerSourceDescription(snapshot, source)?.takeUnretainedValue() as? [String: Any] else {
          continue
        }
        if let chargingFlag = desc[kIOPSIsChargingKey] as? Bool {
          isCharging = (isCharging ?? false) || chargingFlag
        } else if let currentState = desc[kIOPSPowerSourceStateKey] as? String {
          if currentState == kIOPSACPowerValue {
            isCharging = isCharging ?? true
          } else if isCharging == nil {
            isCharging = false
          }
        }
      }
    }
    if isCharging == nil, let onAc {
      isCharging = onAc
    }
    return (isCharging, onAc)
  }

  private static func isAnyInputDeviceRunning() -> Bool {
    var propAddress = AudioObjectPropertyAddress(
      mSelector: kAudioHardwarePropertyDevices,
      mScope: kAudioObjectPropertyScopeGlobal,
      mElement: kAudioObjectPropertyElementMain
    )
    var dataSize: UInt32 = 0
    guard AudioObjectGetPropertyDataSize(
      AudioObjectID(kAudioObjectSystemObject),
      &propAddress,
      0,
      nil,
      &dataSize
    ) == noErr, dataSize > 0 else {
      return false
    }

    let deviceCount = Int(dataSize) / MemoryLayout<AudioDeviceID>.size
    guard deviceCount > 0 else { return false }
    var devices = [AudioDeviceID](repeating: 0, count: deviceCount)
    guard AudioObjectGetPropertyData(
      AudioObjectID(kAudioObjectSystemObject),
      &propAddress,
      0,
      nil,
      &dataSize,
      &devices
    ) == noErr else {
      return false
    }

    for deviceID in devices {
      guard hasInputStreams(deviceID: deviceID) else { continue }
      var runningAddress = AudioObjectPropertyAddress(
        mSelector: kAudioDevicePropertyDeviceIsRunningSomewhere,
        mScope: kAudioObjectPropertyScopeGlobal,
        mElement: kAudioObjectPropertyElementMain
      )
      var isRunning: UInt32 = 0
      var size = UInt32(MemoryLayout<UInt32>.size)
      let status = AudioObjectGetPropertyData(
        deviceID,
        &runningAddress,
        0,
        nil,
        &size,
        &isRunning
      )
      if status == noErr && isRunning != 0 {
        return true
      }
    }
    return false
  }

  private static func hasInputStreams(deviceID: AudioDeviceID) -> Bool {
    var streamAddress = AudioObjectPropertyAddress(
      mSelector: kAudioDevicePropertyStreams,
      mScope: kAudioDevicePropertyScopeInput,
      mElement: kAudioObjectPropertyElementMain
    )
    var streamSize: UInt32 = 0
    let status = AudioObjectGetPropertyDataSize(deviceID, &streamAddress, 0, nil, &streamSize)
    return status == noErr && streamSize > 0
  }
}

@MainActor
public final class NotificationAuthorizationTracker {
  public private(set) var systemAuthorized: Bool = false
  private let isBundled: () -> Bool
  private let fetchStatus: @Sendable () async -> UNAuthorizationStatus
  private let preferencesEnabled: @MainActor () -> Bool
  private var observer: NSObjectProtocol?

  public var canNotify: Bool {
    systemAuthorized && preferencesEnabled()
  }

  public init(
    isBundled: @escaping () -> Bool = {
      Bundle.main.bundleURL.pathExtension == "app" || Bundle.main.bundleIdentifier != nil
    },
    fetchStatus: (@Sendable () async -> UNAuthorizationStatus)? = nil,
    preferencesEnabled: @escaping @MainActor () -> Bool = { true }
  ) {
    self.isBundled = isBundled
    self.preferencesEnabled = preferencesEnabled
    self.fetchStatus = fetchStatus ?? {
      await UNUserNotificationCenter.current().notificationSettings().authorizationStatus
    }
    observer = NotificationCenter.default.addObserver(
      forName: NSApplication.didBecomeActiveNotification,
      object: nil,
      queue: .main
    ) { [weak self] _ in
      Task { @MainActor in
        await self?.refresh()
      }
    }
    Task { @MainActor [weak self] in
      await self?.refresh()
    }
  }

  deinit {
    if let observer {
      NotificationCenter.default.removeObserver(observer)
    }
  }

  @discardableResult
  public func refresh() async -> Bool {
    guard isBundled() else {
      systemAuthorized = false
      return false
    }
    let status = await fetchStatus()
    let allowed: Bool
    switch status {
    case .authorized, .provisional:
      allowed = true
    default:
      allowed = false
    }
    systemAuthorized = allowed
    return allowed
  }
}
