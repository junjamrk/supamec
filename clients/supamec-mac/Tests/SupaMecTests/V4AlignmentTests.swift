import AppKit
import Testing
import UserNotifications
@testable import SupaMecClient
import SupaMecAPI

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

private func makeMockClient(port: Int) throws -> CoreClient {
  let cfg = URLSessionConfiguration.ephemeral
  cfg.protocolClasses = [V4MockCoreProtocol.self]
  return try CoreClient(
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
    "egress": ["allowedDomains": ["api.github.com"], "secrets": ["GITHUB_TOKEN"]],
    "sandboxTier": "seatbelt_ro",
    "maxSensitivity": "normal",
    "systemPrompt": "Inspect diffs cleanly",
    "command": "claude",
    "args": ["--print"],
    "workspaceMode": "worktree",
    "defaultCwd": "/tmp/repo",
    "workspacePermission": "read_only",
    "memoryScope": "run",
    "autonomy": "auto_undo",
    "budget": ["maxTokens": 50000, "maxTurns": 8, "timeoutMs": 120000, "maxCostUsd": 1.25],
    "tools": ["read_file", "grep"],
    "toolsDeny": ["bash"],
    "mcpServers": [["name": "github", "transport": "stdio"]],
    "skills": ["retry-check"],
    "dailyCheckins": true,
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
    egress: AgentSpecEgress(allowedDomains: ["api.github.com"], secrets: ["GITHUB_TOKEN"]),
    sandbox: .readOnly,
    maxSensitivity: "l4", // Must be clamped to "normal" for external CLI "local:claude"!
    systemPrompt: "Inspect diffs cleanly",
    command: "claude",
    args: ["--print"],
    workspaceMode: "worktree",
    defaultCwd: "/tmp/repo",
    workspacePermission: "read_only",
    memoryScope: "run",
    autonomy: "auto_undo",
    budget: AgentSpecBudget(maxTokens: 50000, maxTurns: 8, timeoutMs: 120000, maxCostUsd: 1.25),
    tools: ["read_file", "grep"],
    toolsDeny: ["bash"],
    mcpServers: [.object(["name": .string("github"), "transport": .string("stdio")])],
    skills: ["retry-check"],
    dailyCheckins: true
  )
  #expect(spec.maxSensitivity == "normal")
  #expect(SuperAgentSpec.clampedMaxSensitivity("l4", forRuntime: "bj02:codex") == "normal")
  #expect(SuperAgentSpec.clampedMaxSensitivity("sensitive", forRuntime: "internal:chief") == "normal")
  #expect(SuperAgentSpec.clampedMaxSensitivity("l4", forRuntime: "internal:chief") == "l4")
  #expect(SuperAgentSpec.clampedMaxSensitivity("unknown", forRuntime: "internal:chief") == "unknown")
  #expect(SuperAgentSpec.normalizedWorkspaceMode("isolated") == "worktree")
  #expect(SuperAgentSpec.normalizedAutonomy("confirm") == "ask")
  #expect(SuperAgentSpec.normalizedAutonomy("never") == "observe")
  #expect(SuperAgentSpec.normalizedAutonomy("auto_60s") == "auto_undo")
  #expect(SuperAgentSpec.normalizedAutonomy("silent_auto") == "silent_auto")

  // First saveSpec (not yet in store.harness.specs) -> POST
  #expect(store.harness.saveSpec(spec))
  // Second saveSpec (already in store.harness.specs) -> PATCH (404 fallback -> POST)
  var edited = spec
  edited.effort = .max
  #expect(store.harness.saveSpec(edited))
  // Third saveSpec -> PATCH (200)
  edited.model = "claude-opus-4"
  #expect(store.harness.saveSpec(edited))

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

  let exported = await store.harness.exportSpecMarkdown("spec_v4_rev")
  #expect(exported?.contains("v4-reviewer") == true)
  let imported = await store.harness.importSpecMarkdown("---\nname: v4-reviewer\n---\n")
  #expect(imported?.id == "spec_v4_rev")

  // Per-session runtime override in addAgentToBoard must NOT mutate persisted spec or hit /api/harness/specs
  let callsBeforeBoard = V4MockCoreProtocol.calls(port: port).count
  let added = await store.harness.addAgentToBoard(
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
  #expect(store.harness.specs.first(where: { $0.id == "spec_v4_rev" })?.defaultRuntimeId == "local:claude")

  // Verify strict PATCH payload contents matching Core agentSpecHttpPatchSchema
  let patchCalls = V4MockCoreProtocol.calls(port: port).filter { $0.method == "PATCH" && $0.path == "/api/harness/specs/spec_v4_rev" }
  let lastPatch = try #require(patchCalls.last?.bodyJSON)
  #expect((lastPatch["max_sensitivity"] as? String) == "normal")
  #expect((lastPatch["effort"] as? String) == "max")
  #expect((lastPatch["workspace_mode"] as? String) == "worktree")
  #expect((lastPatch["workspace_permission"] as? String) == "read_only")
  #expect((lastPatch["memory_scope"] as? String) == "run")
  #expect((lastPatch["autonomy"] as? String) == "auto_undo")
  #expect(lastPatch["send_mode"] == nil)
  #expect((lastPatch["daily_checkins"] as? Bool) == true)
  let egressJSON = try #require(lastPatch["egress"] as? [String: Any])
  #expect((egressJSON["allowedDomains"] as? [String]) == ["api.github.com"])
  #expect((egressJSON["secrets"] as? [String]) == ["GITHUB_TOKEN"])
  let budgetJSON = try #require(lastPatch["budget"] as? [String: Any])
  #expect((budgetJSON["maxTokens"] as? Int) == 50000)
  #expect((budgetJSON["maxTurns"] as? Int) == 8)
  #expect((budgetJSON["timeoutMs"] as? Int) == 120000)
  let mcpArr = try #require(lastPatch["mcp_servers"] as? [[String: Any]])
  #expect(mcpArr.count == 1)

  // Verify GET /api/harness/specs decoded array mcpServers & Bool dailyCheckins cleanly
  let decodedSpec = try #require(store.harness.specs.first(where: { $0.id == "spec_v4_rev" }))
  #expect(decodedSpec.dailyCheckins == true)
  #expect(decodedSpec.mcpServers.count == 1)
  #expect(decodedSpec.egress?.allowedDomains == ["api.github.com"])
  #expect(decodedSpec.egress?.secrets == ["GITHUB_TOKEN"])
  #expect(decodedSpec.budget?.maxTokens == 50000)
  #expect(decodedSpec.budget?.maxTurns == 8)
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

  store.harness.harnessRuns = [
    HarnessRun(runId: "run_sse_1", title: "SSE Test Run", state: .running),
  ]

  await store.harness.handleHarnessSSEEvent(
    eventName: "session.created",
    eventId: "1",
    dataString: #"{"session":{"sessionId":"hs_stream_1","runId":"run_sse_1","role":"reviewer","state":"running"}}"#,
    runId: "run_sse_1"
  )
  #expect(store.harness.harnessSessions.first?.sessionId == "hs_stream_1")

  await store.harness.handleHarnessSSEEvent(
    eventName: "session.delta",
    eventId: "2",
    dataString: #"{"sessionId":"hs_stream_1","channel":"reasoning","delta":"Thinking step 1. "}"#,
    runId: "run_sse_1"
  )
  await store.harness.handleHarnessSSEEvent(
    eventName: "session.delta",
    eventId: "3",
    dataString: #"{"sessionId":"hs_stream_1","channel":"text","delta":"Hello "}"#,
    runId: "run_sse_1"
  )
  await store.harness.handleHarnessSSEEvent(
    eventName: "session.delta",
    eventId: "4",
    dataString: #"{"sessionId":"hs_stream_1","channel":"text","delta":"World"}"#,
    runId: "run_sse_1"
  )
  #expect(store.harness.sessionReasoningBuffers["hs_stream_1"] == "Thinking step 1. ")
  #expect(store.harness.sessionStreamingBuffers["hs_stream_1"] == "Hello World")

  await store.harness.handleHarnessSSEEvent(
    eventName: "tool.start",
    eventId: "5",
    dataString: #"{"sessionId":"hs_stream_1","toolName":"read_file"}"#,
    runId: "run_sse_1"
  )
  await store.harness.handleHarnessSSEEvent(
    eventName: "tool.end",
    eventId: "6",
    dataString: #"{"sessionId":"hs_stream_1","toolName":"read_file","isError":false}"#,
    runId: "run_sse_1"
  )
  await store.harness.handleHarnessSSEEvent(
    eventName: "board.posted",
    eventId: "7",
    dataString: #"{"message":{"msgId":"msg_b1","runId":"run_sse_1","fromSessionId":"hs_stream_1","topic":"finding","body":"All clear"}}"#,
    runId: "run_sse_1"
  )
  await store.harness.handleHarnessSSEEvent(
    eventName: "task.updated",
    eventId: "8",
    dataString: #"{"task":{"taskId":"task_1","runId":"run_sse_1","title":"Check tests","status":"done"}}"#,
    runId: "run_sse_1"
  )
  await store.harness.handleHarnessSSEEvent(
    eventName: "approval.required",
    eventId: "9",
    dataString: #"{"sessionId":"hs_stream_1","toolName":"git_push","reason":"External side effect"}"#,
    runId: "run_sse_1"
  )
  await store.harness.handleHarnessSSEEvent(
    eventName: "session.state",
    eventId: "10",
    dataString: #"{"sessionId":"hs_stream_1","state":"completed","summary":"Done"}"#,
    runId: "run_sse_1"
  )
  #expect(store.harness.harnessSessions.first?.state == .completed)
  #expect(store.harness.harnessSessions.first?.state.isTerminal == true)

  // Verify HarnessSessionState decoding for queued, failed, killed without misclassifying as .running
  let decoder = JSONDecoder()
  for (raw, expected): (String, HarnessSessionState) in [
    ("queued", .queued),
    ("completed", .completed),
    ("failed", .failed),
    ("killed", .killed),
    ("stopped", .stopped),
  ] {
    let json = #"{"sessionId":"hs_\#(raw)","runId":"run_sse_1","state":"\#(raw)"}"#
    let decoded = try decoder.decode(SupaMecClient.HarnessSession.self, from: Data(json.utf8))
    #expect(decoded.state == expected)
    #expect(decoded.state != .running)
  }

  await store.harness.handleHarnessSSEEvent(
    eventName: "run.state",
    eventId: "11",
    dataString: #"{"runId":"run_sse_1","state":"stopped"}"#,
    runId: "run_sse_1"
  )

  #expect(store.harness.harnessBoardMessages.contains { $0.msgId == "msg_b1" })
  #expect(store.harness.harnessTasks.contains { $0.taskId == "task_1" })
  #expect(store.harness.pendingApprovals.first?.toolName == "git_push")
  #expect(store.harness.harnessRuns.first?.state == .stopped)
  #expect(store.harness.lastHarnessEventId == "11")

  let formatted = await store.harness.fetchSessionTranscript(sessionId: "hs_stream_1")
  let text = try #require(formatted)
  #expect(text.contains("[USER] Review diff"))
  #expect(text.contains("↳ read_file("))
  #expect(text.contains("[TOOL read_file ✓] ok"))
  #expect(text.contains("[CHECKPOINT #3] Completed initial review"))
  #expect(store.harness.sessionTranscriptItems["hs_stream_1"]?.count == 3)
}

@MainActor
@Test func r7AutoUndoVisibleAtInitiativeDialsOpenLoopsMorningNoteAndProposals() async throws {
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
          "autonomyLevel": ["value": "auto_undo", "source": "owner", "revision": 2],
          "initiative": ["value": currentInitiative, "source": "channel:feishu", "revision": 3],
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
            "autonomy": "auto_undo", "intentKey": "k_auto_1",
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
                "kind": "initiative_demotion",
                "scopeKey": "channel:feishu",
                "title": "降级主动性",
                "summary": "连续 3 次明确拒绝",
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
            "kind": "initiative_demotion",
            "scopeKey": "channel:feishu",
            "title": "降级主动性",
            "summary": "连续 3 次明确拒绝",
            "status": "pending",
          ],
          [
            "id": "prop_2",
            "kind": "skill_promote",
            "scopeKey": "skill:weekly-report",
            "title": "升级技能",
            "summary": "周报技能连续通过回放",
            "status": "pending",
          ],
        ],
      ])
    case ("POST", "/api/memory/dream/dream_1/keep"):
      return V4MockCoreProtocol.json(200, ["dream_id": "dream_1", "decision": "keep", "status": "committed"])
    case ("POST", "/api/proposals/prop_1/confirm"):
      return V4MockCoreProtocol.json(200, ["proposal": ["proposalId": "prop_1", "status": "accepted"]])
    case ("POST", "/api/proposals/prop_2/dismiss"):
      return V4MockCoreProtocol.json(200, ["proposal": ["proposalId": "prop_2", "status": "dismissed"]])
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
  await store.policy.fetchPolicyDials(scopeKey: "channel:feishu")
  #expect(store.policy.policyDials?.initiative.value == 4)
  #expect(store.policy.policyDials?.initiative.displayLabel == "主动预调研 (4)")
  #expect(store.policy.policyDials?.initiative.source == "channel:feishu")
  #expect(store.policy.policyDials?.initiative.revision == 3)
  let resetOk = await store.policy.resetPolicyDial(scopeKey: "channel:feishu", field: "initiative")
  #expect(resetOk)
  #expect(store.policy.policyDials?.initiative.value == 1)

  // 3) Desk refresh: 1-conversation 1-live-card, Morning Note Keep, Unified Proposals Confirm
  await desk.refreshSuperAgent()
  #expect(desk.activeOpenLoopCards.count == 1)
  #expect(desk.activeOpenLoopCards.first?.id == "card_1")
  #expect(desk.activeOpenLoopCards.first?.isAutoUndoCard == true)
  #expect(desk.openLoops.count == 1)
  #expect(desk.morningNote?.dreamId == "dream_1")
  #expect(desk.proposals.count == 2)
  #expect(desk.proposals[0].kind == .initiativeDemotion)
  #expect(desk.proposals[1].kind == .skillPromote)

  #expect(await desk.keepMorningNote())
  #expect(desk.morningNote?.status == "kept")
  #expect(V4MockCoreProtocol.calls(port: port).contains { $0.method == "POST" && $0.path == "/api/memory/dream/dream_1/keep" })

  #expect(await desk.actOnProposal(id: "prop_1", action: "confirm"))
  #expect(desk.proposals.count == 1)
  #expect(V4MockCoreProtocol.calls(port: port).contains { $0.method == "POST" && $0.path == "/api/proposals/prop_1/confirm" })
  #expect(await desk.actOnProposal(id: "prop_2", action: "dismiss"))
  #expect(desk.proposals.isEmpty)
  #expect(V4MockCoreProtocol.calls(port: port).contains { $0.method == "POST" && $0.path == "/api/proposals/prop_2/dismiss" })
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

