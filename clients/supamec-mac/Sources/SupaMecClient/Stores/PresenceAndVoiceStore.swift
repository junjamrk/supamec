import Combine
import Foundation
import SwiftUI

/// Domain Store 6: Presence, Meeting Autopilot, Dual-Track Voice Capture,
/// On-Demand Window Capture, and Core `/api/events` SSE dispatcher.
/// Zero `~/.mec/` file reads or writes.
@MainActor
public final class PresenceAndVoiceStore: ObservableObject {
  @Published public var voiceCaptureActive: Bool = false
  @Published public var dualTrackAutopilotActive: Bool = false
  @Published public var voiceCaptureError: String?
  @Published public var lastVoiceIngestSummary: String?
  @Published public var voiceCaptureMeetingId: String?
  @Published public var voiceCaptureTitle: String?
  @Published public var voiceCapturedChunkCount: Int = 0
  @Published public var voiceCapturedBytes: Int = 0
  @Published public var meetingDetected: Bool = false
  @Published public var meetingPromptDismissed: Bool = false
  @Published public var meetingPromptApp: String?
  @Published public var meetingSegmentsBuffer: [VoiceStreamSegment] = []
  @Published public var latestPresenceSnapshot: PresenceSnapshot?
  @Published public var lastCoreEventId: String?
  @Published public var voiceCaptureConsentPolicy: VoiceCaptureConsentPolicy = .strictDefault {
    didSet {
      let updated = voiceCaptureConsentPolicy
      consentLock.withLock { _consentSnapshot = updated }
    }
  }
  private let userDefaults: UserDefaults
  @Published public var autopilotObserveOnly: Bool = true {
    didSet { userDefaults.set(autopilotObserveOnly, forKey: "superagent.autopilotObserveOnly") }
  }

  public let transport: CoreApiTransport
  public var voiceCaptureHook: any ProcessTapCaptureHook
  public var micCaptureHook: any MicCaptureHook
  public var voiceChunkTranscriber: (@Sendable (AudioCaptureChunk) async -> String?)?
  public var windowCaptureProvider: (@Sendable (String, String?, String?, String?) async -> WindowCapturePayload)?
  public var ownerNameProvider: () -> String = { "Owner" }
  public var policyScopeKeyProvider: () -> String = { "owner" }

  public var onAudit: ((String) -> Void)?
  public var onToast: ((String) -> Void)?
  public var onRefreshPolicyDials: (@MainActor (String) async -> Void)?
  public var onHarnessSSEEvent: (@MainActor (String, String?, String, String) async -> Void)?
  public var onCancelledOobSSE: (@MainActor (String) async -> Void)?

  private let consentLock = NSLock()
  private nonisolated(unsafe) var _consentSnapshot = VoiceCaptureConsentPolicy.strictDefault
  private let meetingHysteresisFilter: InMeetingHysteresisFilter
  private nonisolated(unsafe) var probeObserver: NSObjectProtocol?

  private var activeMicSpeechSession: OnDeviceSpeechTapSession?
  private var activeSpeechTapSession: OnDeviceSpeechTapSession?
  private var pendingVoiceStreamTasks: [UUID: Task<Void, Never>] = [:]
  private var coreEventsTask: Task<Void, Never>?

