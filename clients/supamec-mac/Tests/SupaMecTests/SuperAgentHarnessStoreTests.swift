import Foundation
import Testing
@testable import SupaMecClient
import SupaMecAPI

final class MockSuperAgentCoreProtocol: URLProtocol, @unchecked Sendable {
  struct RecordedCall {
    let method: String
    let path: String
    let headers: [String: String]
    let bodyJSON: [String: Any]?
  }

  private static let lock = NSLock()
  private static var callsByPort: [Int: [RecordedCall]] = [:]
  private static var handlers: [Int: (String, String, [String: Any]?) -> (Int, Any)] = [:]

  static func install(port: Int, handler: @escaping (String, String, [String: Any]?) -> (Int, Any)) {
    lock.withLock {
      callsByPort[port] = []
      handlers[port] = handler
    }
  }

  static func calls(port: Int) -> [RecordedCall] {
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
    let headers = request.allHTTPHeaderFields ?? [:]
    Self.lock.withLock {
      Self.callsByPort[port, default: []].append(
        RecordedCall(method: method, path: url.path, headers: headers, bodyJSON: json)
      )
    }

    let handler = Self.lock.withLock { Self.handlers[port] }
    let (status, payload) = handler?(method, url.path, json) ?? (404, ["error": "not found"])
    let data = (try? JSONSerialization.data(withJSONObject: payload)) ?? Data("{}".utf8)
    let resp = HTTPURLResponse(
      url: url,
      statusCode: status,
      httpVersion: "HTTP/1.1",
      headerFields: ["Content-Type": "application/json"]
    )!
    client?.urlProtocol(self, didReceive: resp, cacheStoragePolicy: .notAllowed)
    client?.urlProtocol(self, didLoad: data)
    client?.urlProtocolDidFinishLoading(self)
  }
}

@MainActor
@Test func harnessSessionAndApprovalLifecycleInvariants() async throws {
  let root = try makeTempSuperDir()
  defer { try? FileManager.default.removeItem(at: root) }

  let store = SuperAgentStore(rootDirectory: root, autoProbe: false, vaultStorage: InMemoryVaultStorage(), demoMode: true)
  let ephSpec = SuperAgentSpec(
    id: "spec_eph_1",
    name: "临时核查",
    kind: .ephemeral,
    summary: "只读",
    defaultRuntimeId: "local:claude",
    iconAsset: "claude",
    enforcement: .hard,
    role: "auditor",
    model: "claude-sonnet",
    sandbox: .readOnly,
    systemPrompt: "Check read-only."
  )
  #expect(store.harness.createSpec(ephSpec))
  store.harness.promoteSpec("spec_eph_1")
  let promoted = try #require(store.harness.specs.first(where: { $0.id == "spec_eph_1" }))
  #expect(promoted.kind == .configured)
  #expect(promoted.sandbox == .workspaceWrite)

  await store.harness.handleHarnessSSEEvent(
    eventName: "approval.required",
    eventId: "ev_1",
    dataString: #"{"runId":"run_a","sessionId":"hs_a","payload":{"approvalId":"appr_1","toolName":"shell","reason":"needs owner"}}"#,
    runId: "run_a"
  )
  #expect(store.harness.pendingApprovals.count == 1)
  #expect(store.harness.pendingApprovals.first?.toolName == "shell")
  await store.harness.handleHarnessSSEEvent(
    eventName: "approval.resolved",
    eventId: "ev_2",
    dataString: #"{"runId":"run_a","sessionId":"hs_a","payload":{"approvalId":"appr_1","toolName":"shell","decision":"approve_once"}}"#,
    runId: "run_a"
  )
  #expect(store.harness.pendingApprovals.isEmpty)
}

@MainActor
@Test func draggedEpisodeParsingRequestDispatchAndLinkedSessionsOrdering() throws {
  #expect(SuperAgentStore.parseDraggedEpisodeId("supamec-episode:ep_123") == "ep_123")
  #expect(SuperAgentStore.parseDraggedEpisodeId("invalid-prefix") == nil)

  let root = try makeTempSuperDir()
  defer { try? FileManager.default.removeItem(at: root) }

  let store = SuperAgentStore(rootDirectory: root, autoProbe: false, vaultStorage: InMemoryVaultStorage(), demoMode: false)
  store.requestDispatch(specId: "missing-spec", episodeId: "ep_linked")
  #expect(store.pendingDispatch == nil)

  store.harness.harnessRuns = [
    HarnessRun(runId: "run_linked", owner: "owner", title: "Linked", goal: "g", state: .running, originStream: "episode", originRef: "ep_linked")
  ]
  store.harness.harnessSessions = [
    HarnessSession(sessionId: "hs_1", runId: "run_linked", runtimeId: "local:codex", model: "gpt-5", role: "reviewer", state: .running),
    HarnessSession(sessionId: "hs_2", runId: "run_other", runtimeId: "local:claude", model: "claude", role: "helper", state: .completed),
  ]
  let linked = store.harness.sessions(forEpisodeId: "ep_linked")
  #expect(linked.map(\.sessionId) == ["hs_1"])
}

