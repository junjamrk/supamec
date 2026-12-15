import AVFoundation
import Foundation
import Speech

public enum SpeechRotationDecision: String, Equatable, Sendable {
  case keepCurrent
  case prewarmStandby
  case rotateAtSilence
  case forceHardRotate
}

public struct RollingSpeechRotationPolicy: Equatable, Sendable {
  public var softLimitSeconds: TimeInterval
  public var hardLimitSeconds: TimeInterval
  public var prewarmLeadSeconds: TimeInterval
  public var silenceRmsThreshold: Float
  public var maxOverlapChunks: Int

  public init(
    softLimitSeconds: TimeInterval = 50.0,
    hardLimitSeconds: TimeInterval = 55.0,
    prewarmLeadSeconds: TimeInterval = 2.0,
    silenceRmsThreshold: Float = 0.012,
    maxOverlapChunks: Int = 6
  ) {
    self.softLimitSeconds = max(1.0, softLimitSeconds)
    self.hardLimitSeconds = max(self.softLimitSeconds, hardLimitSeconds)
    self.prewarmLeadSeconds = max(0.0, prewarmLeadSeconds)
    self.silenceRmsThreshold = max(0.0, silenceRmsThreshold)
    self.maxOverlapChunks = max(0, maxOverlapChunks)
  }

  public func shouldRotateSegment(elapsedSec: Double, isSilent: Bool) -> Bool {
    Self.shouldRotateSegment(
      elapsedSec: elapsedSec,
      isSilent: isSilent,
      softLimitSec: softLimitSeconds,
      hardLimitSec: hardLimitSeconds
    )
  }

  public func evaluateRotation(elapsedSec: Double, isSilent: Bool) -> SpeechRotationDecision {
    if elapsedSec >= hardLimitSeconds { return .forceHardRotate }
    if elapsedSec >= softLimitSeconds && isSilent { return .rotateAtSilence }
    if elapsedSec >= max(0.0, softLimitSeconds - prewarmLeadSeconds) { return .prewarmStandby }
    return .keepCurrent
  }

  public static func shouldRotateSegment(
    elapsedSec: Double,
    isSilent: Bool,
    softLimitSec: Double = 50.0,
    hardLimitSec: Double = 55.0
  ) -> Bool {
    if elapsedSec >= hardLimitSec { return true }
    return elapsedSec >= softLimitSec && isSilent
  }

  public static func computeRmsEnergy(from chunk: AudioCaptureChunk) -> Float {
    let bytesPerSample = MemoryLayout<Float>.size
    let sampleCount = chunk.pcmData.count / bytesPerSample
    guard sampleCount > 0 else { return 0 }
    var sumSquares: Double = 0
    chunk.pcmData.withUnsafeBytes { raw in
      for idx in 0..<sampleCount {
        let sample = raw.loadUnaligned(fromByteOffset: idx * bytesPerSample, as: Float.self)
        if sample.isFinite {
          sumSquares += Double(sample) * Double(sample)
        }
      }
    }
    return Float(sqrt(sumSquares / Double(sampleCount)))
  }

  public static func isSilentChunk(_ chunk: AudioCaptureChunk, rmsThreshold: Float = 0.012) -> Bool {
    computeRmsEnergy(from: chunk) <= rmsThreshold
  }
}

/// Deterministic dual-buffer rolling coordinator ensuring zero spoken words are lost
/// across segment boundaries (`>= 50s` silent-point rotation or `>= 55s` hard cap before Apple ~60s timeout).
public final class DualBufferRotationController<Slot: AnyObject, Buffer>: @unchecked Sendable {
  private let lock = NSLock()
  public let policy: RollingSpeechRotationPolicy
  private var primarySlot: Slot?
  private var primaryStartedAt: Date?
  private var standbySlot: Slot?
  private var tailOverlapBuffers: [Buffer] = []
  public private(set) var rotationCount: Int = 0
  public private(set) var lastRotationDecision: SpeechRotationDecision = .keepCurrent

