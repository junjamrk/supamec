import AppKit
import Testing
import UserNotifications
@testable import SupaMecClient

private final class V4MockCoreProtocol: URLProtocol, @unchecked Sendable {
  struct RecordedCall {
    let method: String
    let path: String
    let query: String?
    let bodyJSON: [String: Any]?
  }

  struct MockReply {
    let status: Int
    let contentType: String
    let body: Data
  }

  private static let lock = NSLock()
  private static var callsByPort: [Int: [RecordedCall]] = [:]
  private static var handlers: [Int: (String, String, String?, [String: Any]?) -> MockReply] = [:]

  static func install(port: Int, handler: @escaping (String, String, String?, [String: Any]?) -> MockReply) {
    lock.withLock {
      callsByPort[port] = []
      handlers[port] = handler
    }
  }

  static func json(_ status: Int, _ obj: Any) -> MockReply {
    let data = (try? JSONSerialization.data(withJSONObject: obj)) ?? Data("{}".utf8)
    return MockReply(status: status, contentType: "application/json", body: data)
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
    Self.lock.withLock {
      Self.callsByPort[port, default: []].append(
        RecordedCall(method: method, path: url.path, query: url.query, bodyJSON: json)
      )
    }
    let handler = Self.lock.withLock { Self.handlers[port] }
    let reply = handler?(method, url.path, url.query, json) ?? Self.json(404, ["error": "not found"])
    let resp = HTTPURLResponse(
      url: url,
      statusCode: reply.status,
      httpVersion: "HTTP/1.1",
      headerFields: ["Content-Type": reply.contentType]
    )!
    client?.urlProtocol(self, didReceive: resp, cacheStoragePolicy: .notAllowed)
    client?.urlProtocol(self, didLoad: reply.body)
    client?.urlProtocolDidFinishLoading(self)
  }
}

private func makeV4TempDir() throws -> URL {
  let url = FileManager.default.temporaryDirectory
    .appendingPathComponent("v4-align-test-\(UUID().uuidString)", isDirectory: true)
  try FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
  return url
}

private func makeMockClient(port: Int) throws -> CoreReadClient {
  let cfg = URLSessionConfiguration.ephemeral
  cfg.protocolClasses = [V4MockCoreProtocol.self]
  return try CoreReadClient(
    baseURL: URL(string: "http://127.0.0.1:\(port)")!,
    token: "v4-test-token",
    configuration: cfg
  )
}

@MainActor
@Test func stateProbePresenceIncludesChargingAcPowerAndNotificationAuthorizationTracker() async throws {
  let trackerAuthorized = NotificationAuthorizationTracker(
    isBundled: { true },
    fetchStatus: { .authorized },
    preferencesEnabled: { true }
  )
  #expect(await trackerAuthorized.refresh() == true)
  #expect(trackerAuthorized.canNotify == true)

  let trackerDisabledByPref = NotificationAuthorizationTracker(
    isBundled: { true },
    fetchStatus: { .authorized },
    preferencesEnabled: { false }
  )
  #expect(await trackerDisabledByPref.refresh() == true)
  #expect(trackerDisabledByPref.canNotify == false)

  let trackerDenied = NotificationAuthorizationTracker(
    isBundled: { true },
    fetchStatus: { .denied },
    preferencesEnabled: { true }
  )
  #expect(await trackerDenied.refresh() == false)
  #expect(trackerDenied.canNotify == false)

  let port = 19981
  var capturedBodies: [[String: Any]] = []
  V4MockCoreProtocol.install(port: port) { _, path, _, json in
    if path == "/api/presence", let json {
      capturedBodies.append(json)
    }
    return V4MockCoreProtocol.json(200, ["ok": true])
  }
  let client = try makeMockClient(port: port)
  let probe = StateProbe(client: client, canNotifyProvider: { trackerAuthorized.canNotify })
  await probe.reportNow()

  let body = try #require(capturedBodies.last)
  #expect((body["canNotify"] as? Bool) == true)
  #expect((body["source"] as? String) == "macos-state-probe")
  #expect(body["updatedAt"] != nil)

  let s1 = PresenceSnapshot(
    idle: 5.0, frontApp: "Xcode", micBusy: false, locked: false, focus: "",
    inMeeting: false, charging: false, onAcPower: false, canNotify: true, updatedAt: 100
  )
  let s2 = PresenceSnapshot(
    idle: 6.0, frontApp: "Xcode", micBusy: false, locked: false, focus: "",
    inMeeting: false, charging: true, onAcPower: true, canNotify: true, updatedAt: 200
  )
  #expect(probe.hasMeaningfulChange(from: s1, to: s2))
}