@MainActor
@Test func harnessAndMemoryControlsCallCoreLoopbackEndpointsWithoutPopupsOrBareProcess() async throws {
  let root = try makeTempSuperDir()
  defer { try? FileManager.default.removeItem(at: root) }

  let port = 29411
  MockSuperAgentCoreProtocol.install(port: port) { method, path, body in
    if method == "GET" && path == "/api/harness/runs" {
      return (200, [
        "runs": [[
          "runId": "run_synth_1",
          "owner": "owner",
          "title": "Synthetic Review Run",
          "goal": "Audit patch",
          "state": "running",
          "outboxFrozen": false,
          "createdAt": 1700000000000,
          "updatedAt": 1700000001000,
        ]],
        "sessions": [[
          "sessionId": "hs_synth_1",
          "runId": "run_synth_1",
          "runtimeId": "local:claude",
          "model": "aiden/base-model",
          "role": "coordinator",
          "state": "running",
          "createdAt": 1700000000000,
          "updatedAt": 1700000001000,
        ]],
      ])
    }
    if method == "POST" && path == "/api/harness/specs" {
      return (200, [
        "spec": [
          "specId": body?["spec_id"] as? String ?? "spec_mr_rev",
          "name": body?["name"] as? String ?? "mr-reviewer",
          "role": body?["role"] as? String ?? "reviewer",
          "runtimeId": body?["runtime_id"] as? String ?? "local:codex",
          "model": body?["model"] as? String ?? "",
          "sandboxTier": body?["sandbox_tier"] as? String ?? "seatbelt_ro",
          "maxSensitivity": body?["max_sensitivity"] as? String ?? "normal",
          "systemPrompt": body?["system_prompt"] as? String ?? "",
          "tools": body?["tools"] as? [String] ?? [],
        ],
      ])
    }
    if method == "POST" && path == "/api/harness/runs/run_synth_1/agents" {
      return (201, [
        "session": [
          "sessionId": "hs_synth_2",
          "runId": "run_synth_1",
          "agentSpecId": body?["specId"] as? String ?? "spec_mr_rev",
          "runtimeId": body?["runtimeId"] as? String ?? "local:codex",
          "model": body?["model"] as? String ?? "aiden/reviewer",
          "role": "reviewer",
          "state": "running",
          "createdAt": 1700000002000,
          "updatedAt": 1700000002000,
        ],
      ])
    }
    if method == "POST" && path == "/api/harness/sessions/hs_synth_2/steer" {
      return (200, [
        "session": [
          "sessionId": "hs_synth_2",
          "runId": "run_synth_1",
          "runtimeId": "local:codex",
          "model": "aiden/reviewer",
          "role": "reviewer",
          "state": "waiting",
          "createdAt": 1700000002000,
          "updatedAt": 1700000003000,
        ],
      ])
    }
    if method == "POST" && path == "/api/harness/sessions/hs_synth_2/model" {
      return (200, [
        "session": [
          "sessionId": "hs_synth_2",
          "runId": "run_synth_1",
          "runtimeId": "local:codex",
          "model": body?["model"] as? String ?? "aiden/model-v2",
          "role": "reviewer",
          "state": "running",
          "createdAt": 1700000002000,
          "updatedAt": 1700000004000,
        ],
      ])
    }
    if method == "POST" && path == "/api/harness/runs/run_synth_1/stop" {
      return (200, [
        "run": [
          "runId": "run_synth_1",
          "owner": "owner",
          "title": "Synthetic Review Run",
          "state": "stopped",
          "outboxFrozen": true,
          "stoppedAt": 1700000005000,
        ],
      ])
    }
    if method == "POST" && path == "/api/memory/pause" {
      return (200, ["paused": body?["paused"] as? Bool ?? true])
    }
    if method == "POST" && path == "/api/memory/dream" {
      return (200, [
        "dreamRun": [
          "dreamId": "dream_synth_1",
          "triggerKind": body?["trigger_kind"] as? String ?? "manual",
          "status": "committed",
          "pagesUpdated": 3,
          "diffSummary": "+3 pages consolidated",
          "filesChanged": ["work-brain/notes.md"],
          "createdAt": 1700000006000,
        ],
      ])
    }
    if method == "GET" && path == "/api/memory/status" {
      return (200, [
        "paused": true,
        "dreamRuns": [[
          "dreamId": "dream_synth_1",
          "triggerKind": "manual",
          "status": "committed",
          "pagesUpdated": 3,
          "diffSummary": "+3 pages consolidated",
          "filesChanged": ["work-brain/notes.md"],
          "createdAt": 1700000006000,
        ]],
      ])
    }
    if method == "GET" && path == "/api/memory/dream/dream_synth_1/diff" {
      return (200, ["diff": "--- a/notes.md\n+++ b/notes.md\n+Consolidated truth"])
    }
    if method == "POST" && path == "/api/memory/dream/dream_synth_1/revert" {
      return (200, [
        "dreamRun": [
          "dreamId": "dream_synth_1",
          "triggerKind": "manual",
          "status": "manual_reverted",
          "pagesUpdated": 3,
          "diffSummary": "+3 pages consolidated",
          "filesChanged": ["work-brain/notes.md"],
          "revertedAt": 1700000007000,
        ],
      ])
    }
    return (404, ["error": "unexpected \(method) \(path)"])
  }

  let cfg = URLSessionConfiguration.ephemeral
  cfg.protocolClasses = [MockSuperAgentCoreProtocol.self]
  let store = SuperAgentStore(
    rootDirectory: root,
    autoProbe: false,
    vaultStorage: InMemoryVaultStorage(),
    coreBaseURL: URL(string: "http://127.0.0.1:\(port)")!,
    bearerToken: "synthetic-bearer-token",
    urlSessionConfiguration: cfg,
    demoMode: true
  )

  #expect(CoreClient.loopbackOrigin(URL(string: "https://example.com:8766")) == nil)

  await store.harness.refreshHarnessState()
  #expect(store.harness.harnessRuns.count == 1)
  #expect(store.harness.harnessRuns[0].runId == "run_synth_1")
  #expect(store.harness.harnessRuns[0].goal == "Audit patch")
  #expect(store.harness.harnessSessions.count == 1)
  #expect(store.harness.harnessSessions[0].role == "coordinator")

  let addedOk = await store.harness.addAgentToBoard(
    runId: "run_synth_1",
    specId: "spec_mr_rev",
    runtimeId: "local:codex",
    model: "aiden/reviewer",
    prompt: "Verify retry bounds"
  )
  #expect(addedOk)
  let addedSession = try #require(store.harness.harnessSessions.first(where: { $0.sessionId == "hs_synth_2" }))
  #expect(addedSession.agentSpecId == "spec_mr_rev")
  #expect(addedSession.runtimeId == "local:codex")

  let steerOk = await store.harness.steerSession(sessionId: "hs_synth_2", message: "focus on retry bounds", action: "steer")
  #expect(steerOk)
  let steeredSession = try #require(store.harness.harnessSessions.first(where: { $0.sessionId == "hs_synth_2" }))
  #expect(steeredSession.state == .waiting)

  let interruptOk = await store.harness.steerSession(sessionId: "hs_synth_2", message: "Interrupt requested from UI", action: "interrupt")
  #expect(interruptOk)

  let modelOk = await store.harness.switchSessionModel(sessionId: "hs_synth_2", model: "aiden/model-v2")
  #expect(modelOk)
  let modelSession = try #require(store.harness.harnessSessions.first(where: { $0.sessionId == "hs_synth_2" }))
  #expect(modelSession.model == "aiden/model-v2")

  let stopOk = await store.harness.stopHarnessRun(runId: "run_synth_1")
  #expect(stopOk)
  #expect(store.harness.harnessRuns.first?.state == .stopped)
  #expect(store.harness.harnessRuns.first?.outboxFrozen == true)
  #expect(store.harness.harnessSessions.allSatisfy { $0.state == .stopped })

  let pauseOk = await store.memory.setPauseMemory(true, reason: "focus_window")
  #expect(pauseOk)
  #expect(store.memory.profile.pauseMemory == true)
  #expect(!FileManager.default.fileExists(atPath: root.appendingPathComponent("profile.json").path))
  let reloadedPaused = SuperAgentStore(
    rootDirectory: root,
    autoProbe: false,
    vaultStorage: InMemoryVaultStorage(),
    coreBaseURL: URL(string: "http://127.0.0.1:\(port)")!,
    bearerToken: "synthetic-bearer-token",
    urlSessionConfiguration: cfg,
    demoMode: false
  )
  await reloadedPaused.memory.refreshMemoryStatus()
  #expect(reloadedPaused.memory.profile.pauseMemory == true)

  let dreamOk = await store.memory.organizeMemoryNow()
  #expect(dreamOk)
  #expect(store.memory.dreamRuns.first?.dreamId == "dream_synth_1")
  #expect(store.memory.latestDreamBrief?.summaryText.contains("昨晚自动更新了 3 页") == true)

  let diffText = await store.memory.fetchDreamDiff(dreamId: "dream_synth_1")
  #expect(diffText?.contains("+Consolidated truth") == true)

  let revertOk = await store.memory.revertDreamRun(dreamId: "dream_synth_1")
  #expect(revertOk)
  #expect(store.memory.dreamRuns.first?.status == "manual_reverted")

  let calls = MockSuperAgentCoreProtocol.calls(port: port)
  #expect(!calls.contains { $0.path == "/api/harness/specs" && ($0.method == "POST" || $0.method == "PATCH") })
  #expect(store.harness.specs.first(where: { $0.id == "spec_mr_rev" })?.defaultRuntimeId == "bj02:codex")
  let addCall = try #require(calls.first { $0.method == "POST" && $0.path == "/api/harness/runs/run_synth_1/agents" })
  #expect((addCall.bodyJSON?["source"] as? String) == "owner_ui")
  #expect((addCall.bodyJSON?["specId"] as? String) == "spec_mr_rev")
  #expect((addCall.bodyJSON?["runtimeId"] as? String) == "local:codex")
  #expect(addCall.headers["X-MEC-Token"] == "synthetic-bearer-token")

  let steerCalls = calls.filter { $0.method == "POST" && $0.path == "/api/harness/sessions/hs_synth_2/steer" }
  #expect(steerCalls.count == 2)
  #expect((steerCalls[0].bodyJSON?["action"] as? String) == "steer")
  #expect((steerCalls[0].bodyJSON?["message"] as? String) == "focus on retry bounds")
  #expect((steerCalls[1].bodyJSON?["action"] as? String) == "interrupt")
  #expect((steerCalls[1].bodyJSON?["message"] as? String) == "Interrupt requested from UI")

  let modelCall = try #require(calls.first { $0.method == "POST" && $0.path == "/api/harness/sessions/hs_synth_2/model" })
  #expect((modelCall.bodyJSON?["model"] as? String) == "aiden/model-v2")

  let pauseCall = try #require(calls.first { $0.method == "POST" && $0.path == "/api/memory/pause" })
  #expect((pauseCall.bodyJSON?["paused"] as? Bool) == true)
  #expect((pauseCall.bodyJSON?["reason"] as? String) == "focus_window")

  let dreamCall = try #require(calls.first { $0.method == "POST" && $0.path == "/api/memory/dream" })
  #expect((dreamCall.bodyJSON?["trigger_kind"] as? String) == "manual")

  #expect(calls.contains { $0.method == "POST" && $0.path == "/api/memory/dream/dream_synth_1/revert" })
  #expect(calls.contains { $0.method == "GET" && $0.path == "/api/memory/dream/dream_synth_1/diff" })

  let offlineStore = SuperAgentStore(rootDirectory: root, autoProbe: false, vaultStorage: InMemoryVaultStorage(), demoMode: false)
  let launched = await offlineStore.harness.launchRuntimeSession(runtimeId: "local:claude", prompt: "must not spawn bare process")
  #expect(launched == nil)
}