  public init(policy: RollingSpeechRotationPolicy = .init()) {
    self.policy = policy
  }

  public var activeSlot: Slot? { lock.withLock { primarySlot } }
  public var hasStandbySlot: Bool { lock.withLock { standbySlot != nil } }
  public var activeSegmentStartDate: Date? { lock.withLock { primaryStartedAt } }

  @discardableResult
  public func processBuffer(
    _ buffer: Buffer,
    isSilent: Bool,
    at now: Date,
    createSlot: () -> Slot?,
    appendToSlot: (Slot, Buffer) -> Void,
    retireSlot: (Slot) -> Void
  ) -> SpeechRotationDecision {
    var slotToCreateForPrimary = false
    var slotToPrewarm = false
    var retired: Slot?
    var activeForAppend: Slot?
    var replayBuffers: [Buffer] = []
    var decision: SpeechRotationDecision = .keepCurrent

    lock.withLock {
      if primarySlot == nil {
        slotToCreateForPrimary = true
      } else if let startedAt = primaryStartedAt {
        let elapsed = max(0.0, now.timeIntervalSince(startedAt))
        decision = policy.evaluateRotation(elapsedSec: elapsed, isSilent: isSilent)
        if decision == .prewarmStandby && standbySlot == nil {
          slotToPrewarm = true
        }
      }
    }

    if slotToCreateForPrimary, let initial = createSlot() {
      lock.withLock {
        if primarySlot == nil {
          primarySlot = initial
          primaryStartedAt = now
        }
      }
    }
    if slotToPrewarm, let prewarmed = createSlot() {
      lock.withLock {
        if standbySlot == nil {
          standbySlot = prewarmed
        }
      }
    }

    var standbyFallbackNeeded = false
    lock.withLock {
      if decision == .rotateAtSilence || decision == .forceHardRotate {
        if standbySlot == nil { standbyFallbackNeeded = true }
      }
    }
    if standbyFallbackNeeded, let created = createSlot() {
      lock.withLock {
        if standbySlot == nil { standbySlot = created }
      }
    }

    lock.withLock {
      if (decision == .rotateAtSilence || decision == .forceHardRotate), let next = standbySlot {
        retired = primarySlot
        primarySlot = next
        primaryStartedAt = now
        standbySlot = nil
        rotationCount += 1
        lastRotationDecision = decision
        if decision == .forceHardRotate {
          replayBuffers = tailOverlapBuffers
        }
        tailOverlapBuffers.removeAll(keepingCapacity: true)
      }
      activeForAppend = primarySlot
      if !isSilent && policy.maxOverlapChunks > 0 {
        tailOverlapBuffers.append(buffer)
        if tailOverlapBuffers.count > policy.maxOverlapChunks {
          tailOverlapBuffers.removeFirst(tailOverlapBuffers.count - policy.maxOverlapChunks)
        }
      } else if isSilent {
        tailOverlapBuffers.removeAll(keepingCapacity: true)
      }
    }

    if let retired { retireSlot(retired) }
    if let activeForAppend {
      for overlap in replayBuffers { appendToSlot(activeForAppend, overlap) }
      appendToSlot(activeForAppend, buffer)
    }
    return decision
  }

  public func drainAllSlots() -> (primary: Slot?, standby: Slot?) {
    lock.withLock {
      let p = primarySlot; let s = standbySlot
      primarySlot = nil; primaryStartedAt = nil; standbySlot = nil
      tailOverlapBuffers.removeAll()
      return (p, s)
    }
  }
}

/// Optional on-device speech recognizer bridge for live Core Audio Process Tap PCM chunks.
/// Includes 50s silent-point rolling dual-buffer rotation to avoid macOS ~60s recognizer timeouts.
public final class OnDeviceSpeechTapSession: @unchecked Sendable {
  private final class RecognitionSlot: @unchecked Sendable {
    let id = UUID()
    let request: SFSpeechAudioBufferRecognitionRequest
    var task: SFSpeechRecognitionTask?
    var emittedLength: Int = 0
    var latestText: String = ""
    var latestTimestampMs: Int64
    var didReceiveFinalResult: Bool = false
    var finalFlushContinuations: [CheckedContinuation<Void, Never>] = []

