import AppKit
import AVFoundation
import Speech
import SupaMecAPI
import SwiftUI
import Testing
@testable import SupaMecClient

private final class AutopilotMockProtocol: URLProtocol, @unchecked Sendable {
  struct Call {
    let method: String
    let path: String
    let body: [String: Any]?
  }

  private static let lock = NSLock()
  private static var callsByPort: [Int: [Call]] = [:]
  private static var handlers: [Int: (String, String, [String: Any]?) -> (Int, Any)] = [:]

  static func install(port: Int, handler: @escaping (String, String, [String: Any]?) -> (Int, Any)) {
    lock.withLock {
      callsByPort[port] = []
      handlers[port] = handler
    }
  }

  static func calls(port: Int) -> [Call] {
    lock.withLock { callsByPort[port] ?? [] }
  }

  override class func canInit(with request: URLRequest) -> Bool { true }
  override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
  override func stopLoading() {}

  override func startLoading() {
    guard let url = request.url, let port = url.port else {
      client?.urlProtocol(self, didFailWithError: URLError(.badURL))
      return
    }
    var rawBody = request.httpBody ?? Data()
    if rawBody.isEmpty, let stream = request.httpBodyStream {
      stream.open()
      defer { stream.close() }
      var buf = [UInt8](repeating: 0, count: 4096)
      while true {
        let n = stream.read(&buf, maxLength: buf.count)
        if n <= 0 { break }
        rawBody.append(contentsOf: buf.prefix(n))
      }
    }
    let json = (try? JSONSerialization.jsonObject(with: rawBody)) as? [String: Any]
    let method = request.httpMethod ?? "GET"
    Self.lock.withLock {
      Self.callsByPort[port, default: []].append(Call(method: method, path: url.path, body: json))
    }
    let handler = Self.lock.withLock { Self.handlers[port] }
    let (status, payload) = handler?(method, url.path, json) ?? (404, ["error": "not found"])
    let data = (try? JSONSerialization.data(withJSONObject: payload)) ?? Data("{}".utf8)
    let resp = HTTPURLResponse(url: url, statusCode: status, httpVersion: "HTTP/1.1", headerFields: ["Content-Type": "application/json"])!
    client?.urlProtocol(self, didReceive: resp, cacheStoragePolicy: .notAllowed)
    client?.urlProtocol(self, didLoad: data)
    client?.urlProtocolDidFinishLoading(self)
  }
}