  public init(
    transport: CoreApiTransport,
    voiceCaptureHook: (any ProcessTapCaptureHook)? = nil,
    micCaptureHook: (any MicCaptureHook)? = nil,
    meetingHysteresisFilter: InMeetingHysteresisFilter = InMeetingHysteresisFilter(),
    subscribeToStateProbe: Bool = true,
    userDefaults: UserDefaults = .standard
  ) {
    self.transport = transport
    self.meetingHysteresisFilter = meetingHysteresisFilter
    self.userDefaults = userDefaults
    if userDefaults.object(forKey: "superagent.autopilotObserveOnly") != nil {
      self.autopilotObserveOnly = userDefaults.bool(forKey: "superagent.autopilotObserveOnly")
    }
    let fallback: @Sendable () -> VoiceCaptureConsentPolicy = { .strictDefault }
    self.voiceCaptureHook = voiceCaptureHook ?? CoreAudioProcessTapHook(consentPolicyProvider: fallback)
    self.micCaptureHook = micCaptureHook ?? AVAudioEngineMicCaptureHook(consentPolicyProvider: fallback)
    if voiceCaptureHook == nil {
      self.voiceCaptureHook = CoreAudioProcessTapHook(consentPolicyProvider: { [weak self] in
        self?.currentConsentSnapshot() ?? .strictDefault
      })
    }
    if micCaptureHook == nil {
      self.micCaptureHook = AVAudioEngineMicCaptureHook(consentPolicyProvider: { [weak self] in
        self?.currentConsentSnapshot() ?? .strictDefault
      })
    }
    if subscribeToStateProbe {
      self.probeObserver = NotificationCenter.default.addObserver(
        forName: StateProbe.didCollectSnapshotNotification,
        object: nil,
        queue: .main
      ) { [weak self] note in
        guard let snap = note.object as? PresenceSnapshot else { return }
        Task { @MainActor [weak self] in
          self?.updatePresenceFromProbe(snap)
        }
      }
    }
  }

  deinit {
    if let probeObserver {
      NotificationCenter.default.removeObserver(probeObserver)
    }
  }

  nonisolated private func currentConsentSnapshot() -> VoiceCaptureConsentPolicy {
    consentLock.withLock { _consentSnapshot }
  }

  public func setVoiceCaptureConsent(
    micOptIn: Bool? = nil,
    systemAudioOptIn: Bool? = nil,
    screenCaptureOptIn: Bool? = nil
  ) {
    var next = voiceCaptureConsentPolicy
    if let micOptIn { next.micOptIn = micOptIn }
    if let systemAudioOptIn { next.systemAudioOptIn = systemAudioOptIn }
    if let screenCaptureOptIn { next.screenCaptureOptIn = screenCaptureOptIn }
    voiceCaptureConsentPolicy = next
  }

  public func grantMeetingCaptureConsent(
    mic: Bool = true,
    systemAudio: Bool = true,
    screenCapture: Bool? = nil
  ) {
    setVoiceCaptureConsent(
      micOptIn: mic,
      systemAudioOptIn: systemAudio,
      screenCaptureOptIn: screenCapture
    )
  }

  public func configureVoiceCaptureHook(_ hook: any ProcessTapCaptureHook) {
    self.voiceCaptureHook = hook
  }

  public func configureMicCaptureHook(_ hook: any MicCaptureHook) {
    self.micCaptureHook = hook
  }

  public func configureVoiceChunkTranscriber(_ transcriber: (@Sendable (AudioCaptureChunk) async -> String?)?) {
    self.voiceChunkTranscriber = transcriber
  }

  public func configureWindowCaptureProvider(_ provider: (@Sendable (String, String?, String?, String?) async -> WindowCapturePayload)?) {
    self.windowCaptureProvider = provider
  }

  public func checkVoiceCaptureAvailability() -> ProcessTapAvailability {
    guard voiceCaptureConsentPolicy.canCaptureSystemAudio else {
      return .unavailable(reason: "System audio capture is strictly opt-in")
    }
    return voiceCaptureHook.checkAvailability()
  }

  public func updatePresenceFromProbe(_ snapshot: PresenceSnapshot) {
    latestPresenceSnapshot = snapshot
    let stableInMeeting = meetingHysteresisFilter.update(
      rawInMeeting: snapshot.inMeeting,
      micBusy: snapshot.micBusy,
      atMs: snapshot.updatedAt
    )
    if stableInMeeting {
      let wasInMeeting = meetingDetected
      meetingDetected = true
      if snapshot.inMeeting || meetingPromptApp == nil {
        meetingPromptApp = snapshot.frontApp.isEmpty ? "会议应用" : snapshot.frontApp
      }
      if !wasInMeeting {
        meetingPromptDismissed = false
      }
    } else {
      meetingDetected = false
      meetingPromptApp = nil
      meetingPromptDismissed = false
    }
  }

  public func dismissMeetingPrompt() {
    meetingPromptDismissed = true
  }