    init(request: SFSpeechAudioBufferRecognitionRequest, timestampMs: Int64) {
      self.request = request
      self.latestTimestampMs = timestampMs
    }
  }

  private let lock = NSLock()
  private var recognizer: SFSpeechRecognizer?
  private let rotationController: DualBufferRotationController<RecognitionSlot, AVAudioPCMBuffer>
  private var retiringSlots: [UUID: RecognitionSlot] = [:]
  private var lastEmittedTailText: String = ""
  private var latestTimestampMs: Int64
  private let clock: @Sendable () -> Date
  private let onTranscript: @Sendable (String, Int64) -> Void

  public var rotationPolicy: RollingSpeechRotationPolicy { rotationController.policy }
  public var currentRotationCount: Int { rotationController.rotationCount }
  public var currentSegmentStartDate: Date? { rotationController.activeSegmentStartDate }

  public static func shouldRotateSegment(
    elapsedSec: Double,
    isSilent: Bool,
    softLimitSec: Double = 50.0,
    hardLimitSec: Double = 55.0
  ) -> Bool {
    RollingSpeechRotationPolicy.shouldRotateSegment(
      elapsedSec: elapsedSec, isSilent: isSilent, softLimitSec: softLimitSec, hardLimitSec: hardLimitSec
    )
  }

  public static func computeRmsEnergy(from chunk: AudioCaptureChunk) -> Float {
    RollingSpeechRotationPolicy.computeRmsEnergy(from: chunk)
  }

  public static func trimOverlapPrefix(previousTail: String, candidate: String) -> String {
    let prev = previousTail.trimmingCharacters(in: .whitespacesAndNewlines)
    let cand = candidate.trimmingCharacters(in: .whitespacesAndNewlines)
    guard prev.count >= 4, cand.count >= 4 else { return cand }
    let maxOverlap = min(prev.count, cand.count, 48)
    for len in stride(from: maxOverlap, through: 4, by: -1) {
      let suffix = String(prev.suffix(len))
      if cand.hasPrefix(suffix) {
        return String(cand.dropFirst(len)).trimmingCharacters(in: .whitespacesAndNewlines)
      }
    }
    return cand
  }

  public static func requestAuthorizationIfNeeded(
    statusProvider: @Sendable () -> SFSpeechRecognizerAuthorizationStatus = {
      SFSpeechRecognizer.authorizationStatus()
    },
    usageDescriptionPresent: @Sendable () -> Bool = {
      Bundle.main.object(forInfoDictionaryKey: "NSSpeechRecognitionUsageDescription") != nil
    },
    requester: @Sendable (@escaping @Sendable (SFSpeechRecognizerAuthorizationStatus) -> Void) -> Void = { cb in
      SFSpeechRecognizer.requestAuthorization { status in cb(status) }
    }
  ) async -> SFSpeechRecognizerAuthorizationStatus {
    let current = statusProvider()
    guard current == .notDetermined else { return current }
    guard usageDescriptionPresent() else { return .notDetermined }
    return await withCheckedContinuation { cont in
      requester { resolved in cont.resume(returning: resolved) }
    }
  }

  public static func createAuthorized(
    locale: Locale = Locale.current,
    rotationPolicy: RollingSpeechRotationPolicy = .init(),
    onTranscript: @escaping @Sendable (String, Int64) -> Void
  ) async -> OnDeviceSpeechTapSession? {
    let status = await requestAuthorizationIfNeeded()
    guard status == .authorized else { return nil }
    return OnDeviceSpeechTapSession(locale: locale, rotationPolicy: rotationPolicy, onTranscript: onTranscript)
  }