@MainActor
@Test func dualTrackMeetingAutopilotStreamsChunksAndFinalizesIngest() async throws {
  let root = FileManager.default.temporaryDirectory.appendingPathComponent("aiu-voice-\(UUID().uuidString)", isDirectory: true)
  try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
  defer { try? FileManager.default.removeItem(at: root) }

  let port = 29489
  AutopilotMockProtocol.install(port: port) { method, path, body in
    switch (method, path) {
    case ("POST", "/api/voice/stream"):
      return (200, ["ok": true, "buffered": 1])
    case ("POST", "/api/voice/ingest"):
      return (200, ["result": ["slug": "meetings/mtg_dual_1", "meetingId": body?["meetingId"] ?? "mtg_dual_1"]])
    case ("POST", "/api/presence/window-capture"):
      return (200, ["ok": true])
    case ("PUT", "/api/policy/dials"):
      return (200, ["ok": true])
    case ("GET", "/api/policy/dials"):
      return (200, ["resolved": ["autonomyLevel": ["value": "ask", "source": "override", "revision": 1], "initiative": ["value": 1, "source": "default", "revision": 0]], "dials": []])
    default:
      return (404, ["error": "unexpected \(method) \(path)"])
    }
  }

  let micHook = NoopMicCaptureHook()
  let sysHook = NoopProcessTapCaptureHook()
  let cfg = URLSessionConfiguration.ephemeral
  cfg.protocolClasses = [AutopilotMockProtocol.self]
  let store = SuperAgentStore(
    rootDirectory: root,
    autoProbe: false,
    vaultStorage: InMemoryVaultStorage(),
    coreBaseURL: URL(string: "http://127.0.0.1:\(port)")!,
    bearerToken: "autopilot-token",
    urlSessionConfiguration: cfg,
    demoMode: false,
    voiceCaptureHook: sysHook,
    micCaptureHook: micHook
  )

  // Presence meeting detection + capsule prompt & Observe-Only / Gate-Protected Live switch
  let meetingSnap = PresenceSnapshot(
    idle: 0, frontApp: "Zoom", micBusy: true, locked: false, focus: "", inMeeting: true, canNotify: true, updatedAt: 1000
  )
  store.voice.updatePresenceFromProbe(meetingSnap)
  #expect(store.voice.meetingDetected == true)
  #expect(store.voice.meetingPromptApp == "Zoom")
  #expect(!store.voice.meetingPromptDismissed)
  store.voice.dismissMeetingPrompt()
  #expect(store.voice.meetingPromptDismissed)

  #expect(store.voice.autopilotObserveOnly == true)
  store.voice.setAutopilotObserveOnly(false)
  #expect(store.voice.autopilotObserveOnly == false)

  // Strict opt-in redline: default store rejects meeting autopilot & window capture until explicitly granted
  #expect(store.voice.voiceCaptureConsentPolicy == .strictDefault)
  let deniedStart = await store.voice.startMeetingAutopilot(meetingId: "mtg_denied_1")
  #expect(deniedStart == false)
  #expect(micHook.startCount == 0)
  #expect(sysHook.startCount == 0)

  store.voice.grantMeetingCaptureConsent(mic: true, systemAudio: true)
  let started = await store.voice.startMeetingAutopilot(
    meetingId: "mtg_dual_1",
    title: "Architecture Sync",
    selfSpeaker: "Alice",
    micTranscriber: { chunk in String(data: chunk.pcmData, encoding: .utf8) },
    systemTranscriber: { chunk in
      try? await Task.sleep(nanoseconds: 35_000_000)
      return String(data: chunk.pcmData, encoding: .utf8)
    }
  )
  #expect(started)
  #expect(store.voice.dualTrackAutopilotActive)
  #expect(micHook.startCount == 1)
  #expect(sysHook.startCount == 1)

  micHook.emitChunk(AudioCaptureChunk(pcmData: Data("I will send the PR today.".utf8), timestampMs: 1700000300000))
  sysHook.emitChunk(AudioCaptureChunk(pcmData: Data("Can you share the benchmark?".utf8), timestampMs: 1700000301000))

  // Stop right away to verify stopMeetingAutopilot awaits pending async transcriber flush before /api/voice/ingest!
  let finalized = await store.voice.stopMeetingAutopilot()
  #expect(finalized)
  #expect(!store.voice.dualTrackAutopilotActive)
  #expect(micHook.stopCount == 1)
  #expect(sysHook.stopCount == 1)

  let streamCalls = AutopilotMockProtocol.calls(port: port).filter { $0.path == "/api/voice/stream" }
  #expect(streamCalls.count == 2)
  for call in streamCalls {
    let track = call.body?["track"] as? String
    #expect(track == "self" || track == "remote")
    #expect((call.body?["isFinal"] as? Bool) == false)
    #expect((call.body?["startMs"] as? NSNumber) != nil)
  }
  #expect(streamCalls.contains { ($0.body?["track"] as? String) == "self" && ($0.body?["speakerRole"] as? String) == "self" })
  #expect(streamCalls.contains { ($0.body?["track"] as? String) == "remote" && ($0.body?["speakerRole"] as? String) == "remote" })

  let ingestCall = try #require(AutopilotMockProtocol.calls(port: port).first { $0.path == "/api/voice/ingest" })
  let segs = try #require(ingestCall.body?["segments"] as? [[String: Any]])
  #expect(segs.count == 2)
  #expect(segs.contains { ($0["speakerRole"] as? String) == "self" && ($0["track"] as? String) == "self" })
  #expect(segs.contains { ($0["speakerRole"] as? String) == "remote" && ($0["track"] as? String) == "remote" })

  // On-demand capture_window.request SSE handling passes appName through
  let capLock = NSLock()
  nonisolated(unsafe) var capturedRequestedAppName: String? = nil
  store.voice.configureWindowCaptureProvider { requestId, appName, _, _ in
    capLock.withLock { capturedRequestedAppName = appName }
    return WindowCapturePayload(
      requestId: requestId,
      ok: true,
      appName: appName ?? "Cursor",
      windowTitle: "SuperAgentStore.swift",
      repoPath: "/Users/dev/aiu-spy",
      gitBranch: "main",
      imageBase64: "ZmFrZQ=="
    )
  }
  await store.voice.handleCoreSSEEvent(
    eventName: "capture_window.request",
    eventId: "199",
    dataString: #"{"requestId":"req_win_denied","appName":"Xcode"}"#
  )
  #expect(capLock.withLock { capturedRequestedAppName } == nil)
  let deniedCapCall = try #require(AutopilotMockProtocol.calls(port: port).last { $0.path == "/api/presence/window-capture" })
  #expect((deniedCapCall.body?["requestId"] as? String) == "req_win_denied")
  #expect((deniedCapCall.body?["ok"] as? Bool) == false)
  #expect((deniedCapCall.body?["error"] as? String) == "screen_capture_opt_in_required")

  store.voice.setVoiceCaptureConsent(screenCaptureOptIn: true)
  await store.voice.handleCoreSSEEvent(
    eventName: "capture_window.request",
    eventId: "200",
    dataString: #"{"requestId":"req_win_99","appName":"Xcode","bundleId":"com.apple.dt.Xcode","windowTitle":"SuperAgentStore.swift"}"#
  )
  #expect(capLock.withLock { capturedRequestedAppName } == "Xcode")
  let capCall = try #require(AutopilotMockProtocol.calls(port: port).last { $0.path == "/api/presence/window-capture" })
  #expect((capCall.body?["requestId"] as? String) == "req_win_99")
  #expect((capCall.body?["ok"] as? Bool) == true)
  #expect((capCall.body?["appName"] as? String) == "Xcode")
  #expect((capCall.body?["gitBranch"] as? String) == "main")
}

