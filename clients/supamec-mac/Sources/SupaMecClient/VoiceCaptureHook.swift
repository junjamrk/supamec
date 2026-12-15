import AVFoundation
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

public enum VoiceCaptureHookError: Error, LocalizedError, Equatable, Sendable {
  case unsupportedOS(minimum: String)
  case unavailable(reason: String)
  case tapCreationFailed(Int32)
  case alreadyCapturing
  case invalidConfiguration(String)

  public var errorDescription: String? {
    switch self {
    case .unsupportedOS(let minimum):
      return "Core Audio Process Tap requires macOS \(minimum) or later."
    case .unavailable(let reason):
      return "Core Audio Process Tap unavailable: \(reason)"
    case .tapCreationFailed(let status):
      return "AudioHardwareCreateProcessTap failed with OSStatus \(status)."
    case .alreadyCapturing:
      return "Core Audio Process Tap is already capturing."
    case .invalidConfiguration(let detail):
      return "Invalid Core Audio Process Tap configuration: \(detail)"
    }
  }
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

public enum VoiceAudioTrack: String, Codable, Equatable, Sendable {
  case mic = "self"
  case systemAudio = "remote"
}

public enum VoiceSpeakerRole: String, Codable, Equatable, Sendable {
  case selfRole = "self"
  case remote
}

public struct VoiceStreamSegment: Codable, Equatable, Sendable {
  public let meetingId: String
  public let track: VoiceAudioTrack
  public let speakerRole: VoiceSpeakerRole
  public let speaker: String
  public let text: String
  public let isFinal: Bool
  public let timestampMs: Int64

  public init(
    meetingId: String,
    track: VoiceAudioTrack,
    speakerRole: VoiceSpeakerRole,
    speaker: String,
    text: String,
    isFinal: Bool = false,
    timestampMs: Int64 = Int64(Date().timeIntervalSince1970 * 1000)
  ) {
    self.meetingId = meetingId
    self.track = track
    self.speakerRole = speakerRole
    self.speaker = speaker
    self.text = text
    self.isFinal = isFinal
    self.timestampMs = timestampMs
  }
}

public protocol MicCaptureHook: AnyObject, Sendable {
  func checkAvailability() -> ProcessTapAvailability
  func startCapture(onChunk: @escaping @Sendable (AudioCaptureChunk) -> Void) async throws
  func stopCapture() async
}

/// Core Audio Process Tap hook (`AudioHardwareCreateProcessTap` + `CATapDescription`, macOS 14.2+).
/// Availability checks perform OS/symbol inspection only and never activate live audio hardware.
public final class CoreAudioProcessTapHook: ProcessTapCaptureHook, @unchecked Sendable {
  private let lock = NSLock()
  private var isCapturing = false
  private var isStarting = false
  private var activeTapID: AudioObjectID = AudioObjectID(kAudioObjectUnknown)
  private var activeAggregateDeviceID: AudioObjectID = AudioObjectID(kAudioObjectUnknown)
  private var activeIOProcID: AudioDeviceIOProcID?
  private let callbackQueue = DispatchQueue(label: "com.supamec.coreaudio.processtap", qos: .userInitiated)
  private var osVersionProvider: @Sendable () -> OperatingSystemVersion
  private var runtimeSymbolCheck: @Sendable () -> Bool
  private var consentPolicyProvider: (@Sendable () -> VoiceCaptureConsentPolicy)?

  public init(
    osVersionProvider: @escaping @Sendable () -> OperatingSystemVersion = {
      ProcessInfo.processInfo.operatingSystemVersion
    },
    runtimeSymbolCheck: @escaping @Sendable () -> Bool = {
      CoreAudioProcessTapHook.hasProcessTapRuntimeSymbols()
    },
    consentPolicyProvider: (@Sendable () -> VoiceCaptureConsentPolicy)? = nil
  ) {
    self.osVersionProvider = osVersionProvider
    self.runtimeSymbolCheck = runtimeSymbolCheck
    self.consentPolicyProvider = consentPolicyProvider
  }