  public init?(
    locale: Locale = Locale.current,
    rotationPolicy: RollingSpeechRotationPolicy = .init(),
    clock: @escaping @Sendable () -> Date = { Date() },
    onTranscript: @escaping @Sendable (String, Int64) -> Void
  ) {
    guard SFSpeechRecognizer.authorizationStatus() == .authorized,
          let recognizer = SFSpeechRecognizer(locale: locale),
          recognizer.isAvailable else {
      return nil
    }
    self.recognizer = recognizer
    self.rotationController = DualBufferRotationController(policy: rotationPolicy)
    self.clock = clock
    self.latestTimestampMs = Int64(clock().timeIntervalSince1970 * 1000)
    self.onTranscript = onTranscript
    // Pre-create initial primary slot eagerly so existing behavior starts recognition immediately.
    _ = rotationController.processBuffer(
      AVAudioPCMBuffer(pcmFormat: AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: 16_000, channels: 1, interleaved: false)!, frameCapacity: 1)!,
      isSilent: true,
      at: clock(),
      createSlot: { [weak self] in self?.createRecognitionSlot() },
      appendToSlot: { _, _ in },
      retireSlot: { _ in }
    )
  }

  private func createRecognitionSlot() -> RecognitionSlot? {
    let rec = lock.withLock { recognizer }
    guard let rec else { return nil }
    let request = SFSpeechAudioBufferRecognitionRequest()
    request.shouldReportPartialResults = true
    if rec.supportsOnDeviceRecognition {
      request.requiresOnDeviceRecognition = true
    }
    let ts = lock.withLock { latestTimestampMs }
    let slot = RecognitionSlot(request: request, timestampMs: ts)
    slot.task = rec.recognitionTask(with: request) { [weak self, weak slot] result, error in
      guard let self, let slot else { return }
      if let result {
        self.handleResult(slot: slot, text: result.bestTranscription.formattedString, isFinal: result.isFinal)
        if result.isFinal { self.markFinalFlushCompleted(slot: slot) }
      } else if error != nil {
        self.markFinalFlushCompleted(slot: slot)
      }
    }
    return slot
  }

  public func append(_ chunk: AudioCaptureChunk) {
    let channels = max(1, chunk.channelCount)
    let bytesPerFrame = MemoryLayout<Float>.size * channels
    let frameCount = chunk.pcmData.count / bytesPerFrame
    guard frameCount > 0 else { return }
    guard let converted = Self.resampleTo16kHzMonoNonInterleaved(chunk) else { return }

    let isSilent = RollingSpeechRotationPolicy.isSilentChunk(chunk, rmsThreshold: rotationController.policy.silenceRmsThreshold)
    let now = clock()
    lock.withLock { latestTimestampMs = chunk.timestampMs }

    _ = rotationController.processBuffer(
      converted,
      isSilent: isSilent,
      at: now,
      createSlot: { [weak self] in self?.createRecognitionSlot() },
      appendToSlot: { slot, buf in
        self.lock.withLock { slot.latestTimestampMs = chunk.timestampMs }
        slot.request.append(buf)
      },
      retireSlot: { [weak self] oldSlot in
        self?.retireAndFlushSlot(oldSlot)
      }
    )
  }

  private func retireAndFlushSlot(_ slot: RecognitionSlot) {
    lock.withLock { retiringSlots[slot.id] = slot }
    slot.request.endAudio()
    Task.detached(priority: .utility) { [weak self, weak slot] in
      guard let self, let slot else { return }
      await self.awaitSlotFinal(slot, timeoutNs: 1_500_000_000)
      self.flushAndCancelSlot(slot)
      self.lock.withLock { _ = self.retiringSlots.removeValue(forKey: slot.id) }
    }
  }

  /// Resamples interleaved or multi-channel Float32 PCM (e.g. 48kHz stereo Process Tap / mic input)
  /// to 16kHz, mono, non-interleaved Float32 PCM using `AVAudioConverter`.
  public static func resampleTo16kHzMonoNonInterleaved(_ chunk: AudioCaptureChunk) -> AVAudioPCMBuffer? {
    let channels = max(1, chunk.channelCount)
    let bytesPerFrame = MemoryLayout<Float>.size * channels
    let frameCount = chunk.pcmData.count / bytesPerFrame
    guard frameCount > 0, chunk.sampleRate > 0 else { return nil }

    let inputInterleaved = channels > 1
    guard let inputFormat = AVAudioFormat(
      commonFormat: .pcmFormatFloat32, sampleRate: chunk.sampleRate,
      channels: AVAudioChannelCount(channels), interleaved: inputInterleaved
    ),
    let inputBuffer = AVAudioPCMBuffer(pcmFormat: inputFormat, frameCapacity: AVAudioFrameCount(frameCount)),
    let inputPtr = inputBuffer.floatChannelData?[0] else {
      return nil
    }
    inputBuffer.frameLength = AVAudioFrameCount(frameCount)
    chunk.pcmData.withUnsafeBytes { raw in
      if let base = raw.baseAddress { memcpy(inputPtr, base, frameCount * bytesPerFrame) }
    }

    guard let targetFormat = AVAudioFormat(
      commonFormat: .pcmFormatFloat32, sampleRate: 16_000, channels: 1, interleaved: false
    ) else { return nil }

    if inputFormat.sampleRate == targetFormat.sampleRate
        && inputFormat.channelCount == targetFormat.channelCount
        && !inputFormat.isInterleaved {
      return inputBuffer
    }

    guard let converter = AVAudioConverter(from: inputFormat, to: targetFormat) else { return nil }
    converter.downmix = true
    let ratio = targetFormat.sampleRate / inputFormat.sampleRate
    let outCapacity = max(1, AVAudioFrameCount(ceil(Double(frameCount) * ratio)) + 16)
    guard let outputBuffer = AVAudioPCMBuffer(pcmFormat: targetFormat, frameCapacity: outCapacity) else { return nil }

    let stateLock = NSLock()
    var provided = false
    var convError: NSError?
    let status = converter.convert(to: outputBuffer, error: &convError) { _, outStatus in
      let shouldProvide = stateLock.withLock { () -> Bool in
        if provided { return false }
        provided = true; return true
      }
      if shouldProvide { outStatus.pointee = .haveData; return inputBuffer }
      outStatus.pointee = .endOfStream
      return nil
    }
    guard convError == nil,
          status == .haveData || status == .endOfStream || status == .inputRanDry,
          outputBuffer.frameLength > 0 else {
      return nil
    }
    return outputBuffer
  }

  private func handleResult(slot: RecognitionSlot, text: String, isFinal: Bool) {
    let emit: (String, Int64)? = lock.withLock {
      slot.latestText = text
      if text.count < slot.emittedLength { slot.emittedLength = 0 }
      let startIdx = text.index(text.startIndex, offsetBy: slot.emittedLength, limitedBy: text.endIndex) ?? text.endIndex
      let rawDelta = String(text[startIdx...]).trimmingCharacters(in: .whitespacesAndNewlines)
      guard !rawDelta.isEmpty else { return nil }
      let endsSentence = rawDelta.hasSuffix(".") || rawDelta.hasSuffix("。") || rawDelta.hasSuffix("!")
        || rawDelta.hasSuffix("?") || rawDelta.hasSuffix("！") || rawDelta.hasSuffix("？")
      if isFinal || endsSentence || rawDelta.count >= 64 {
        slot.emittedLength = text.count
        let deduped = Self.trimOverlapPrefix(previousTail: lastEmittedTailText, candidate: rawDelta)
        guard !deduped.isEmpty else { return nil }
        lastEmittedTailText = String((lastEmittedTailText + " " + deduped).suffix(96))
        return (deduped, slot.latestTimestampMs)
      }
      return nil
    }
    if let emit { onTranscript(emit.0, emit.1) }
  }

  private func markFinalFlushCompleted(slot: RecognitionSlot) {
    let waiters: [CheckedContinuation<Void, Never>] = lock.withLock {
      slot.didReceiveFinalResult = true
      let list = slot.finalFlushContinuations
      slot.finalFlushContinuations = []
      return list
    }
    waiters.forEach { $0.resume() }
  }

  private func awaitSlotFinal(_ slot: RecognitionSlot, timeoutNs: UInt64) async {
    let alreadyDone = lock.withLock { slot.didReceiveFinalResult || slot.task == nil }
    guard !alreadyDone else { return }
    await withTaskGroup(of: Void.self) { group in
      group.addTask { [weak self, weak slot] in
        guard let self, let slot else { return }
        await withCheckedContinuation { cont in
          let resumeNow = self.lock.withLock { () -> Bool in
            if slot.didReceiveFinalResult { return true }
            slot.finalFlushContinuations.append(cont)
            return false
          }
          if resumeNow { cont.resume() }
        }
      }
      group.addTask { try? await Task.sleep(nanoseconds: timeoutNs) }
      _ = await group.next()
      group.cancelAll()
    }
    markFinalFlushCompleted(slot: slot)
  }

  private func flushAndCancelSlot(_ slot: RecognitionSlot) {
    let (tail, ts, recTask): (String?, Int64, SFSpeechRecognitionTask?) = lock.withLock {
      let startIdx = slot.latestText.index(slot.latestText.startIndex, offsetBy: slot.emittedLength, limitedBy: slot.latestText.endIndex) ?? slot.latestText.endIndex
      let rem = String(slot.latestText[startIdx...]).trimmingCharacters(in: .whitespacesAndNewlines)
      slot.emittedLength = slot.latestText.count
      let t = slot.task
      slot.task = nil
      let deduped = rem.isEmpty ? "" : Self.trimOverlapPrefix(previousTail: lastEmittedTailText, candidate: rem)
      if !deduped.isEmpty {
        lastEmittedTailText = String((lastEmittedTailText + " " + deduped).suffix(96))
      }
      return (deduped.isEmpty ? nil : deduped, slot.latestTimestampMs, t)
    }
    if let tail { onTranscript(tail, ts) }
    slot.request.endAudio()
    recTask?.cancel()
  }

  public func finishAndFlush(timeoutNs: UInt64 = 350_000_000) async {
    let active = rotationController.activeSlot
    let retiring = lock.withLock { Array(retiringSlots.values) }
    active?.request.endAudio()
    for slot in retiring { slot.request.endAudio() }
    if let active { await awaitSlotFinal(active, timeoutNs: timeoutNs) }
    for slot in retiring { await awaitSlotFinal(slot, timeoutNs: timeoutNs) }
    finish()
  }

  public func finish() {
    let (primary, standby) = rotationController.drainAllSlots()
    let retiring = lock.withLock { () -> [RecognitionSlot] in
      let vals = Array(retiringSlots.values)
      retiringSlots.removeAll()
      recognizer = nil
      return vals
    }
    for slot in retiring { flushAndCancelSlot(slot) }
    if let primary { flushAndCancelSlot(primary) }
    if let standby { standby.request.endAudio(); standby.task?.cancel() }
  }
}