@MainActor
@Test func agentSpecSaveRoundtripExportImportZeroDiskWritesAndExternalCliClamp() async throws {
  let root = try makeV4TempDir()
  defer { try? FileManager.default.removeItem(at: root) }

  let port = 19982
  let cfg = URLSessionConfiguration.ephemeral
  cfg.protocolClasses = [V4MockCoreProtocol.self]
  let store = SuperAgentStore(
    rootDirectory: root,
    autoProbe: false,
    vaultStorage: InMemoryVaultStorage(),
    coreBaseURL: URL(string: "http://127.0.0.1:\(port)")!,
    bearerToken: "v4-token",
    urlSessionConfiguration: cfg,
    demoMode: false
  )

  var serverSpec: [String: Any] = [
    "specId": "spec_v4_rev",
    "owner": "owner",
    "name": "v4-reviewer",
    "avatar": "shield",
    "description": "Strict code reviewer",
    "role": "reviewer",
    "runtimeId": "local:claude",
    "model": "claude-sonnet-4",
    "effort": "high",
    "egress": ["mode": "allowlist", "allowHosts": ["api.github.com"]],
    "sandboxTier": "seatbelt_ro",
    "maxSensitivity": "normal",
    "systemPrompt": "Inspect diffs cleanly",
    "command": "claude",
    "args": ["--print"],
    "workspaceMode": "worktree",
    "defaultCwd": "/tmp/repo",
    "workspacePermission": "ro",
    "memoryScope": "run",
    "sendMode": "confirm",
    "budget": ["tokens": 50000, "turns": 8, "timeoutMs": 120000],
    "tools": ["read_file", "grep"],
    "toolsDeny": ["bash"],
    "skills": ["retry-check"],
  ]
  var patchAttempt = 0
  V4MockCoreProtocol.install(port: port) { method, path, _, json in
    switch (method, path) {
    case ("GET", "/api/harness/specs"):
      return V4MockCoreProtocol.json(200, ["specs": [serverSpec]])
    case ("PATCH", "/api/harness/specs/spec_v4_rev"):
      patchAttempt += 1
      if patchAttempt == 1 {
        // First PATCH hits 404 to test POST fallback!
        return V4MockCoreProtocol.json(404, ["error": "not found"])
      }
      if let json {
        for (k, v) in json { serverSpec[k] = v }
      }
      return V4MockCoreProtocol.json(200, ["spec": serverSpec])
    case ("POST", "/api/harness/specs"):
      if let json {
        for (k, v) in json { serverSpec[k] = v }
      }
      return V4MockCoreProtocol.json(201, ["spec": serverSpec])
    case ("GET", "/api/harness/specs/spec_v4_rev/export"):
      return V4MockCoreProtocol.json(200, ["markdown": "---\nname: v4-reviewer\n---\nPrompt\n"])
    case ("POST", "/api/harness/specs/import"):
      return V4MockCoreProtocol.json(201, ["spec": serverSpec])
    case ("POST", "/api/harness/runs/run_1/agents"):
      return V4MockCoreProtocol.json(201, ["session": ["sessionId": "hs_override_1", "runId": "run_1", "runtimeId": "local:codex"]])
    default:
      return V4MockCoreProtocol.json(200, ["ok": true])
    }
  }

  let spec = SuperAgentSpec(
    id: "spec_v4_rev",
    name: "v4-reviewer",
    kind: .configured,
    summary: "Strict code reviewer",
    defaultRuntimeId: "local:claude",
    role: "reviewer",
    model: "claude-sonnet-4",
    effort: .high,
    egress: AgentSpecEgress(mode: "allowlist", allowHosts: ["api.github.com"]),
    sandbox: .readOnly,
    maxSensitivity: "l4", // Must be clamped to "normal" for external CLI "local:claude"!
    systemPrompt: "Inspect diffs cleanly",
    command: "claude",
    args: ["--print"],
    workspaceMode: "worktree",
    defaultCwd: "/tmp/repo",
    workspacePermission: "ro",
    memoryScope: "run",
    sendMode: "confirm",
    budget: AgentSpecBudget(tokens: 50000, turns: 8, timeoutMs: 120000),
    tools: ["read_file", "grep"],
    toolsDeny: ["bash"],
    skills: ["retry-check"]
  )
  #expect(spec.maxSensitivity == "normal")
  #expect(SuperAgentSpec.clampedMaxSensitivity("l4", forRuntime: "bj02:codex") == "normal")
  #expect(SuperAgentSpec.clampedMaxSensitivity("l4", forRuntime: "internal:chief") == "l4")

  // First saveSpec (not yet in store.specs) -> POST
  #expect(store.saveSpec(spec))
  // Second saveSpec (already in store.specs) -> PATCH (404 fallback -> POST)
  var edited = spec
  edited.effort = .max
  #expect(store.saveSpec(edited))
  // Third saveSpec -> PATCH (200)
  edited.model = "claude-opus-4"
  #expect(store.saveSpec(edited))

  // Drain queued spec sync tasks by exporting/importing after a brief yield
  for _ in 0..<25 {
    try await Task.sleep(nanoseconds: 20_000_000)
    let calls = V4MockCoreProtocol.calls(port: port)
    if calls.filter({ $0.method == "PATCH" && $0.path == "/api/harness/specs/spec_v4_rev" }).count >= 2 {
      break
    }
  }

  // Zero writes to ~/.superagent/agents/*.md
  #expect(!FileManager.default.fileExists(atPath: root.appendingPathComponent("agents").path))
  #expect(!FileManager.default.fileExists(atPath: root.appendingPathComponent("agents/spec_v4_rev.md").path))

  let exported = await store.exportSpecMarkdown("spec_v4_rev")
  #expect(exported?.contains("v4-reviewer") == true)
  let imported = await store.importSpecMarkdown("---\nname: v4-reviewer\n---\n")
  #expect(imported?.id == "spec_v4_rev")

  // Per-session runtime override in addAgentToBoard must NOT mutate persisted spec or hit /api/harness/specs
  let callsBeforeBoard = V4MockCoreProtocol.calls(port: port).count
  let added = await store.addAgentToBoard(
    runId: "run_1",
    specId: "spec_v4_rev",
    runtimeId: "local:codex",
    prompt: "Check race conditions"
  )
  #expect(added)
  let callsAfterBoard = Array(V4MockCoreProtocol.calls(port: port).dropFirst(callsBeforeBoard))
  #expect(!callsAfterBoard.contains { $0.path.hasPrefix("/api/harness/specs") })
  let addCall = try #require(callsAfterBoard.first { $0.path == "/api/harness/runs/run_1/agents" })
  #expect((addCall.bodyJSON?["runtimeId"] as? String) == "local:codex")
  #expect(store.specs.first(where: { $0.id == "spec_v4_rev" })?.defaultRuntimeId == "local:claude")

  // Verify strict PATCH payload contents
  let patchCalls = V4MockCoreProtocol.calls(port: port).filter { $0.method == "PATCH" && $0.path == "/api/harness/specs/spec_v4_rev" }
  let lastPatch = try #require(patchCalls.last?.bodyJSON)
  #expect((lastPatch["max_sensitivity"] as? String) == "normal")
  #expect((lastPatch["effort"] as? String) == "max")
  #expect((lastPatch["workspace_mode"] as? String) == "worktree")
  #expect((lastPatch["workspace_permission"] as? String) == "ro")
  #expect((lastPatch["memory_scope"] as? String) == "run")
  #expect((lastPatch["send_mode"] as? String) == "confirm")
}