  public func setAutopilotObserveOnly(_ observeOnly: Bool) {
    autopilotObserveOnly = observeOnly
    let label = observeOnly ? "Observe-Only" : "Gate-Protected Live"
    onAudit?("运行模式切换为：\(label)")
    onToast?("已切换至 \(label) 模式")
    if transport.isCoreAPIConfigured {
      let scope = policyScopeKeyProvider()
      let dialValue = observeOnly ? "strict" : "default"
      Task { @MainActor [weak self] in
        guard let self else { return }
        _ = try? await self.transport.performCoreRequest(
          method: "PUT",
          segments: ["api", "policy", "dials"],
          jsonBody: ["scopeKey": scope, "field": "sendMode", "value": dialValue]
        )
        await self.onRefreshPolicyDials?(scope)
      }
    }
  }

  // MARK: - Core /api/events SSE Loop

  public func startCoreEvents(lastEventId: String? = nil) {
    guard transport.isCoreAPIConfigured, let client = transport.makeClient() else { return }
    coreEventsTask?.cancel()
    let resumeId = lastEventId ?? lastCoreEventId
    coreEventsTask = Task { @MainActor [weak self] in
      guard let self else { return }
      do {
        let (stream, _) = try await client.streamSSE(
          ["api", "events"],
          method: "GET",
          lastEventId: resumeId,
          timeout: 120
        )
        for try await ev in stream {
          try Task.checkCancellation()
          await self.handleCoreSSEEvent(
            eventName: ev.event ?? "",
            eventId: ev.id,
            dataString: ev.data
          )
        }
      } catch is CancellationError {
        return
      } catch {
        self.onAudit?("Core /api/events SSE 订阅中断：\(error.localizedDescription)")
      }
      if self.coreEventsTask != nil {
        self.coreEventsTask = nil
      }
    }
  }

  public func stopCoreEvents() {
    coreEventsTask?.cancel()
    coreEventsTask = nil
  }