@Test func multiChannelPCMBufferAndGracefulSpeechAuthorization() async throws {
  // Multi-channel non-interleaved Float32 PCM interleaving check
  let format = try #require(AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: 16_000, channels: 2, interleaved: false))
  let buf = try #require(AVAudioPCMBuffer(pcmFormat: format, frameCapacity: 2))
  buf.frameLength = 2
  let ch = try #require(buf.floatChannelData)
  ch[0][0] = 0.25
  ch[0][1] = 0.50
  ch[1][0] = -0.25
  ch[1][1] = -0.50
  let packed = try #require(AVAudioEngineMicCaptureHook.interleavedFloat32Data(from: buf))
  #expect(packed.count == 4 * MemoryLayout<Float>.size)
  let floats = packed.withUnsafeBytes { Array($0.bindMemory(to: Float.self)) }
  #expect(floats == [0.25, -0.25, 0.50, -0.50])

  // Graceful speech authorization requests when .notDetermined
  let resolved = await OnDeviceSpeechTapSession.requestAuthorizationIfNeeded(
    statusProvider: { .notDetermined },
    usageDescriptionPresent: { true },
    requester: { cb in cb(.authorized) }
  )
  #expect(resolved == .authorized)
}

@MainActor
@Test func policySimulatorAndMeetingAutopilotDockCapsuleWorkCleanly() async throws {
  let root = FileManager.default.temporaryDirectory.appendingPathComponent("supamec-autopilot-\(UUID().uuidString)", isDirectory: true)
  try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
  defer { try? FileManager.default.removeItem(at: root) }

  let port = 29490
  AutopilotMockProtocol.install(port: port) { method, path, body in
    guard method == "POST", path == "/api/policy/simulate" else {
      return (404, ["error": "unexpected"])
    }
    if (body?["mode"] as? String) == "tool" {
      return (200, [
        "mode": "tool",
        "decision": "require_approval",
        "reason": "capture_active_window requires explicit owner approval",
        "matchedRules": ["tool.require_approval"],
        "taintRisk": false,
        "effectiveSensitivity": "normal",
        "egressAllowed": false,
      ])
    }
    return (200, [
      "mode": "outbound",
      "initiativeLevel": 1,
      "configuredLevel": "ask",
      "effectiveLevel": "draft",
      "redlineHits": ["untrusted_payload"],
      "loophole5TrustDowngrade": true,
      "circuitBreakerRemainingQuota": 5,
      "allowedWithoutApproval": false,
      "reason": "Downgraded due to third_party_untrusted tag",
    ])
  }

  let cfg = URLSessionConfiguration.ephemeral
  cfg.protocolClasses = [AutopilotMockProtocol.self]
  let client = try SupaMecAPI.CoreClient(
    baseURL: URL(string: "http://127.0.0.1:\(port)")!,
    token: "sim-token",
    configuration: cfg
  )
  let toolResp = try await client.send(SupaMecAPI.CoreAPI.simulatePolicyDecision(.tool(.init(
    toolName: "capture_active_window",
    args: ["reason": .string("inspect")],
    caller: "owner",
    agentSpecId: "spec_mr_rev",
    sensitivity: .normal,
    approvalGranted: false
  ))))
  if case .tool(let toolSim) = toolResp {
    #expect(toolSim.decision == .requireApproval)
    #expect(toolSim.matchedRules == ["tool.require_approval"])
    #expect(toolSim.effectiveSensitivity == .normal)
    #expect(toolSim.egressAllowed == false)
  } else {
    Issue.record("Expected .tool simulatePolicyDecision response")
  }

  let outResp = try await client.send(SupaMecAPI.CoreAPI.simulatePolicyDecision(.outbound(.init(
    scopeKey: "owner",
    stream: "feishu",
    text: "Draft reply",
    op: "reply",
    audience: "dm",
    trustTags: ["third_party_untrusted"],
    targetKind: "message",
    initiativeOverride: .int(2)
  ))))
  if case .outbound(let outSim) = outResp {
    #expect(outSim.effectiveLevel == .draft)
    #expect(outSim.loophole5TrustDowngrade == true)
    #expect(outSim.redlineHits == ["untrusted_payload"])
    #expect(outSim.allowedWithoutApproval == false)
  } else {
    Issue.record("Expected .outbound simulatePolicyDecision response")
  }
  let outCall = try #require(AutopilotMockProtocol.calls(port: port).last { ($0.body?["mode"] as? String) == "outbound" })
  #expect((outCall.body?["initiativeOverride"] as? Int) == 2)

  let store = SuperAgentStore(
    rootDirectory: root,
    autoProbe: false,
    vaultStorage: InMemoryVaultStorage(),
    coreBaseURL: URL(string: "http://127.0.0.1:\(port)")!,
    bearerToken: "sim-token",
    urlSessionConfiguration: cfg,
    demoMode: false
  )
  store.voice.updatePresenceFromProbe(PresenceSnapshot(
    idle: 0, frontApp: "Zoom", micBusy: true, locked: false, focus: "", inMeeting: true, canNotify: true, updatedAt: 1000
  ))
  let capView = NSHostingView(rootView: MeetingAutopilotDockCapsule(store: store))
  capView.frame = NSRect(x: 0, y: 0, width: 248, height: 96)
  capView.layoutSubtreeIfNeeded()
  #expect(capView.frame.width == 248)
}

