import AppKit
import CoreAudio
import CoreGraphics
import Foundation

@MainActor
final class StateProbe {
    private let client: EngineClient
    private let meetingApps: [String]
    private let canNotifyProvider: @MainActor () -> Bool
    var macIdleThresholdS: Double = 60.0
    private var isLocked: Bool = false
    private var lastSnapshot: UserStateSnapshot?
    private var lastReportDate: Date = .distantPast
    private var loopTask: Task<Void, Never>?
    private var observers: [NSObjectProtocol] = []
    private var distObservers: [NSObjectProtocol] = []

    var latestSnapshot: UserStateSnapshot {
        lastSnapshot ?? collectSnapshot()
    }

    init(
        client: EngineClient,
        meetingApps: [String] = ["Lark", "Feishu", "zoom.us", "Zoom"],
        canNotifyProvider: @escaping @MainActor () -> Bool = { false }
    ) {
        self.client = client
        self.meetingApps = meetingApps
        self.canNotifyProvider = canNotifyProvider
        registerLockObservers()
    }

    func start() {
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

    func stop() {
        loopTask?.cancel()
        loopTask = nil
    }

    /// Immediately pushes current state (e.g. once notification authorization updates).
    func reportNow() {
        let snap = collectSnapshot()
        sendSnapshot(snap, at: Date())
    }

    private func sendSnapshot(_ snap: UserStateSnapshot, at date: Date) {
        lastSnapshot = snap
        lastReportDate = date
        let client = self.client
        Task.detached {
            try? await client.reportState(snap)
        }
    }

    func collectSnapshot() -> UserStateSnapshot {
        let idle = Self.queryIdleSeconds()
        let frontApp = NSWorkspace.shared.frontmostApplication?.localizedName ?? ""
        let micBusy = Self.isAnyInputDeviceRunning()
        let focus = Self.readFocusFile()
        let inMeeting = micBusy && meetingApps.contains { app in
            frontApp.localizedCaseInsensitiveContains(app)
        }
        let canNotify = canNotifyProvider()
        let nowMs = Int64(Date().timeIntervalSince1970 * 1000)
        return UserStateSnapshot(
            idle: (idle * 10).rounded() / 10,
            frontApp: frontApp,
            micBusy: micBusy,
            locked: isLocked,
            focus: focus,
            inMeeting: inMeeting,
            canNotify: canNotify,
            updatedAt: nowMs
        )
    }

    private func hasMeaningfulChange(from prev: UserStateSnapshot?, to next: UserStateSnapshot) -> Bool {
        guard let prev else { return true }
        if prev.frontApp != next.frontApp { return true }
        if prev.micBusy != next.micBusy { return true }
        if prev.locked != next.locked { return true }
        if prev.focus != next.focus { return true }
        if prev.inMeeting != next.inMeeting { return true }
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

    /// Computes idle seconds across all standard HID input event types using CoreGraphics.
    private static func queryIdleSeconds() -> Double {
        let eventTypes: [CGEventType] = [
            .mouseMoved,
            .leftMouseDown,
            .rightMouseDown,
            .otherMouseDown,
            .keyDown,
            .flagsChanged,
            .scrollWheel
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

    /// Reads `~/.aiu-spy/state/focus` (trimmed, defaults to empty string).
    private static func readFocusFile() -> String {
        let url = FileManager.default.homeDirectoryForCurrentUser
            .appendingPathComponent(".aiu-spy/state/focus")
        guard let raw = try? String(contentsOf: url, encoding: .utf8) else {
            return ""
        }
        return raw.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    /// Checks CoreAudio `kAudioDevicePropertyDeviceIsRunningSomewhere` across all input devices safely.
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