  public static func hasProcessTapRuntimeSymbols() -> Bool {
    let rtldDefault = UnsafeMutableRawPointer(bitPattern: -2)
    let createFn = dlsym(rtldDefault, "AudioHardwareCreateProcessTap")
    let tapClass: AnyClass? = NSClassFromString("CATapDescription")
    return createFn != nil && tapClass != nil
  }

  public func checkAvailability() -> ProcessTapAvailability {
    if let consent = consentPolicyProvider?(), !consent.canCaptureSystemAudio {
      return .unavailable(reason: "System audio capture is strictly opt-in")
    }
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
    if let consent = consentPolicyProvider?() {
      try consent.validateSystemAudioStart()
    }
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
      guard !isCapturing, !isStarting else {
        throw VoiceCaptureHookError.alreadyCapturing
      }
      isStarting = true
    }

    do {
      if #available(macOS 14.2, *) {
        try startProcessTapPipeline(configuration: configuration, onChunk: onChunk)
      } else {
        throw VoiceCaptureHookError.unsupportedOS(minimum: "14.2.0")
      }
    } catch {
      lock.withLock {
        isStarting = false
        isCapturing = false
      }
      throw error
    }
  }

  public func stopCapture() async {
    let (tapID, aggID, ioProcID) = lock.withLock { () -> (AudioObjectID, AudioObjectID, AudioDeviceIOProcID?) in
      let t = activeTapID
      let a = activeAggregateDeviceID
      let p = activeIOProcID
      activeTapID = AudioObjectID(kAudioObjectUnknown)
      activeAggregateDeviceID = AudioObjectID(kAudioObjectUnknown)
      activeIOProcID = nil
      isStarting = false
      isCapturing = false
      return (t, a, p)
    }

    if aggID != AudioObjectID(kAudioObjectUnknown) {
      if let ioProcID {
        _ = AudioDeviceStop(aggID, ioProcID)
        _ = AudioDeviceDestroyIOProcID(aggID, ioProcID)
      }
      _ = AudioHardwareDestroyAggregateDevice(aggID)
    }

    if tapID != AudioObjectID(kAudioObjectUnknown) {
      if #available(macOS 14.2, *) {
        _ = AudioHardwareDestroyProcessTap(tapID)
      }
    }
  }

  @available(macOS 14.2, *)
  private func startProcessTapPipeline(
    configuration: ProcessTapConfiguration,
    onChunk: @escaping @Sendable (AudioCaptureChunk) -> Void
  ) throws {
    let targetObjectIDs: [AudioObjectID]
    if configuration.targetProcessIDs.isEmpty {
      targetObjectIDs = []
    } else {
      let resolved = configuration.targetProcessIDs.compactMap { Self.translatePIDToProcessObject($0) }
      guard !resolved.isEmpty else {
        throw VoiceCaptureHookError.unavailable(
          reason: "Unable to translate target process IDs (\(configuration.targetProcessIDs)) to Core Audio process objects"
        )
      }
      targetObjectIDs = resolved
    }

    let processNumbers = targetObjectIDs.map { NSNumber(value: $0) }
    let tapDesc: CATapDescription
    if processNumbers.isEmpty {
      var excluded: [NSNumber] = []
      if let selfObj = Self.translatePIDToProcessObject(ProcessInfo.processInfo.processIdentifier) {
        excluded.append(NSNumber(value: selfObj))
      }
      if configuration.channelCount == 1 {
        tapDesc = CATapDescription(__monoGlobalTapButExcludeProcesses: excluded)
      } else {
        tapDesc = CATapDescription(__stereoGlobalTapButExcludeProcesses: excluded)
      }
    } else if configuration.channelCount == 1 {
      tapDesc = CATapDescription(__monoMixdownOfProcesses: processNumbers)
    } else {
      tapDesc = CATapDescription(__stereoMixdownOfProcesses: processNumbers)
    }
    tapDesc.name = "SupaMec Process Tap"
    tapDesc.isPrivate = true
    tapDesc.muteBehavior = configuration.muteTargetProcesses ? .muted : .unmuted

    var tapID = AudioObjectID(kAudioObjectUnknown)
    let tapStatus = AudioHardwareCreateProcessTap(tapDesc, &tapID)
    guard tapStatus == noErr, tapID != AudioObjectID(kAudioObjectUnknown) else {
      throw VoiceCaptureHookError.tapCreationFailed(tapStatus)
    }

    var aggregateDeviceID = AudioObjectID(kAudioObjectUnknown)
    var ioProcID: AudioDeviceIOProcID?
    func cleanupOnFailure() {
      if aggregateDeviceID != AudioObjectID(kAudioObjectUnknown) {
        if let ioProcID {
          _ = AudioDeviceStop(aggregateDeviceID, ioProcID)
          _ = AudioDeviceDestroyIOProcID(aggregateDeviceID, ioProcID)
        }
        _ = AudioHardwareDestroyAggregateDevice(aggregateDeviceID)
      }
      _ = AudioHardwareDestroyProcessTap(tapID)
    }

    guard let tapUID = Self.readTapUID(tapID: tapID) else {
      cleanupOnFailure()
      throw VoiceCaptureHookError.unavailable(
        reason: "Failed to read Core Audio tap UID (tapID=\(tapID)); check System Audio Recording permission"
      )
    }

    let tapFormat = Self.readTapFormat(tapID: tapID)
    let resolvedSampleRate = (tapFormat?.mSampleRate ?? 0) > 0 ? tapFormat!.mSampleRate : configuration.sampleRate
    let resolvedChannels = (tapFormat?.mChannelsPerFrame ?? 0) > 0 ? Int(tapFormat!.mChannelsPerFrame) : configuration.channelCount
    let primaryPID = configuration.targetProcessIDs.first

    let aggDescription: [String: Any] = [
      kAudioAggregateDeviceNameKey: "SupaMec Process Tap Aggregate",
      kAudioAggregateDeviceUIDKey: "com.supamec.processtap.\(UUID().uuidString)",
      kAudioAggregateDeviceIsPrivateKey: true,
      kAudioAggregateDeviceIsStackedKey: false,
      kAudioAggregateDeviceTapAutoStartKey: true,
      kAudioAggregateDeviceTapListKey: [
        [
          kAudioSubTapUIDKey: tapUID,
          kAudioSubTapDriftCompensationKey: true,
        ]
      ],
    ]

    let aggStatus = AudioHardwareCreateAggregateDevice(aggDescription as CFDictionary, &aggregateDeviceID)
    guard aggStatus == noErr, aggregateDeviceID != AudioObjectID(kAudioObjectUnknown) else {
      cleanupOnFailure()
      throw VoiceCaptureHookError.unavailable(
        reason: "AudioHardwareCreateAggregateDevice failed (OSStatus \(aggStatus)); ensure audio hardware and System Audio Recording permission are available"
      )
    }

    let ioBlock: AudioDeviceIOBlock = { _, inInputData, _, _, _ in
      let inputList = UnsafeMutableAudioBufferListPointer(UnsafeMutablePointer(mutating: inInputData))
      var combined = Data()
      for buffer in inputList {
        guard let mData = buffer.mData, buffer.mDataByteSize > 0 else { continue }
        combined.append(mData.assumingMemoryBound(to: UInt8.self), count: Int(buffer.mDataByteSize))
      }
      guard !combined.isEmpty else { return }
      let chunk = AudioCaptureChunk(
        pcmData: combined,
        sampleRate: resolvedSampleRate,
        channelCount: resolvedChannels,
        timestampMs: Int64(Date().timeIntervalSince1970 * 1000),
        sourceProcessID: primaryPID
      )
      onChunk(chunk)
    }

    let procStatus = AudioDeviceCreateIOProcIDWithBlock(&ioProcID, aggregateDeviceID, callbackQueue, ioBlock)
    guard procStatus == noErr, let createdProcID = ioProcID else {
      cleanupOnFailure()
      throw VoiceCaptureHookError.unavailable(
        reason: "AudioDeviceCreateIOProcIDWithBlock failed (OSStatus \(procStatus))"
      )
    }

    let startStatus = AudioDeviceStart(aggregateDeviceID, createdProcID)
    guard startStatus == noErr else {
      cleanupOnFailure()
      throw VoiceCaptureHookError.unavailable(
        reason: "AudioDeviceStart failed (OSStatus \(startStatus)); hardware or permission unavailable"
      )
    }

    lock.withLock {
      activeTapID = tapID
      activeAggregateDeviceID = aggregateDeviceID
      activeIOProcID = createdProcID
      isStarting = false
      isCapturing = true
    }
  }

  private static func translatePIDToProcessObject(_ pid: pid_t) -> AudioObjectID? {
    var inPID = pid
    var processObjectID = AudioObjectID(kAudioObjectUnknown)
    var propSize = UInt32(MemoryLayout<AudioObjectID>.size)
    var address = AudioObjectPropertyAddress(
      mSelector: kAudioHardwarePropertyTranslatePIDToProcessObject,
      mScope: kAudioObjectPropertyScopeGlobal,
      mElement: kAudioObjectPropertyElementMain
    )
    let status = AudioObjectGetPropertyData(
      AudioObjectID(kAudioObjectSystemObject),
      &address,
      UInt32(MemoryLayout<pid_t>.size),
      &inPID,
      &propSize,
      &processObjectID
    )
    guard status == noErr, processObjectID != AudioObjectID(kAudioObjectUnknown) else {
      return nil
    }
    return processObjectID
  }

  private static func readTapUID(tapID: AudioObjectID) -> String? {
    var address = AudioObjectPropertyAddress(
      mSelector: kAudioTapPropertyUID,
      mScope: kAudioObjectPropertyScopeGlobal,
      mElement: kAudioObjectPropertyElementMain
    )
    var uidRef: Unmanaged<CFString>?
    var propSize = UInt32(MemoryLayout<Unmanaged<CFString>?>.size)
    let status = AudioObjectGetPropertyData(tapID, &address, 0, nil, &propSize, &uidRef)
    guard status == noErr, let cfStr = uidRef?.takeRetainedValue() else {
      return nil
    }
    let str = cfStr as String
    return str.isEmpty ? nil : str
  }

  private static func readTapFormat(tapID: AudioObjectID) -> AudioStreamBasicDescription? {
    var address = AudioObjectPropertyAddress(
      mSelector: kAudioTapPropertyFormat,
      mScope: kAudioObjectPropertyScopeGlobal,
      mElement: kAudioObjectPropertyElementMain
    )
    var asbd = AudioStreamBasicDescription()
    var propSize = UInt32(MemoryLayout<AudioStreamBasicDescription>.size)
    let status = AudioObjectGetPropertyData(tapID, &address, 0, nil, &propSize, &asbd)
    return status == noErr ? asbd : nil
  }
}

/// Safe fallback / test double hook that reports availability without touching hardware.
public final class NoopProcessTapCaptureHook: ProcessTapCaptureHook, @unchecked Sendable {
  private let lock = NSLock()
  public private(set) var startCount = 0
  public private(set) var stopCount = 0
  public private(set) var lastConfiguration: ProcessTapConfiguration?
  private var onChunkHandler: (@Sendable (AudioCaptureChunk) -> Void)?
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
    lock.withLock {
      startCount += 1
      lastConfiguration = configuration
      onChunkHandler = onChunk
    }
  }

  public func emitChunk(_ chunk: AudioCaptureChunk) {
    let handler = lock.withLock { onChunkHandler }
    handler?(chunk)
  }

  public func stopCapture() async {
    lock.withLock {
      stopCount += 1
      onChunkHandler = nil
    }
  }
}