@MainActor
@Test func createSpecAndSaveSpecSyncToCoreSpecsEndpoint() async throws {
  let root = try makeTempSuperDir()
  defer { try? FileManager.default.removeItem(at: root) }

  let port = 29412
  MockSuperAgentCoreProtocol.install(port: port) { method, path, body in
    if (method == "POST" && path == "/api/harness/specs") || (method == "PATCH" && path == "/api/harness/specs/spec_sync_1") {
      return (200, [
        "spec": [
          "specId": body?["spec_id"] as? String ?? "",
          "name": body?["name"] as? String ?? "",
          "role": body?["role"] as? String ?? "",
          "runtimeId": body?["runtime_id"] as? String ?? "",
          "model": body?["model"] as? String ?? "",
          "sandboxTier": body?["sandbox_tier"] as? String ?? "seatbelt_ro",
          "maxSensitivity": body?["max_sensitivity"] as? String ?? "l4",
          "systemPrompt": body?["system_prompt"] as? String ?? "",
          "tools": body?["tools"] as? [String] ?? [],
        ],
      ])
    }
    if method == "GET" && path == "/api/harness/specs" {
      return (200, ["specs": []])
    }
    return (404, ["error": "unexpected \(method) \(path)"])
  }

  let cfg = URLSessionConfiguration.ephemeral
  cfg.protocolClasses = [MockSuperAgentCoreProtocol.self]
  let store = SuperAgentStore(
    rootDirectory: root,
    autoProbe: false,
    vaultStorage: InMemoryVaultStorage(),
    coreBaseURL: URL(string: "http://127.0.0.1:\(port)")!,
    bearerToken: "synthetic-spec-token",
    urlSessionConfiguration: cfg
  )

  let spec = SuperAgentSpec(
    id: "spec_sync_1",
    name: "sync-auditor",
    kind: .configured,
    summary: "Sync test spec",
    defaultRuntimeId: "local:codex",
    iconAsset: "codex",
    enforcement: .hard,
    role: "auditor",
    model: "aiden/model-v1",
    sandbox: .readOnly,
    systemPrompt: "Check invariants.",
    tools: ["search_events"]
  )
  #expect(store.harness.createSpec(spec))

  var updated = spec
  updated.model = "aiden/model-v2"
  updated.sandbox = .workspaceWrite
  updated.systemPrompt = "Check invariants and write patch."
  #expect(store.harness.saveSpec(updated))

  for _ in 0..<25 {
    let syncHits = MockSuperAgentCoreProtocol.calls(port: port).filter {
      ($0.method == "POST" && $0.path == "/api/harness/specs")
        || ($0.method == "PATCH" && $0.path == "/api/harness/specs/spec_sync_1")
    }
    if syncHits.count >= 2 { break }
    try await Task.sleep(nanoseconds: 20_000_000)
  }

  let calls = MockSuperAgentCoreProtocol.calls(port: port)
  let postCall = try #require(calls.first { $0.method == "POST" && $0.path == "/api/harness/specs" })
  let patchCall = try #require(calls.first { $0.method == "PATCH" && $0.path == "/api/harness/specs/spec_sync_1" })
  #expect((postCall.bodyJSON?["spec_id"] as? String) == "spec_sync_1")
  #expect((postCall.bodyJSON?["runtime_id"] as? String) == "local:codex")
  #expect((postCall.bodyJSON?["sandbox_tier"] as? String) == "seatbelt_ro")
  let latest = try #require(patchCall.bodyJSON)
  #expect((latest["model"] as? String) == "aiden/model-v2")
  #expect((latest["sandbox_tier"] as? String) == "seatbelt_rw")
  #expect((latest["system_prompt"] as? String) == "Check invariants and write patch.")
}