/// AVAudioEngine-backed microphone capture track (`speakerRole: "self"`, `track: "self"`).
/// Fails closed with diagnostics when microphone authorization or audio input hardware is unavailable.
public final class AVAudioEngineMicCaptureHook: MicCaptureHook, @unchecked Sendable {
  private let lock = NSLock()
  private var engine: AVAudioEngine?
  private var tapInstalled = false
  private let authStatusProvider: @Sendable () -> AVAuthorizationStatus
  private let consentPolicyProvider: (@Sendable () -> VoiceCaptureConsentPolicy)?

  public init(
    authStatusProvider: @escaping @Sendable () -> AVAuthorizationStatus = {
      AVCaptureDevice.authorizationStatus(for: .audio)
    },
    consentPolicyProvider: (@Sendable () -> VoiceCaptureConsentPolicy)? = nil
  ) {
    self.authStatusProvider = authStatusProvider
    self.consentPolicyProvider = consentPolicyProvider
  }

  public func checkAvailability() -> ProcessTapAvailability {
    if let consent = consentPolicyProvider?(), !consent.canCaptureMic {
      return .unavailable(reason: "Microphone capture is strictly opt-in")
    }
    switch authStatusProvider() {
    case .authorized:
      let ver = ProcessInfo.processInfo.operatingSystemVersion
      return .available(osVersion: "\(ver.majorVersion).\(ver.minorVersion).\(ver.patchVersion)")
    case .notDetermined:
      return .unavailable(reason: "Microphone authorization not yet granted in System Settings")
    case .denied, .restricted:
      return .unavailable(reason: "Microphone permission denied or restricted")
    @unknown default:
      return .unavailable(reason: "Microphone authorization status unknown")
    }
  }