@Test func resamplesInterleavedStereo48kHzTo16kHzMonoNonInterleavedAndEnforcesHysteresisAndOptIn() async throws {
  // 1. 48kHz interleaved stereo Float32 PCM (480 frames = 10ms) -> 16kHz mono non-interleaved (~160 frames)
  let inFrames = 480
  var stereo = [Float](repeating: 0, count: inFrames * 2)
  for i in 0..<inFrames {
    stereo[i * 2] = 0.5
    stereo[i * 2 + 1] = -0.1
  }
  let stereoData = stereo.withUnsafeBufferPointer { Data(buffer: $0) }
  let chunk = AudioCaptureChunk(pcmData: stereoData, sampleRate: 48_000, channelCount: 2, timestampMs: 12345)
  let resampled = try #require(OnDeviceSpeechTapSession.resampleTo16kHzMonoNonInterleaved(chunk))
  #expect(resampled.format.sampleRate == 16_000)
  #expect(resampled.format.channelCount == 1)
  #expect(resampled.format.isInterleaved == false)
  #expect(resampled.frameLength >= 140 && resampled.frameLength <= 180)
  let monoPtr = try #require(resampled.floatChannelData?[0])
  let midSample = monoPtr[Int(resampled.frameLength / 2)]
  #expect(abs(midSample - 0.2) < 0.1)

  // 2. inMeeting hysteresis & debounce stability
  let filter = InMeetingHysteresisFilter(enterDebounceMs: 2_000, exitGraceMs: 10_000)
  #expect(filter.update(rawInMeeting: true, micBusy: true, atMs: 1_000) == false)
  #expect(filter.update(rawInMeeting: true, micBusy: true, atMs: 3_000) == true)
  // Brief foreground switch while mic is busy stays in meeting
  #expect(filter.update(rawInMeeting: false, micBusy: true, atMs: 4_000) == true)
  // Grace period holds even after mic momentarily drops
  #expect(filter.update(rawInMeeting: false, micBusy: false, atMs: 8_000) == true)
  // Exits once past exitGraceMs with mic idle
  #expect(filter.update(rawInMeeting: false, micBusy: false, atMs: 14_000) == false)

  // 3. Strict opt-in consent redlines (mic, system audio, screen capture all default false)
  let strict = VoiceCaptureConsentPolicy.strictDefault
  #expect(strict.canCaptureMic == false)
  #expect(strict.canCaptureSystemAudio == false)
  #expect(strict.canCaptureScreen == false)
  let hook = AVAudioEngineMicCaptureHook(
    authStatusProvider: { .authorized },
    consentPolicyProvider: { .strictDefault }
  )
  #expect(hook.checkAvailability() == .unavailable(reason: "Microphone capture is strictly opt-in"))
  await #expect(throws: VoiceCaptureHookError.self) {
    try await hook.startCapture { _ in }
  }

  let tapHook = CoreAudioProcessTapHook(
    osVersionProvider: { OperatingSystemVersion(majorVersion: 14, minorVersion: 5, patchVersion: 0) },
    runtimeSymbolCheck: { true },
    consentPolicyProvider: { .strictDefault }
  )
  #expect(tapHook.checkAvailability() == .unavailable(reason: "System audio capture is strictly opt-in"))
  await #expect(throws: VoiceCaptureHookError.self) {
    try await tapHook.startCapture(configuration: ProcessTapConfiguration()) { _ in }
  }

  let capDenied = await PresenceAndVoiceStore.performOnDemandWindowCapture(
    requestId: "req_strict_1",
    appName: "Xcode",
    bundleId: nil,
    windowTitle: nil,
    consentPolicy: .strictDefault
  )
  #expect(capDenied.ok == false)
  #expect(capDenied.error == "screen_capture_opt_in_required")
}