@MainActor
@Test func runtimeProbeDictionaryAndHarnessSseEnvelopeSessionDelta() async throws {
  let root = try makeV4TempDir()
  defer { try? FileManager.default.removeItem(at: root) }

  let port = 19985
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
    switch (method, path) {
    case ("GET", "/api/status"):
      return V4MockCoreProtocol.json(200, ["ok": true, "hosts": [], "connectors": []])
    case ("GET", "/api/runtimes/probe"):
      return V4MockCoreProtocol.json(200, [
        "runtimes": [
          "local:claude": [
            "available": true,
            "version": "1.2.3",
            "binaryPath": "/usr/local/bin/claude",
            "capabilities": ["supportsLiveSteer": true],
          ],
          "bj02:codex": [
            "available": false,
            "hint": "ssh offline",
          ],
        ],
      ])
    default:
      return V4MockCoreProtocol.json(200, ["ok": true])
    }
  }

  await store.policy.refreshCoreStatus()
  await store.harness.refreshRuntimesFromCore()
  #expect(store.harness.runtimes.count == 2)
  let claudeRt = try #require(store.harness.runtimes.first(where: { $0.id == "local:claude" }))
  #expect(claudeRt.hostId == "local")
  #expect(claudeRt.preset == .claude)
  #expect(claudeRt.detectedOnDisk == true)
  #expect(claudeRt.auth == .ok)
  #expect(claudeRt.version == "1.2.3")
  #expect(claudeRt.binaryPath == "/usr/local/bin/claude")

  let codexRt = try #require(store.harness.runtimes.first(where: { $0.id == "bj02:codex" }))
  #expect(codexRt.hostId == "bj02")
  #expect(codexRt.preset == .codex)
  #expect(codexRt.detectedOnDisk == false)
  #expect(codexRt.auth == .offline)
  #expect(codexRt.authHint == "ssh offline")

  store.harness.harnessSessions = [
    HarnessSession(sessionId: "hs_probe_1", runId: "run_probe_1", state: .running),
  ]
  await store.harness.handleHarnessSSEEvent(
    eventName: "progress",
    eventId: "20",
    dataString: #"{"event":"session.delta","runId":"run_probe_1","sessionId":"hs_probe_1","ts":1700000000,"payload":{"channel":"text","text":"Streamed "}}"#,
    runId: "run_probe_1"
  )
  await store.harness.handleHarnessSSEEvent(
    eventName: "progress",
    eventId: "21",
    dataString: #"{"event":"session.delta","runId":"run_probe_1","sessionId":"hs_probe_1","ts":1700000001,"payload":{"channel":"reasoning","delta":"Thought"}}"#,
    runId: "run_probe_1"
  )
  await store.harness.handleHarnessSSEEvent(
    eventName: "progress",
    eventId: "22",
    dataString: #"{"event":"session.state","runId":"run_probe_1","sessionId":"hs_probe_1","ts":1700000002,"payload":{"state":"completed","summary":"Finished"}}"#,
    runId: "run_probe_1"
  )
  #expect(store.harness.sessionStreamingBuffers["hs_probe_1"] == "Streamed ")
  #expect(store.harness.sessionReasoningBuffers["hs_probe_1"] == "Thought")
  #expect(store.harness.harnessSessions.first?.state == .completed)
}