  public func startCapture(onChunk: @escaping @Sendable (AudioCaptureChunk) -> Void) async throws {
    if let consent = consentPolicyProvider?() { try consent.validateMicStart() }
    if case .unavailable(let reason) = checkAvailability() { throw VoiceCaptureHookError.unavailable(reason: reason) }
    if lock.withLock({ engine != nil }) { throw VoiceCaptureHookError.alreadyCapturing }
    let eng = AVAudioEngine()
    let input = eng.inputNode
    let format = input.outputFormat(forBus: 0)
    guard format.channelCount > 0, format.sampleRate > 0 else {
      throw VoiceCaptureHookError.unavailable(reason: "No active microphone input device available")
    }
    let sampleRate = format.sampleRate
    let channelCount = Int(format.channelCount)
    input.installTap(onBus: 0, bufferSize: 1024, format: format) { buffer, _ in
      guard let data = Self.interleavedFloat32Data(from: buffer) else { return }
      onChunk(AudioCaptureChunk(
        pcmData: data, sampleRate: sampleRate, channelCount: max(1, channelCount),
        timestampMs: Int64(Date().timeIntervalSince1970 * 1000)
      ))
    }
    do {
      eng.prepare()
      try eng.start()
      lock.withLock { self.engine = eng; self.tapInstalled = true }
    } catch {
      input.removeTap(onBus: 0)
      throw VoiceCaptureHookError.unavailable(reason: "Microphone engine start failed: \(error.localizedDescription)")
    }
  }