  public func handleCoreSSEEvent(
    eventName: String,
    eventId: String?,
    dataString: String
  ) async {
    if let eventId, !eventId.isEmpty {
      lastCoreEventId = eventId
    }
    let cleanEvent = eventName.trimmingCharacters(in: .whitespacesAndNewlines)
    let obj: [String: Any] = {
      guard let data = dataString.data(using: .utf8),
            let parsed = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
        return [:]
      }
      return parsed
    }()
    let resolvedType: String = {
      if !cleanEvent.isEmpty && cleanEvent != "message" { return cleanEvent }
      return (obj["type"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? cleanEvent
    }()

    switch resolvedType {
    case "chief.proactive_turn":
      await onHarnessSSEEvent?(
        "chief.proactive_turn",
        eventId,
        dataString,
        (obj["runId"] as? String) ?? (obj["run_id"] as? String) ?? ""
      )

    case "harness.event":
      let innerRunId = (obj["runId"] as? String) ?? (obj["run_id"] as? String) ?? ""
      let innerKind = (obj["kind"] as? String)
        ?? (obj["event"] as? String)
        ?? (obj["type"] as? String)
        ?? "progress"
      await onHarnessSSEEvent?(innerKind, eventId, dataString, innerRunId)

    case "approval.required", "approval.resolved":
      let innerRunId = (obj["runId"] as? String) ?? (obj["run_id"] as? String) ?? ""
      await onHarnessSSEEvent?(resolvedType, eventId, dataString, innerRunId)

    case "voice.ingested", "voice.transcript.ready":
      if let slug = ((obj["result"] as? [String: Any])?["slug"] as? String)
        ?? (obj["title"] as? String)
        ?? (obj["text"] as? String) {
        lastVoiceIngestSummary = String(slug.prefix(80))
      }
      onAudit?("收到 Core 语音事件 (\(resolvedType))")

    case "capture_window.request":
      await handleWindowCaptureRequest(payload: obj)

    case "cancelled_oob", "cancelledOob", "desk.cancelled_oob":
      await onCancelledOobSSE?(dataString)

    default:
      break
    }
  }

  // MARK: - Dual-Track Meeting Autopilot & Process Tap

  private func trackVoiceStreamTask(_ work: @escaping @MainActor () async -> Void) {
    let taskId = UUID()
    let task = Task { @MainActor [weak self] in
      defer { self?.pendingVoiceStreamTasks.removeValue(forKey: taskId) }
      await work()
    }
    pendingVoiceStreamTasks[taskId] = task
  }

  private func awaitPendingVoiceStreamTasks() async {
    while !pendingVoiceStreamTasks.isEmpty {
      let current = Array(pendingVoiceStreamTasks.values)
      for t in current {
        await t.value
      }
    }
  }

  @discardableResult
  public func streamVoiceSegment(_ segment: VoiceStreamSegment) async -> Bool {
    let cleanText = segment.text.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !cleanText.isEmpty else { return false }
    meetingSegmentsBuffer.append(segment)
    guard transport.isCoreAPIConfigured else { return false }
    var payload: [String: Any] = [
      "meetingId": segment.meetingId,
      "track": segment.track.rawValue,
      "speakerRole": segment.speakerRole.rawValue,
      "speaker": segment.speaker,
      "text": cleanText,
      "isFinal": segment.isFinal,
      "startMs": segment.timestampMs,
      "timestampMs": segment.timestampMs,
    ]
    if let title = voiceCaptureTitle, !title.isEmpty { payload["title"] = title }
    let selfName = ownerNameProvider().trimmingCharacters(in: .whitespacesAndNewlines)
    if !selfName.isEmpty { payload["selfSpeaker"] = selfName }
    do {
      _ = try await transport.performCoreRequest(method: "POST", segments: ["api", "voice", "stream"], jsonBody: payload)
      return true
    } catch {
      onAudit?("语音流片段上报失败 (/api/voice/stream)：\(error.localizedDescription)")
      return false
    }
  }

  @discardableResult
  public func startMeetingAutopilot(
    meetingId: String? = nil,
    title: String? = nil,
    selfSpeaker: String? = nil,
    micTranscriber: (@Sendable (AudioCaptureChunk) async -> String?)? = nil,
    systemTranscriber: (@Sendable (AudioCaptureChunk) async -> String?)? = nil
  ) async -> Bool {
    voiceCaptureError = nil
    do {
      try voiceCaptureConsentPolicy.validateMicStart()
      try voiceCaptureConsentPolicy.validateSystemAudioStart()
    } catch {
      let detail = (error as? LocalizedError)?.errorDescription ?? String(describing: error)
      voiceCaptureError = detail
      onAudit?("双轨会议录制未获授权：\(detail)")
      onToast?("双轨录制未授权：\(detail)")
      return false
    }
    let tsNow = Int64(Date().timeIntervalSince1970)
    let cleanMeetingId = (meetingId ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
    let resolvedMeetingId = cleanMeetingId.isEmpty ? "mtg_\(tsNow)" : cleanMeetingId
    let cleanTitle = (title ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
    let resolvedTitle = cleanTitle.isEmpty ? (meetingPromptApp.map { "\($0) 会议纪要" } ?? "双轨会议纪要") : cleanTitle
    let resolvedSelf = (selfSpeaker ?? ownerNameProvider()).trimmingCharacters(in: .whitespacesAndNewlines)
    let selfLabel = resolvedSelf.isEmpty ? "self" : resolvedSelf

    activeMicSpeechSession?.finish()
    activeMicSpeechSession = nil
    activeSpeechTapSession?.finish()
    activeSpeechTapSession = nil
    meetingSegmentsBuffer = []
    voiceCaptureMeetingId = resolvedMeetingId
    voiceCaptureTitle = resolvedTitle
    voiceCapturedChunkCount = 0
    voiceCapturedBytes = 0

    let useMicTranscriber = micTranscriber ?? voiceChunkTranscriber
    let useSystemTranscriber = systemTranscriber ?? voiceChunkTranscriber
    if useMicTranscriber == nil {
      activeMicSpeechSession = await OnDeviceSpeechTapSession.createAuthorized { [weak self] text, ts in
        Task { @MainActor [weak self] in
          guard let self else { return }
          self.trackVoiceStreamTask {
            _ = await self.streamVoiceSegment(VoiceStreamSegment(
              meetingId: resolvedMeetingId,
              track: .mic,
              speakerRole: .selfRole,
              speaker: selfLabel,
              text: text,
              isFinal: false,
              timestampMs: ts
            ))
          }
        }
      }
    }
    if useSystemTranscriber == nil {
      activeSpeechTapSession = await OnDeviceSpeechTapSession.createAuthorized { [weak self] text, ts in
        Task { @MainActor [weak self] in
          guard let self else { return }
          self.trackVoiceStreamTask {
            _ = await self.streamVoiceSegment(VoiceStreamSegment(
              meetingId: resolvedMeetingId,
              track: .systemAudio,
              speakerRole: .remote,
              speaker: "remote",
              text: text,
              isFinal: false,
              timestampMs: ts
            ))
          }
        }
      }
    }
    let micSpeech = activeMicSpeechSession
    let sysSpeech = activeSpeechTapSession

    do {
      try await micCaptureHook.startCapture { [weak self] chunk in
        micSpeech?.append(chunk)
        Task { @MainActor [weak self] in
          guard let self else { return }
          self.voiceCapturedChunkCount += 1
          self.voiceCapturedBytes += chunk.pcmData.count
          if let useMicTranscriber {
            self.trackVoiceStreamTask {
              guard let text = await useMicTranscriber(chunk)?.trimmingCharacters(in: .whitespacesAndNewlines),
                    !text.isEmpty else { return }
              _ = await self.streamVoiceSegment(VoiceStreamSegment(
                meetingId: resolvedMeetingId,
                track: .mic,
                speakerRole: .selfRole,
                speaker: selfLabel,
                text: text,
                isFinal: false,
                timestampMs: chunk.timestampMs
              ))
            }
          }
        }
      }
      try await voiceCaptureHook.startCapture(configuration: ProcessTapConfiguration()) { [weak self] chunk in
        sysSpeech?.append(chunk)
        Task { @MainActor [weak self] in
          guard let self else { return }
          self.voiceCapturedChunkCount += 1
          self.voiceCapturedBytes += chunk.pcmData.count
          if let useSystemTranscriber {
            self.trackVoiceStreamTask {
              guard let text = await useSystemTranscriber(chunk)?.trimmingCharacters(in: .whitespacesAndNewlines),
                    !text.isEmpty else { return }
              _ = await self.streamVoiceSegment(VoiceStreamSegment(
                meetingId: resolvedMeetingId,
                track: .systemAudio,
                speakerRole: .remote,
                speaker: "remote",
                text: text,
                isFinal: false,
                timestampMs: chunk.timestampMs
              ))
            }
          }
        }
      }
      dualTrackAutopilotActive = true
      voiceCaptureActive = true
      meetingPromptDismissed = true
      onAudit?("已启动双轨会议纪要录制 (\(resolvedMeetingId))")
      return true
    } catch {
      await micCaptureHook.stopCapture()
      await voiceCaptureHook.stopCapture()
      activeMicSpeechSession?.finish()
      activeMicSpeechSession = nil
      activeSpeechTapSession?.finish()
      activeSpeechTapSession = nil
      dualTrackAutopilotActive = false
      voiceCaptureActive = false
      let detail = (error as? LocalizedError)?.errorDescription ?? String(describing: error)
      voiceCaptureError = detail
      onAudit?("双轨会议录制启动失败：\(detail)")
      onToast?("双轨录制不可用：\(detail)")
      return false
    }
  }

  @discardableResult
  public func stopMeetingAutopilot() async -> Bool {
    await micCaptureHook.stopCapture()
    await voiceCaptureHook.stopCapture()
    await activeMicSpeechSession?.finishAndFlush()
    activeMicSpeechSession = nil
    await activeSpeechTapSession?.finishAndFlush()
    activeSpeechTapSession = nil
    await Task.yield()
    await awaitPendingVoiceStreamTasks()
    dualTrackAutopilotActive = false
    voiceCaptureActive = false

    let meetingId = voiceCaptureMeetingId ?? "mtg_\(Int64(Date().timeIntervalSince1970))"
    let title = voiceCaptureTitle ?? "双轨会议纪要"
    let segments = meetingSegmentsBuffer
    guard !segments.isEmpty, transport.isCoreAPIConfigured else { return false }

    let encodedSegments: [[String: Any]] = segments.map { seg in
      [
        "speaker": seg.speaker,
        "speakerRole": seg.speakerRole.rawValue,
        "track": seg.track.rawValue,
        "text": seg.text,
        "startMs": seg.timestampMs,
      ]
    }
    let payload: [String: Any] = [
      "meetingId": meetingId,
      "title": title,
      "source": "macos_coreaudio_tap",
      "selfSpeaker": ownerNameProvider(),
      "tags": [autopilotObserveOnly ? "observe_only" : "gate_protected_live"],
      "segments": encodedSegments,
    ]
    do {
      let data = try await transport.performCoreRequest(method: "POST", segments: ["api", "voice", "ingest"], jsonBody: payload)
      if let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
         let resultObj = obj["result"] as? [String: Any],
         let slug = resultObj["slug"] as? String {
        lastVoiceIngestSummary = slug
      } else {
        lastVoiceIngestSummary = "\(title) (\(segments.count) 段)"
      }
      onAudit?("已完成双轨会议纪要入库 (/api/voice/ingest, meeting=\(meetingId))")
      onToast?("会议纪要已归档至工作脑与待办")
      return true
    } catch {
      onAudit?("双轨会议纪要最终入库失败：\(error.localizedDescription)")
      onToast?("会议纪要入库失败：\(error.localizedDescription)")
      return false
    }
  }

  @discardableResult
  public func toggleVoiceCapture(
    configuration: ProcessTapConfiguration = ProcessTapConfiguration(),
    meetingId: String? = nil,
    title: String? = nil,
    speaker: String? = nil
  ) async -> Bool {
    if voiceCaptureActive {
      await stopVoiceCapture()
      return false
    }
    return await startVoiceCapture(
      configuration: configuration,
      meetingId: meetingId,
      title: title,
      speaker: speaker
    )
  }

  @discardableResult
  public func startVoiceCapture(
    configuration: ProcessTapConfiguration = ProcessTapConfiguration(),
    meetingId: String? = nil,
    title: String? = nil,
    speaker: String? = nil,
    transcriber: (@Sendable (AudioCaptureChunk) async -> String?)? = nil,
    onChunk: (@Sendable (AudioCaptureChunk) -> Void)? = nil
  ) async -> Bool {
    voiceCaptureError = nil
    do {
      try voiceCaptureConsentPolicy.validateSystemAudioStart()
    } catch {
      let detail = (error as? LocalizedError)?.errorDescription ?? String(describing: error)
      voiceCaptureError = detail
      onAudit?("启动语音采集未获授权：\(detail)")
      onToast?("语音采集未授权：\(detail)")
      return false
    }
    let cleanMeetingId = (meetingId ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
    let resolvedMeetingId = cleanMeetingId.isEmpty ? "voice_\(Int64(Date().timeIntervalSince1970))" : cleanMeetingId
    let cleanTitle = (title ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
    let resolvedTitle = cleanTitle.isEmpty ? "本机系统音频采集" : cleanTitle
    let chunkTranscriber = transcriber ?? voiceChunkTranscriber
    let capturedSpeaker = speaker

    activeSpeechTapSession?.finish()
    activeSpeechTapSession = nil
    if chunkTranscriber == nil {
      activeSpeechTapSession = await OnDeviceSpeechTapSession.createAuthorized { [weak self] text, ts in
        Task { @MainActor [weak self] in
          guard let self else { return }
          _ = await self.ingestVoiceTranscript(
            text,
            meetingId: resolvedMeetingId,
            title: resolvedTitle,
            speaker: capturedSpeaker,
            source: "macos_coreaudio_tap",
            timestamp: ts
          )
        }
      }
    }
    let speechSession = activeSpeechTapSession

    voiceCaptureMeetingId = resolvedMeetingId
    voiceCaptureTitle = resolvedTitle
    voiceCapturedChunkCount = 0
    voiceCapturedBytes = 0

    do {
      try await voiceCaptureHook.startCapture(configuration: configuration) { [weak self] chunk in
        onChunk?(chunk)
        speechSession?.append(chunk)
        Task { @MainActor [weak self] in
          guard let self else { return }
          self.voiceCapturedChunkCount += 1
          self.voiceCapturedBytes += chunk.pcmData.count
          if let chunkTranscriber {
            if let text = await chunkTranscriber(chunk)?.trimmingCharacters(in: .whitespacesAndNewlines),
               !text.isEmpty {
              _ = await self.ingestVoiceTranscript(
                text,
                meetingId: resolvedMeetingId,
                title: resolvedTitle,
                speaker: capturedSpeaker,
                source: "macos_coreaudio_tap",
                timestamp: chunk.timestampMs
              )
            }
          }
        }
      }
      voiceCaptureActive = true
      onAudit?("已启动 Core Audio Process Tap 语音采集 (\(resolvedMeetingId))")
      return true
    } catch {
      activeSpeechTapSession?.finish()
      activeSpeechTapSession = nil
      voiceCaptureActive = false
      voiceCaptureMeetingId = nil
      voiceCaptureTitle = nil
      let detail = (error as? LocalizedError)?.errorDescription ?? String(describing: error)
      voiceCaptureError = detail
      onAudit?("启动语音采集失败：\(detail)")
      onToast?("语音采集不可用：\(detail)")
      return false
    }
  }

  public func stopVoiceCapture() async {
    await voiceCaptureHook.stopCapture()
    activeSpeechTapSession?.finish()
    activeSpeechTapSession = nil
    voiceCaptureActive = false
  }

  @discardableResult
  public func ingestVoiceTranscript(
    _ transcript: String,
    meetingId: String? = nil,
    title: String? = nil,
    speaker: String? = nil,
    source: String = "macos_coreaudio_tap",
    timestamp: Int64? = nil
  ) async -> Bool {
    let cleanTranscript = transcript.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !cleanTranscript.isEmpty, transport.isCoreAPIConfigured else { return false }
    let resolvedSource = source.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
      ? "macos_coreaudio_tap"
      : source.trimmingCharacters(in: .whitespacesAndNewlines)
    let ts = timestamp ?? Int64(Date().timeIntervalSince1970 * 1000)
    let cleanMeetingId = (meetingId ?? voiceCaptureMeetingId ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
    let resolvedMeetingId = cleanMeetingId.isEmpty ? "voice_\(ts / 1000)" : cleanMeetingId
    let cleanTitle = (title ?? voiceCaptureTitle ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
    let resolvedTitle = cleanTitle.isEmpty ? "本机系统音频采集" : cleanTitle
    let cleanSpeaker = (speaker ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
    let resolvedSpeaker = cleanSpeaker.isEmpty ? "owner" : cleanSpeaker
    let payload: [String: Any] = [
      "meetingId": resolvedMeetingId,
      "title": resolvedTitle,
      "source": resolvedSource,
      "segments": [[
        "text": cleanTranscript,
        "speaker": resolvedSpeaker,
        "startMs": ts,
      ]],
    ]
    do {
      let data = try await transport.performCoreRequest(method: "POST", segments: ["api", "voice", "ingest"], jsonBody: payload)
      if let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
         let resultObj = obj["result"] as? [String: Any],
         let slug = resultObj["slug"] as? String {
        lastVoiceIngestSummary = slug
      } else {
        lastVoiceIngestSummary = String(cleanTranscript.prefix(60))
      }
      onAudit?("已推送语音转写片段至 Core (/api/voice/ingest, meeting=\(resolvedMeetingId))")
      return true
    } catch {
      onAudit?("语音转写上报失败：\(error.localizedDescription)")
      onToast?("语音转写上报失败：\(error.localizedDescription)")
      return false
    }
  }
}