@MainActor
@Test func m8RoutineStrictSchemaIntentCancelMcpCrudApprovalsAndProactiveTurn() async throws {
  let port = 19986
  let context = try SessionFixtures.context(port: port, using: V4MockCoreProtocol.self)
  let store = context.store
  let desk = context.desk

  var mcpList: [[String: Any]] = [
    ["id": "github", "transport": "stdio", "command": "npx", "args": ["-y", "server-github"], "enabled": true, "connected": true, "toolCount": 4, "sensitivityCeiling": "normal", "requiresApproval": true],
  ]
  let run: [String: Any] = [
    "runId": "run_m8", "owner": "fixture", "title": "Review", "goal": "Review changes",
    "state": "running", "maxDepth": 1, "maxChildren": 2, "outboxFrozen": false,
    "budgetTokens": 256, "usedTokens": 0, "createdAt": 1, "updatedAt": 2,
  ]
  let session: [String: Any] = [
    "sessionId": "hs_m8", "runId": "run_m8", "agentSpecId": "spec_mr_rev", "kind": "worker",
    "depth": 0, "runtimeId": "local:fixture", "model": "fixture", "providerCeiling": "normal",
    "role": "reviewer", "workspaceMode": "inherit", "cwd": "/fixture", "sandboxTier": "seatbelt_ro",
    "bootEpoch": "fixture", "taintTags": [], "maxSensitivity": "normal", "autonomy": "ask",
    "budgetTokens": 256, "usedTokens": 0, "state": "waiting", "createdAt": 1, "updatedAt": 2,
  ]
  var approvalsList: [[String: Any]] = ["git_push", "read_doc"].enumerated().map { index, tool in
    ["approvalId": "appr_m8_\(index + 1)", "runId": "run_m8", "sessionId": "hs_m8", "owner": "fixture",
     "toolName": tool, "reason": "Requires owner approval", "args": [:], "source": "acp",
     "status": "pending", "createdAt": index + 1]
  }

  V4MockCoreProtocol.install(port: port) { method, path, _, json in
    switch (method, path) {
    case ("POST", "/api/routines"):
      return V4MockCoreProtocol.json(200, [
        "routine": [
          "routineId": "rt_m8_1",
          "title": json?["title"] as? String ?? "Daily Check",
          "kind": json?["kind"] as? String ?? "cron",
          "scheduleExpr": json?["scheduleExpr"] as? String ?? "0 9 * * 1-5",
          "agentSpecId": json?["agentSpecId"] as? String ?? "spec_mr_rev",
          "state": "active",
          "match": ["prompt": json?["prompt"] as? String ?? ""],
        ],
      ])
    case ("GET", "/api/routines"):
      return V4MockCoreProtocol.json(200, [
        "items": [[
          "routineId": "rt_m8_1",
          "title": "Morning PR Summary",
          "kind": "cron",
          "scheduleExpr": "0 9 * * 1-5",
          "agentSpecId": "spec_mr_rev",
          "state": "active",
          "match": ["prompt": "Summarize open PRs"],
        ]],
      ])
    case ("POST", "/api/intents/ik_cancel_1/cancel"):
      return V4MockCoreProtocol.json(200, [
        "intent": ["idempotencyKey": "ik_cancel_1", "state": "rejected"],
        "state": "rejected",
      ])
    case ("POST", "/api/intents/ik_cancel_fail/cancel"):
      return V4MockCoreProtocol.json(409, ["error": "already sent"])
    case ("GET", "/api/mcp/servers"):
      return V4MockCoreProtocol.json(200, ["servers": mcpList])
    case ("POST", "/api/mcp/servers"):
      if let id = json?["id"] as? String {
        mcpList.removeAll { ($0["id"] as? String) == id }
        mcpList.append([
          "id": id,
          "transport": json?["transport"] as? String ?? "streamable-http",
          "url": json?["url"] as? String ?? "",
          "enabled": true,
          "connected": true,
          "toolCount": 2,
          "sensitivityCeiling": json?["sensitivityCeiling"] as? String ?? "normal",
          "requiresApproval": json?["requiresApproval"] as? Bool ?? true,
        ])
      }
      return V4MockCoreProtocol.json(200, ["ok": true])
    case ("DELETE", "/api/mcp/servers/lark-docs"):
      mcpList.removeAll { ($0["id"] as? String) == "lark-docs" }
      return V4MockCoreProtocol.json(200, ["deleted": true])
    case ("GET", "/api/sessions"):
      return V4MockCoreProtocol.json(200, ["sessions": [SessionFixtures.chief]])
    case ("GET", "/api/harness/runs/run_m8"):
      return V4MockCoreProtocol.json(200, [
        "run": run, "sessions": [session], "board_messages": [], "shared_tasks": [], "tasks": [],
      ])
    case ("GET", "/api/harness/approvals"):
      return V4MockCoreProtocol.json(200, ["approvals": approvalsList])
    case ("POST", "/api/harness/approvals/appr_m8_1/resolve"),
         ("POST", "/api/harness/approvals/appr_m8_2/resolve"):
      let once = path.hasSuffix("/appr_m8_1/resolve")
      let id = once ? "appr_m8_1" : "appr_m8_2"
      approvalsList.removeAll { ($0["approvalId"] as? String) == id }
      return V4MockCoreProtocol.json(200, [
        "approvalId": id, "decision": once ? "approve_once" : "always_allow_rule",
        "approved": true, "session": session,
      ])
    case ("POST", "/api/voice/ingest"):
      return V4MockCoreProtocol.json(200, ["result": ["slug": "voice-2026-12-07"]])
    case ("GET", "/api/events"):
      let sse = [
        "id: 101",
        "event: chief.proactive_turn",
        #"data: {"sessionId":"cs_1","runId":"run_m8","owner":"fixture","answer":"SSE /api/events 主动提醒：MR!18 需要复核。","wakeups":1}"#,
        "",
        "id: 102",
        "event: harness.event",
        #"data: {"seq":1,"runId":"run_m8","sessionId":"hs_m8","kind":"approval.required","taintTags":[],"payload":{"approvalId":"appr_sse_1","toolName":"shell","reason":"Need test approval"},"artifactSha256":null,"createdAt":1700000123000}"#,
        "",
        "id: 103",
        "event: harness.event",
        #"data: {"seq":2,"runId":"run_m8","sessionId":"hs_m8","kind":"approval.resolved","taintTags":[],"payload":{"approvalId":"appr_sse_1","toolName":"shell","decision":"approve_once"},"artifactSha256":null,"createdAt":1700000124000}"#,
        "",
      ].joined(separator: "\n")
      return V4MockCoreProtocol.MockReply(status: 200, contentType: "text/event-stream", body: Data(sse.utf8))
    default:
      return V4MockCoreProtocol.json(200, ["ok": true])
    }
  }

  // 1) createRoutineAsync uses strict schema { title, kind, scheduleExpr, prompt, agentSpecId }
  store.harness.specs = [
    SuperAgentSpec(id: "spec_mr_rev", name: "mr-reviewer", defaultRuntimeId: "local:claude", role: "reviewer"),
  ]
  let routineOk = await store.harness.createRoutineAsync(
    name: "Morning PR Summary",
    triggerKind: .schedule,
    triggerLabel: "0 9 * * 1-5",
    runtimeId: "local:claude",
    instruction: "Summarize open PRs"
  )
  #expect(routineOk)
  let routineCall = try #require(V4MockCoreProtocol.calls(port: port).first { $0.method == "POST" && $0.path == "/api/routines" })
  let routineBody = try #require(routineCall.bodyJSON)
  #expect((routineBody["title"] as? String) == "Morning PR Summary")
  #expect((routineBody["kind"] as? String) == "cron")
  #expect((routineBody["scheduleExpr"] as? String) == "0 9 * * 1-5")
  #expect((routineBody["prompt"] as? String) == "Summarize open PRs")
  #expect((routineBody["agentSpecId"] as? String) == "spec_mr_rev")
  #expect(routineBody["name"] == nil)
  #expect(routineBody["triggerKind"] == nil)
  #expect(routineBody["instruction"] == nil)
  #expect(store.harness.routines.first?.name == "Morning PR Summary")
  #expect(store.harness.routines.first?.triggerLabel == "0 9 * * 1-5")

  // 2) presentOutboundUndoToast cancel -> POST /api/intents/:key/cancel
  desk.presentOutboundUndoToast(idempotencyKey: "ik_cancel_1", text: "Auto-60s")
  desk.cancelUndo(runCancel: true)
  for _ in 0..<25 {
    if V4MockCoreProtocol.calls(port: port).contains(where: { $0.path == "/api/intents/ik_cancel_1/cancel" }) { break }
    try await Task.sleep(nanoseconds: 20_000_000)
  }
  #expect(V4MockCoreProtocol.calls(port: port).contains { $0.method == "POST" && $0.path == "/api/intents/ik_cancel_1/cancel" })
  #expect(await desk.cancelOutboundIntent(idempotencyKey: "ik_cancel_fail") == false)
  #expect(desk.errorMessage?.isEmpty == false)

  // 3) MCP Servers CRUD
  await store.policy.fetchMcpServersFromCore()
  #expect(store.policy.mcpServers.map(\.id) == ["github"])
  #expect(await store.policy.upsertMcpServer(
    id: "lark-docs",
    transport: "streamable-http",
    sensitivityCeiling: "normal",
    requiresApproval: true,
    url: "https://mcp.internal.example/lark",
    bearerToken: "tok_secret"
  ))
  #expect(store.policy.mcpServers.contains { $0.id == "lark-docs" })
  #expect(await store.policy.deleteMcpServer(id: "lark-docs"))
  #expect(!store.policy.mcpServers.contains { $0.id == "lark-docs" })

  await context.refresh()
  let scope = NativeHarnessScope(context: context, connection: SessionConnection(context, owner: "fixture"),
                                 target: .chief("chief"))
  await store.harness.fetchPendingApprovalsFromCore()
  #expect(store.harness.pendingApprovals.count == 2)
  let review = try await scope.load()
  let once = try #require(review.approvals.first { $0.item.approvalId == "appr_m8_1" })
  let always = try #require(review.approvals.first { $0.item.approvalId == "appr_m8_2" })
  let action = NativeHarnessReview.Action.resolve(once, .init(decision: .approveOnce))
  desk.privacyMasked = true
  await #expect(throws: CoreError.identityChanged) { try await scope.perform(action) }
  #expect(!V4MockCoreProtocol.calls(port: port).contains { $0.path.hasSuffix("/resolve") })
  desk.privacyMasked = false
  let firstResult = try await scope.perform(action)
  #expect(firstResult == "rtui_approved_once")
  #expect(store.harness.pendingApprovals.map(\.id) == ["appr_m8_2"])
  let secondResult = try await scope.perform(.resolve(always, .init(decision: .alwaysAllowRule, reason: "owner_rule")))
  #expect(secondResult == "rtui_always_allowed")
  #expect(store.harness.pendingApprovals.isEmpty)
  let resolve1 = try #require(V4MockCoreProtocol.calls(port: port).first { $0.path == "/api/harness/approvals/appr_m8_1/resolve" })
  #expect((resolve1.bodyJSON?["decision"] as? String) == "approve_once")
  #expect(resolve1.bodyJSON?["scopeKey"] == nil)
  let resolve2 = try #require(V4MockCoreProtocol.calls(port: port).first { $0.path == "/api/harness/approvals/appr_m8_2/resolve" })
  #expect((resolve2.bodyJSON?["decision"] as? String) == "always_allow_rule")
  #expect((resolve2.bodyJSON?["reason"] as? String) == "owner_rule")
  #expect(resolve2.bodyJSON?["scopeKey"] == nil)

  // 5) chief.proactive_turn & wrapped harness.event SSE handling via /api/events + DeskStore
  store.voice.startCoreEvents()
  for _ in 0..<40 {
    if store.voice.lastCoreEventId == "103" && !store.chief.proactiveTurns.isEmpty { break }
    try await Task.sleep(nanoseconds: 25_000_000)
  }
  store.voice.stopCoreEvents()
  #expect(store.voice.lastCoreEventId == "103")
  #expect(store.chief.proactiveTurns.contains { $0.text.contains("MR!18") })
  #expect(!store.harness.pendingApprovals.contains { $0.id == "appr_sse_1" })
  #expect(store.harness.harnessLiveEvents.contains { $0.event == "approval.required" })
  #expect(store.harness.harnessLiveEvents.contains { $0.event == "approval.resolved" })

  await store.voice.handleCoreSSEEvent(
    eventName: "harness.event",
    eventId: "104",
    dataString: #"{"seq":3,"runId":"run_m8","sessionId":"hs_m8","kind":"approval.required","taintTags":[],"payload":{"approvalId":"appr_sse_2","toolName":"git_push","reason":"Push approval"}}"#
  )
  #expect(store.harness.pendingApprovals.contains { $0.id == "appr_sse_2" })

  await store.harness.handleHarnessSSEEvent(
    eventName: "chief.proactive_turn",
    eventId: "30",
    dataString: #"{"turnId":"pt_1","text":"检测到 MR!17 CI 已通过，建议推进审批。","reason":"ci_passed","episodeId":"ep_1"}"#,
    runId: "run_m8"
  )
  #expect(store.chief.proactiveTurns.first?.id == "pt_1")
  #expect(store.chief.proactiveTurns.first?.text.contains("MR!17") == true)

  store.chief.markRead()
  #expect(!store.chief.unread)
  let proactive = #"{"turnId":"pt_2","text":"小林回复了新版报表链接，请核对。","stream":"feishu"}"#
  desk.handleChiefSSEEvent(eventName: "chief.proactive_turn", dataString: proactive)
  #expect(store.chief.messages.last?.id == "pt_2")
  #expect(store.chief.messages.last?.ref == "feishu")
  #expect(store.chief.proactiveTurns.first?.id == "pt_2")
  #expect(store.chief.unread)
  store.chief.markRead()
  desk.handleChiefSSEEvent(eventName: "chief.proactive_turn", dataString: proactive)
  #expect(store.chief.messages.filter { $0.id == "pt_2" }.count == 1)
  #expect(!store.chief.unread)

  // 6) AgentSpec enabled parity + mcpServers / triggers parsing & formatting + normalizedAutonomy mapping
  let decodedDisabled = try JSONDecoder().decode(
    SuperAgentSpec.self,
    from: Data(#"{"specId":"spec_dis","name":"disabled-agent","role":"reviewer","runtimeId":"local:claude","enabled":false}"#.utf8)
  )
  #expect(decodedDisabled.enabled == false)
  let decodedDefaultEnabled = try JSONDecoder().decode(
    SuperAgentSpec.self,
    from: Data(#"{"specId":"spec_def","name":"default-agent","role":"reviewer","runtimeId":"local:claude"}"#.utf8)
  )
  #expect(decodedDefaultEnabled.enabled == true)
  #expect(await store.harness.syncSpecToCore(decodedDisabled, isUpdate: false))
  let specCreateCall = try #require(V4MockCoreProtocol.calls(port: port).last { $0.method == "POST" && $0.path == "/api/harness/specs" })
  #expect((specCreateCall.bodyJSON?["enabled"] as? Bool) == false)

  #expect(store.harness.createSpec(decodedDisabled))
  #expect(store.harness.specs.first(where: { $0.id == "spec_dis" })?.enabled == false)
  var updatedDisabled = decodedDisabled
  updatedDisabled.enabled = false
  #expect(store.harness.saveSpec(updatedDisabled))
  #expect(store.harness.specs.first(where: { $0.id == "spec_dis" })?.enabled == false)
  for _ in 0..<30 {
    if V4MockCoreProtocol.calls(port: port).contains(where: { $0.method == "PATCH" && $0.path == "/api/harness/specs/spec_dis" }) { break }
    try await Task.sleep(nanoseconds: 20_000_000)
  }
  let specPatchCall = try #require(V4MockCoreProtocol.calls(port: port).last { $0.method == "PATCH" && $0.path == "/api/harness/specs/spec_dis" })
  #expect((specPatchCall.bodyJSON?["enabled"] as? Bool) == false)

  let parsedMcps = HarnessCockpitStore.parseMcpServersInput(#"[{"name":"github","transport":"stdio"}]"#)
  #expect(parsedMcps.count == 1)
  let simpleMcps = HarnessCockpitStore.parseMcpServersInput("github, lark", preserving: parsedMcps)
  #expect(simpleMcps.count == 2)
  #expect(HarnessCockpitStore.formatMcpServersInput([.string("github"), .string("lark")]) == "github, lark")
  let parsedTriggers = HarnessCockpitStore.parseTriggersInput("cron:0 9 * * 1-5, event:voice.transcript.ready")
  #expect(parsedTriggers.count == 2)
  #expect(HarnessCockpitStore.formatTriggersInput(parsedTriggers) == "cron:0 9 * * 1-5, event:voice.transcript.ready")
  #expect(SuperAgentSpec.normalizedAutonomy("auto_60s") == "auto_undo")

  // 7) Voice ingest canonical schema & VoiceCaptureHook -> chunk -> transcript forwarding
  let voiceHook = NoopProcessTapCaptureHook(availability: .available(osVersion: "14.2.0"))
  store.voice.configureVoiceCaptureHook(voiceHook)
  store.voice.setVoiceCaptureConsent(systemAudioOptIn: true)
  #expect(await store.voice.startVoiceCapture(
    configuration: ProcessTapConfiguration(targetProcessIDs: [42]),
    meetingId: "mtg_tap_1",
    title: "Weekly Sync",
    speaker: "owner",
    transcriber: { chunk in
      String(data: chunk.pcmData, encoding: .utf8)
    }
  ))
  #expect(store.voice.voiceCaptureActive == true)
  #expect(voiceHook.startCount == 1)
  voiceHook.emitChunk(AudioCaptureChunk(pcmData: Data("I will follow up on PR 17.".utf8), timestampMs: 1700000200000))
  for _ in 0..<30 {
    if V4MockCoreProtocol.calls(port: port).contains(where: { $0.method == "POST" && $0.path == "/api/voice/ingest" }) { break }
    try await Task.sleep(nanoseconds: 20_000_000)
  }
  await store.voice.stopVoiceCapture()
  #expect(store.voice.voiceCaptureActive == false)
  #expect(voiceHook.stopCount == 1)
  #expect(store.voice.voiceCapturedChunkCount >= 1)

  let liveVoiceCall = try #require(V4MockCoreProtocol.calls(port: port).first { $0.method == "POST" && $0.path == "/api/voice/ingest" })
  #expect((liveVoiceCall.bodyJSON?["meetingId"] as? String) == "mtg_tap_1")
  #expect((liveVoiceCall.bodyJSON?["title"] as? String) == "Weekly Sync")
  let liveSegments = try #require(liveVoiceCall.bodyJSON?["segments"] as? [[String: Any]])
  #expect(liveSegments.count == 1)
  #expect((liveSegments[0]["text"] as? String) == "I will follow up on PR 17.")
  #expect((liveSegments[0]["speaker"] as? String) == "owner")
  #expect((liveSegments[0]["startMs"] as? Int64) == 1700000200000)

  #expect(await store.voice.ingestVoiceTranscript("I will send the PR link today.", meetingId: "mtg_m8", title: "Release Check", speaker: "owner", source: "macos_coreaudio_tap", timestamp: 1700000123000))
  let voiceCall = try #require(V4MockCoreProtocol.calls(port: port).last { $0.method == "POST" && $0.path == "/api/voice/ingest" })
  #expect((voiceCall.bodyJSON?["meetingId"] as? String) == "mtg_m8")
  #expect((voiceCall.bodyJSON?["title"] as? String) == "Release Check")
  #expect((voiceCall.bodyJSON?["source"] as? String) == "macos_coreaudio_tap")
  let segments = try #require(voiceCall.bodyJSON?["segments"] as? [[String: Any]])
  #expect(segments.count == 1)
  #expect((segments[0]["text"] as? String) == "I will send the PR link today.")
  #expect((segments[0]["speaker"] as? String) == "owner")
  #expect((segments[0]["startMs"] as? Int64) == 1700000123000)
}