@MainActor
@Test func presenceAndVoiceStoreStabilizesInMeetingViaHysteresisAndFailsClosedWithoutOptIn() async throws {
  let hysteresis = InMeetingHysteresisFilter(enterDebounceMs: 2_000, exitGraceMs: 10_000)
  let transport = CoreConnection()
  let voiceStore = PresenceAndVoiceStore(
    transport: transport,
    voiceCaptureHook: NoopProcessTapCaptureHook(),
    micCaptureHook: NoopMicCaptureHook(),
    meetingHysteresisFilter: hysteresis,
    subscribeToStateProbe: false
  )
  #expect(voiceStore.voiceCaptureConsentPolicy == .strictDefault)
  #expect(await voiceStore.startVoiceCapture() == false)
  #expect(voiceStore.voiceCaptureError?.contains("opt-in") == true)

  // First raw inMeeting=true at t=1000 is debounced (< 2000ms)
  voiceStore.updatePresenceFromProbe(PresenceSnapshot(
    idle: 0, frontApp: "Zoom", micBusy: true, locked: false, focus: "", inMeeting: true, canNotify: true, updatedAt: 1_000
  ))
  #expect(voiceStore.meetingDetected == false)

  // Sustained inMeeting=true at t=3000 stabilizes to true
  voiceStore.updatePresenceFromProbe(PresenceSnapshot(
    idle: 0, frontApp: "Zoom", micBusy: true, locked: false, focus: "", inMeeting: true, canNotify: true, updatedAt: 3_000
  ))
  #expect(voiceStore.meetingDetected == true)
  #expect(voiceStore.meetingPromptApp == "Zoom")
  voiceStore.dismissMeetingPrompt()
  #expect(voiceStore.meetingPromptDismissed == true)

  // Brief flicker to Xcode (raw inMeeting=false, micBusy=true) does not drop meetingDetected or reset dismissal
  voiceStore.updatePresenceFromProbe(PresenceSnapshot(
    idle: 0, frontApp: "Xcode", micBusy: true, locked: false, focus: "", inMeeting: false, canNotify: true, updatedAt: 5_000
  ))
  #expect(voiceStore.meetingDetected == true)
  #expect(voiceStore.meetingPromptApp == "Zoom")
  #expect(voiceStore.meetingPromptDismissed == true)

  // Past exitGraceMs with micBusy=false exits cleanly
  voiceStore.updatePresenceFromProbe(PresenceSnapshot(
    idle: 0, frontApp: "Xcode", micBusy: false, locked: false, focus: "", inMeeting: false, canNotify: true, updatedAt: 14_000
  ))
  #expect(voiceStore.meetingDetected == false)
  #expect(voiceStore.meetingPromptApp == nil)
}