  public func stopCapture() async {
    let (eng, installed) = lock.withLock { () -> (AVAudioEngine?, Bool) in
      let e = engine; let t = tapInstalled; engine = nil; tapInstalled = false; return (e, t)
    }
    if installed { eng?.inputNode.removeTap(onBus: 0) }
    if eng?.isRunning == true { eng?.stop() }
  }

  public static func interleavedFloat32Data(from buffer: AVAudioPCMBuffer) -> Data? {
    let frameCount = Int(buffer.frameLength)
    let channels = max(1, Int(buffer.format.channelCount))
    guard frameCount > 0, let channelData = buffer.floatChannelData else { return nil }
    if buffer.format.isInterleaved || channels == 1 {
      return Data(bytes: channelData[0], count: frameCount * channels * MemoryLayout<Float>.size)
    }
    var interleaved = [Float](repeating: 0, count: frameCount * channels)
    for ch in 0..<channels {
      let src = channelData[ch]
      for frame in 0..<frameCount { interleaved[frame * channels + ch] = src[frame] }
    }
    return interleaved.withUnsafeBufferPointer { Data(buffer: $0) }
  }
}

/// Strict opt-in consent policy for audio & window capture redlines.
/// Mic, system audio tap, and screen capture are all OFF (`false`) unless explicitly opted in.
public struct VoiceCaptureConsentPolicy: Equatable, Sendable {
  public var micOptIn: Bool
  public var systemAudioOptIn: Bool
  public var screenCaptureOptIn: Bool

  public static let strictDefault = VoiceCaptureConsentPolicy(micOptIn: false, systemAudioOptIn: false, screenCaptureOptIn: false)