@MainActor
@Test func sseCanonicalEventsAndStructuredTranscriptDecoding() async throws {
  let root = try makeV4TempDir()
  defer { try? FileManager.default.removeItem(at: root) }

  let port = 19983
  let cfg = URLSessionConfiguration.ephemeral
  cfg.protocolClasses = [V4MockCoreProtocol.self]
  let store = SuperAgentStore(
    rootDirectory: root,
    autoProbe: false,
    vaultStorage: InMemoryVaultStorage(),
    coreBaseURL: URL(string: "http://127.0.0.1:\(port)")!,
    bearerToken: "v4-token",
    urlSessionConfiguration: cfg,
    demoMode: false
  )

  V4MockCoreProtocol.install(port: port) { method, path, _, _ in
    if method == "GET" && path == "/api/harness/sessions/hs_stream_1/transcript" {
      return V4MockCoreProtocol.json(200, [
        "session_id": "hs_stream_1",
        "transcript": [
          ["seq": 1, "role": "user", "content": "Review diff"],
          [
            "seq": 2,
            "role": "assistant",
            "content": "Checking file",
            "toolCalls": [["id": "tc_1", "name": "read_file", "arguments": ["path": "a.swift"]]],
          ],
          ["seq": 3, "role": "tool", "toolCallId": "tc_1", "toolName": "read_file", "content": "ok", "isError": false],
        ],
        "checkpoints": [
          ["seq": 3, "summary": "Completed initial review"],
        ],
      ])
    }
    return V4MockCoreProtocol.json(200, ["ok": true])
  }

  store.harnessRuns = [
    HarnessRun(runId: "run_sse_1", title: "SSE Test Run", state: .running),
  ]

  await store.handleHarnessSSEEvent(
    eventName: "session.created",
    eventId: "1",
    dataString: #"{"session":{"sessionId":"hs_stream_1","runId":"run_sse_1","role":"reviewer","state":"running"}}"#,
    runId: "run_sse_1"
  )
  #expect(store.harnessSessions.first?.sessionId == "hs_stream_1")

  await store.handleHarnessSSEEvent(
    eventName: "session.delta",
    eventId: "2",
    dataString: #"{"sessionId":"hs_stream_1","channel":"reasoning","delta":"Thinking step 1. "}"#,
    runId: "run_sse_1"
  )
  await store.handleHarnessSSEEvent(
    eventName: "session.delta",
    eventId: "3",
    dataString: #"{"sessionId":"hs_stream_1","channel":"text","delta":"Hello "}"#,
    runId: "run_sse_1"
  )
  await store.handleHarnessSSEEvent(
    eventName: "session.delta",
    eventId: "4",
    dataString: #"{"sessionId":"hs_stream_1","channel":"text","delta":"World"}"#,
    runId: "run_sse_1"
  )
  #expect(store.sessionReasoningBuffers["hs_stream_1"] == "Thinking step 1. ")
  #expect(store.sessionStreamingBuffers["hs_stream_1"] == "Hello World")

  await store.handleHarnessSSEEvent(
    eventName: "tool.start",
    eventId: "5",
    dataString: #"{"sessionId":"hs_stream_1","toolName":"read_file"}"#,
    runId: "run_sse_1"
  )
  await store.handleHarnessSSEEvent(
    eventName: "tool.end",
    eventId: "6",
    dataString: #"{"sessionId":"hs_stream_1","toolName":"read_file","isError":false}"#,
    runId: "run_sse_1"
  )
  await store.handleHarnessSSEEvent(
    eventName: "board.posted",
    eventId: "7",
    dataString: #"{"message":{"msgId":"msg_b1","runId":"run_sse_1","fromSessionId":"hs_stream_1","topic":"finding","body":"All clear"}}"#,
    runId: "run_sse_1"
  )
  await store.handleHarnessSSEEvent(
    eventName: "task.updated",
    eventId: "8",
    dataString: #"{"task":{"taskId":"task_1","runId":"run_sse_1","title":"Check tests","status":"done"}}"#,
    runId: "run_sse_1"
  )
  await store.handleHarnessSSEEvent(
    eventName: "approval.required",
    eventId: "9",
    dataString: #"{"sessionId":"hs_stream_1","toolName":"git_push","reason":"External side effect"}"#,
    runId: "run_sse_1"
  )
  await store.handleHarnessSSEEvent(
    eventName: "session.state",
    eventId: "10",
    dataString: #"{"sessionId":"hs_stream_1","state":"stopped","summary":"Done"}"#,
    runId: "run_sse_1"
  )
  await store.handleHarnessSSEEvent(
    eventName: "run.state",
    eventId: "11",
    dataString: #"{"runId":"run_sse_1","state":"stopped"}"#,
    runId: "run_sse_1"
  )

  #expect(store.harnessBoardMessages.contains { $0.msgId == "msg_b1" })
  #expect(store.harnessTasks.contains { $0.taskId == "task_1" })
  #expect(store.pendingApprovals.first?.toolName == "git_push")
  #expect(store.harnessSessions.first?.state == .stopped)
  #expect(store.harnessRuns.first?.state == .stopped)
  #expect(store.lastHarnessEventId == "11")

  let formatted = await store.fetchSessionTranscript(sessionId: "hs_stream_1")
  let text = try #require(formatted)
  #expect(text.contains("[USER] Review diff"))
  #expect(text.contains("↳ read_file("))
  #expect(text.contains("[TOOL read_file ✓] ok"))
  #expect(text.contains("[CHECKPOINT #3] Completed initial review"))
  #expect(store.sessionTranscriptItems["hs_stream_1"]?.count == 3)
}