@MainActor
@Test func coreAudioProcessTapHookFailsCleanlyWithDiagnosticsWhenUnavailable() async throws {
  let root = try makeTempSuperDir()
  defer { try? FileManager.default.removeItem(at: root) }

  let oldHook = CoreAudioProcessTapHook(
    osVersionProvider: { OperatingSystemVersion(majorVersion: 13, minorVersion: 5, patchVersion: 0) },
    runtimeSymbolCheck: { true }
  )
  let store = SuperAgentStore(rootDirectory: root, autoProbe: false, demoMode: false, voiceCaptureHook: oldHook)
  store.voice.setVoiceCaptureConsent(systemAudioOptIn: true)
  let started = await store.voice.startVoiceCapture()
  #expect(!started)
  #expect(!store.voice.voiceCaptureActive)
  #expect(store.voice.voiceCaptureError?.contains("14.2.0") == true)

  let liveHook = CoreAudioProcessTapHook()
  if liveHook.checkAvailability().isSupported {
    do {
      try await liveHook.startCapture(configuration: ProcessTapConfiguration(targetProcessIDs: [-99999])) { _ in }
      Issue.record("Expected CoreAudioProcessTapHook to reject invalid PID without silent no-op")
    } catch let err as VoiceCaptureHookError {
      #expect(err.errorDescription?.isEmpty == false)
    }
    await liveHook.stopCapture()
  }
}