  public init(micOptIn: Bool = false, systemAudioOptIn: Bool = false, screenCaptureOptIn: Bool = false) {
    self.micOptIn = micOptIn; self.systemAudioOptIn = systemAudioOptIn; self.screenCaptureOptIn = screenCaptureOptIn
  }

  public var canCaptureMic: Bool { micOptIn }
  public var canCaptureSystemAudio: Bool { systemAudioOptIn }
  public var canCaptureScreen: Bool { screenCaptureOptIn }

  public func validateMicStart() throws {
    guard micOptIn else { throw VoiceCaptureHookError.unavailable(reason: "Microphone capture is strictly opt-in") }
  }
  public func validateSystemAudioStart() throws {
    guard systemAudioOptIn else { throw VoiceCaptureHookError.unavailable(reason: "System audio capture is strictly opt-in") }
  }
  public func validateScreenCapture() throws {
    guard screenCaptureOptIn else { throw VoiceCaptureHookError.unavailable(reason: "Screen capture is strictly opt-in") }
  }
}

/// Hysteresis + debounce stability filter for `inMeeting` presence transitions.
/// Prevents prompt flapping when briefly switching foreground windows or during short mic pauses.
public final class InMeetingHysteresisFilter: @unchecked Sendable {
  private let lock = NSLock()
  private let enterDebounceMs: Int64
  private let exitGraceMs: Int64
  private var stableInMeeting = false
  private var pendingEnterSinceMs: Int64?
  private var lastRawTrueMs: Int64?

  public init(enterDebounceMs: Int64 = 0, exitGraceMs: Int64 = 15_000) {
    self.enterDebounceMs = max(0, enterDebounceMs)
    self.exitGraceMs = max(0, exitGraceMs)
  }

  public func update(rawInMeeting: Bool, micBusy: Bool, atMs: Int64) -> Bool {
    lock.withLock {
      if rawInMeeting {
        lastRawTrueMs = atMs
        if stableInMeeting { return true }
        if enterDebounceMs == 0 {
          stableInMeeting = true; pendingEnterSinceMs = nil; return true
        }
        let start = pendingEnterSinceMs ?? atMs
        pendingEnterSinceMs = start
        if atMs - start >= enterDebounceMs {
          stableInMeeting = true; pendingEnterSinceMs = nil
        }
        return stableInMeeting
      }
      pendingEnterSinceMs = nil
      guard stableInMeeting else { return false }
      if micBusy { return true }
      if let lastTrue = lastRawTrueMs, atMs - lastTrue < exitGraceMs { return true }
      stableInMeeting = false
      return false
    }
  }

  public func reset() {
    lock.withLock { stableInMeeting = false; pendingEnterSinceMs = nil; lastRawTrueMs = nil }
  }
}

/// Safe fallback / test double microphone hook for dual-track meeting autopilot unit tests.
public final class NoopMicCaptureHook: MicCaptureHook, @unchecked Sendable {
  private let lock = NSLock()
  public private(set) var startCount = 0
  public private(set) var stopCount = 0
  private var onChunkHandler: (@Sendable (AudioCaptureChunk) -> Void)?
  private let availability: ProcessTapAvailability

  public init(availability: ProcessTapAvailability = .available(osVersion: "14.2.0")) {
    self.availability = availability
  }

  public func checkAvailability() -> ProcessTapAvailability { availability }

  public func startCapture(onChunk: @escaping @Sendable (AudioCaptureChunk) -> Void) async throws {
    if case .unavailable(let reason) = availability { throw VoiceCaptureHookError.unavailable(reason: reason) }
    if case .unsupportedOS(let min, _) = availability { throw VoiceCaptureHookError.unsupportedOS(minimum: min) }
    lock.withLock { startCount += 1; onChunkHandler = onChunk }
  }

  public func emitChunk(_ chunk: AudioCaptureChunk) {
    let handler = lock.withLock { onChunkHandler }
    handler?(chunk)
  }

  public func stopCapture() async {
    lock.withLock { stopCount += 1; onChunkHandler = nil }
  }
}