@MainActor
@Test func r7Auto60sVisibleAtInitiativeDialsOpenLoopsMorningNoteAndProposals() async throws {
  let root = try makeV4TempDir()
  defer { try? FileManager.default.removeItem(at: root) }

  let port = 19984
  let client = try makeMockClient(port: port)
  let cfg = URLSessionConfiguration.ephemeral
  cfg.protocolClasses = [V4MockCoreProtocol.self]
  let store = SuperAgentStore(
    rootDirectory: root,
    autoProbe: false,
    vaultStorage: InMemoryVaultStorage(),
    coreBaseURL: URL(string: "http://127.0.0.1:\(port)")!,
    bearerToken: "v4-token",
    urlSessionConfiguration: cfg,
    demoMode: false
  )
  let desk = DeskStore(client: client)

  var currentInitiative = 4
  V4MockCoreProtocol.install(port: port) { method, path, _, json in
    switch (method, path) {
    case ("POST", "/api/outbound/k_fallback/visible"):
      return V4MockCoreProtocol.json(404, ["error": "missing"])
    case ("POST", "/api/intents/k_fallback/visible"):
      return V4MockCoreProtocol.json(200, ["ok": true])
    case ("GET", "/api/policy/dials"):
      return V4MockCoreProtocol.json(200, [
        "resolved": [
          "sendMode": ["value": "auto-60s", "source": "owner", "revision": 2],
          "initiative": ["value": currentInitiative, "source": "channel:feishu", "revision": 3],
          "allowAuto60s": ["value": true, "source": "owner", "revision": 1],
        ],
        "dials": [],
      ])
    case ("DELETE", "/api/policy/dials"):
      currentInitiative = 1
      return V4MockCoreProtocol.json(200, ["ok": true])
    case ("GET", "/api/desk"):
      return V4MockCoreProtocol.json(200, [
        "pending_me": [
          [
            "id": "card_1", "stream": "feishu", "title": "Conv A Item 1", "project": "p1",
            "category": "chat", "priority": "P1", "disposition": "ledger", "state": "pending_me",
            "dueAt": NSNull(), "pendingSince": NSNull(), "freshness": "FRESH", "itemCount": 2,
            "items": [], "entityKey": "ref:feishu/t/conversation/conv_a",
            "sendMode": "auto-60s", "intentKey": "k_auto_1",
          ],
          [
            "id": "card_1_dup", "stream": "feishu", "title": "Conv A Duplicate", "project": "p1",
            "category": "chat", "priority": "P2", "disposition": "ledger", "state": "pending_me",
            "dueAt": NSNull(), "pendingSince": NSNull(), "freshness": "FRESH", "itemCount": 1,
            "items": [], "entityKey": "ref:feishu/t/conversation/conv_a",
          ],
        ],
        "waiting_other": [],
        "brief": [],
        "suppressed_count": 0,
      ])
    case ("GET", "/api/digest/latest"):
      return V4MockCoreProtocol.json(200, [
        "slot": "morning",
        "unified_briefing": [
          "morningNote": [
            "id": "mn_1",
            "dateKey": "2026-12-07",
            "dreamId": "dream_1",
            "title": "晨间 Dream 汇总",
            "summary": "整理了 2 个项目知识页",
            "pagesChanged": ["alpha.md"],
            "status": "pending",
          ],
          "sections": [
            "learning_proposals": [
              [
                "id": "prop_1",
                "kind": "send_mode_promotion",
                "scopeKey": "channel:feishu",
                "title": "升级自动60s",
                "summary": "连续 5 次未修改直接放行",
                "status": "pending",
              ],
            ],
          ],
        ],
      ])
    case ("GET", "/api/proposals"):
      return V4MockCoreProtocol.json(404, ["error": "missing"])
    case ("GET", "/api/learnings"):
      return V4MockCoreProtocol.json(200, [
        "proposals": [
          [
            "id": "prop_1",
            "kind": "send_mode_promotion",
            "scopeKey": "channel:feishu",
            "title": "升级自动60s",
            "summary": "连续 5 次未修改直接放行",
            "status": "pending",
          ],
          [
            "id": "prop_2",
            "kind": "person_merge",
            "scopeKey": "owner",
            "title": "合并联系人",
            "summary": "合并同邮箱别名",
            "status": "pending",
          ],
        ],
      ])
    case ("POST", "/api/memory/dreams/dream_1/keep"):
      return V4MockCoreProtocol.json(200, ["ok": true])
    case ("POST", "/api/proposals/prop_1/action"):
      return V4MockCoreProtocol.json(404, ["error": "missing"])
    case ("POST", "/api/learnings"):
      return V4MockCoreProtocol.json(200, ["ok": true])
    case ("GET", "/api/open-loops"):
      return V4MockCoreProtocol.json(200, [
        "items": [
          ["id": "loop_1", "conversationKey": "conv_a", "title": "Conv A Loop", "state": "open", "itemCount": 2],
        ],
      ])
    default:
      return V4MockCoreProtocol.json(200, ["ok": true])
    }
  }

  // 1) visible_at reporting with /api/intents/:key/visible 404 fallback
  await desk.reportOutboundVisible(idempotencyKey: "k_fallback")
  let visibleCall = try #require(V4MockCoreProtocol.calls(port: port).first { $0.path == "/api/intents/k_fallback/visible" })
  #expect(visibleCall.bodyJSON?["visible_at"] != nil)
  #expect(visibleCall.bodyJSON?["visibleAt"] != nil)

  // 2) Initiative(0..4) + Reset
  await store.fetchPolicyDials(scopeKey: "channel:feishu")
  #expect(store.policyDials?.initiative.value == 4)
  #expect(store.policyDials?.initiative.displayLabel == "主动预调研 (4)")
  #expect(store.policyDials?.initiative.source == "channel:feishu")
  #expect(store.policyDials?.initiative.revision == 3)
  let resetOk = await store.resetPolicyDial(scopeKey: "channel:feishu", field: "initiative")
  #expect(resetOk)
  #expect(store.policyDials?.initiative.value == 1)

  // 3) Desk refresh: 1-conversation 1-live-card, Morning Note Keep, Unified Proposals Confirm
  await desk.refreshSuperAgent()
  #expect(desk.activeOpenLoopCards.count == 1)
  #expect(desk.activeOpenLoopCards.first?.id == "card_1")
  #expect(desk.activeOpenLoopCards.first?.isAuto60sCard == true)
  #expect(desk.openLoops.count == 1)
  #expect(desk.morningNote?.dreamId == "dream_1")
  #expect(desk.proposals.count == 2)
  #expect(desk.proposals[0].kind == .sendModePromotion)
  #expect(desk.proposals[1].kind == .personMerge)

  #expect(await desk.keepMorningNote())
  #expect(desk.morningNote?.status == "kept")

  #expect(await desk.actOnProposal(id: "prop_1", action: "confirm"))
  #expect(desk.proposals.count == 1)
}

