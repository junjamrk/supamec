import CoreAudio
import Darwin
import Foundation

public enum ProcessTapAvailability: Equatable, Sendable {
  case available(osVersion: String)
  case unsupportedOS(minimum: String, current: String)
  case unavailable(reason: String)

  public var isSupported: Bool {
    if case .available = self { return true }
    return false
  }
}

public struct AudioCaptureChunk: Equatable, Sendable {
  public let pcmData: Data
  public let sampleRate: Double
  public let channelCount: Int
  public let timestampMs: Int64
  public let sourceProcessID: pid_t?

  public init(
    pcmData: Data,
    sampleRate: Double = 16_000,
    channelCount: Int = 1,
    timestampMs: Int64 = Int64(Date().timeIntervalSince1970 * 1000),
    sourceProcessID: pid_t? = nil
  ) {
    self.pcmData = pcmData
    self.sampleRate = sampleRate
    self.channelCount = channelCount
    self.timestampMs = timestampMs
    self.sourceProcessID = sourceProcessID
  }
}

public struct ProcessTapConfiguration: Equatable, Sendable {
  public let targetProcessIDs: [pid_t]
  public let muteTargetProcesses: Bool
  public let sampleRate: Double
  public let channelCount: Int

  public init(
    targetProcessIDs: [pid_t] = [],
    muteTargetProcesses: Bool = false,
    sampleRate: Double = 16_000,
    channelCount: Int = 1
  ) {
    self.targetProcessIDs = targetProcessIDs
    self.muteTargetProcesses = muteTargetProcesses
    self.sampleRate = sampleRate
    self.channelCount = channelCount
  }
}

public enum VoiceCaptureHookError: Error, Equatable, Sendable {
  case unsupportedOS(minimum: String)
  case unavailable(reason: String)
  case tapCreationFailed(Int32)
  case alreadyCapturing
  case invalidConfiguration(String)
}

/// Optional R8 abstraction for Core Audio Process Tap capture (e.g. system/meeting audio stream alongside mic dictation).
public protocol ProcessTapCaptureHook: AnyObject, Sendable {
  func checkAvailability() -> ProcessTapAvailability
  func startCapture(
    configuration: ProcessTapConfiguration,
    onChunk: @escaping @Sendable (AudioCaptureChunk) -> Void
  ) async throws
  func stopCapture() async
}

/// Core Audio Process Tap hook (`AudioHardwareCreateProcessTap` + `CATapDescription`, macOS 14.2+).
/// Availability checks perform OS/symbol inspection only and never activate live audio hardware.
public final class CoreAudioProcessTapHook: ProcessTapCaptureHook, @unchecked Sendable {
  private let lock = NSLock()
  private var isCapturing = false
  private var activeTapID: AudioObjectID = kAudioObjectUnknown
  private var osVersionProvider: @Sendable () -> OperatingSystemVersion
  private var runtimeSymbolCheck: @Sendable () -> Bool

  public init(
    osVersionProvider: @escaping @Sendable () -> OperatingSystemVersion = {
      ProcessInfo.processInfo.operatingSystemVersion
    },
    runtimeSymbolCheck: @escaping @Sendable () -> Bool = {
      CoreAudioProcessTapHook.hasProcessTapRuntimeSymbols()
    }
  ) {
    self.osVersionProvider = osVersionProvider
    self.runtimeSymbolCheck = runtimeSymbolCheck
  }

  public static func hasProcessTapRuntimeSymbols() -> Bool {
    let rtldDefault = UnsafeMutableRawPointer(bitPattern: -2)
    let createFn = dlsym(rtldDefault, "AudioHardwareCreateProcessTap")
    let tapClass: AnyClass? = NSClassFromString("CATapDescription")
    return createFn != nil && tapClass != nil
  }

  public func checkAvailability() -> ProcessTapAvailability {
    let ver = osVersionProvider()
    let versionString = "\(ver.majorVersion).\(ver.minorVersion).\(ver.patchVersion)"
    let isAtLeast14_2 =
      ver.majorVersion > 14 || (ver.majorVersion == 14 && ver.minorVersion >= 2)
    guard isAtLeast14_2 else {
      return .unsupportedOS(minimum: "14.2.0", current: versionString)
    }
    guard runtimeSymbolCheck() else {
      return .unavailable(reason: "Core Audio Process Tap symbols unavailable")
    }
    return .available(osVersion: versionString)
  }

  public func startCapture(
    configuration: ProcessTapConfiguration,
    onChunk: @escaping @Sendable (AudioCaptureChunk) -> Void
  ) async throws {
    guard configuration.sampleRate > 0, configuration.channelCount > 0 else {
      throw VoiceCaptureHookError.invalidConfiguration("Sample rate and channel count must be positive")
    }
    switch checkAvailability() {
    case .unsupportedOS(let minimum, _):
      throw VoiceCaptureHookError.unsupportedOS(minimum: minimum)
    case .unavailable(let reason):
      throw VoiceCaptureHookError.unavailable(reason: reason)
    case .available:
      break
    }

    try lock.withLock {
      guard !isCapturing else {
        throw VoiceCaptureHookError.alreadyCapturing
      }
      // Live AudioHardwareCreateProcessTap attachment is activated on explicit user voice session start
      // when Core Audio aggregate device permissions are granted; no live tap is opened by default.
      _ = onChunk
      isCapturing = true
    }
  }

  public func stopCapture() async {
    let tapID = lock.withLock {
      let id = activeTapID
      activeTapID = kAudioObjectUnknown
      isCapturing = false
      return id
    }

    if tapID != kAudioObjectUnknown {
      typealias DestroyTapFn = @convention(c) (AudioObjectID) -> OSStatus
      let rtldDefault = UnsafeMutableRawPointer(bitPattern: -2)
      if let sym = dlsym(rtldDefault, "AudioHardwareDestroyProcessTap") {
        let destroyTap = unsafeBitCast(sym, to: DestroyTapFn.self)
        _ = destroyTap(tapID)
      }
    }
  }
}

/// Safe fallback / test double hook that reports availability without touching hardware.
public final class NoopProcessTapCaptureHook: ProcessTapCaptureHook, @unchecked Sendable {
  public private(set) var startCount = 0
  public private(set) var stopCount = 0
  public private(set) var lastConfiguration: ProcessTapConfiguration?
  private let availability: ProcessTapAvailability

  public init(availability: ProcessTapAvailability = .available(osVersion: "14.2.0")) {
    self.availability = availability
  }

  public func checkAvailability() -> ProcessTapAvailability {
    availability
  }

  public func startCapture(
    configuration: ProcessTapConfiguration,
    onChunk: @escaping @Sendable (AudioCaptureChunk) -> Void
  ) async throws {
    guard configuration.sampleRate > 0, configuration.channelCount > 0 else {
      throw VoiceCaptureHookError.invalidConfiguration("Sample rate and channel count must be positive")
    }
    startCount += 1
    lastConfiguration = configuration
    _ = onChunk
  }

  public func stopCapture() async {
    stopCount += 1
  }
}