@Test func r8CoreAudioProcessTapHookContractWithoutLiveHardware() async throws {
  let oldOSHook = CoreAudioProcessTapHook(
    osVersionProvider: { OperatingSystemVersion(majorVersion: 13, minorVersion: 6, patchVersion: 0) },
    runtimeSymbolCheck: { true }
  )
  let oldAvail = oldOSHook.checkAvailability()
  #expect(!oldAvail.isSupported)
  if case .unsupportedOS(let min, let cur) = oldAvail {
    #expect(min == "14.2.0")
    #expect(cur == "13.6.0")
  } else {
    Issue.record("Expected unsupportedOS")
  }

  let noSymbolsHook = CoreAudioProcessTapHook(
    osVersionProvider: { OperatingSystemVersion(majorVersion: 14, minorVersion: 5, patchVersion: 0) },
    runtimeSymbolCheck: { false }
  )
  #expect(!noSymbolsHook.checkAvailability().isSupported)

  let noop = NoopProcessTapCaptureHook(availability: .available(osVersion: "14.2.0"))
  #expect(noop.checkAvailability().isSupported)
  try await noop.startCapture(configuration: ProcessTapConfiguration(targetProcessIDs: [123])) { _ in }
  await noop.stopCapture()
  #expect(noop.startCount == 1)
  #expect(noop.stopCount == 1)
  #expect(noop.lastConfiguration?.targetProcessIDs == [123])

  do {
    try await noop.startCapture(configuration: ProcessTapConfiguration(sampleRate: 0, channelCount: 1)) { _ in }
    Issue.record("Expected invalidConfiguration error")
  } catch let err as VoiceCaptureHookError {
    if case .invalidConfiguration = err {
      // expected
    } else {
      Issue.record("Unexpected error: \(err)")
    }
  }
}
