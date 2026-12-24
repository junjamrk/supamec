import AppKit
import Testing
import UserNotifications
@testable import SupaMecClient
import SupaMecAPI

final class V4MockCoreProtocol: URLProtocol, @unchecked Sendable {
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

func makeV4TempDir() throws -> URL {
  let url = FileManager.default.temporaryDirectory
    .appendingPathComponent("v4-align-test-\(UUID().uuidString)", isDirectory: true)
  try FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
  return url
}

func makeV4MockClient(port: Int) throws -> CoreClient {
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
  let client = try makeV4MockClient(port: port)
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
    maxSensitivity: "l4",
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

  #expect(store.harness.saveSpec(spec))
  var edited = spec
  edited.effort = .max
  #expect(store.harness.saveSpec(edited))
  edited.model = "claude-opus-4"
  #expect(store.harness.saveSpec(edited))

  for _ in 0..<25 {
    try await Task.sleep(nanoseconds: 20_000_000)
    let calls = V4MockCoreProtocol.calls(port: port)
    if calls.filter({ $0.method == "PATCH" && $0.path == "/api/harness/specs/spec_v4_rev" }).count >= 2 {
      break
    }
  }

  #expect(!FileManager.default.fileExists(atPath: root.appendingPathComponent("agents").path))
  #expect(!FileManager.default.fileExists(atPath: root.appendingPathComponent("agents/spec_v4_rev.md").path))

  let exported = await store.harness.exportSpecMarkdown("spec_v4_rev")
  #expect(exported?.contains("v4-reviewer") == true)
  let imported = await store.harness.importSpecMarkdown("---\nname: v4-reviewer\n---\n")
  #expect(imported?.id == "spec_v4_rev")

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
  #expect(store.harness.lastHarnessEventId == "4")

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
  #expect(store.harness.harnessSessions.first?.summary == "Done")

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

  #expect(store.harness.pendingApprovals.first?.toolName == "git_push")
  #expect(store.harness.pendingApprovals.first?.reason == "External side effect")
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
  let client = try makeV4MockClient(port: port)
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
  V4MockCoreProtocol.install(port: port) { method, path, _, _ in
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
      return V4MockCoreProtocol.json(200, [
        "items": [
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
        "evolutionRules": [],
      ])
    case ("POST", "/api/proposals/dream/dream_1/keep"):
      return V4MockCoreProtocol.json(200, ["dream_id": "dream_1", "decision": "keep", "status": "committed"])
    case ("POST", "/api/proposals/prop_1/accept"):
      return V4MockCoreProtocol.json(200, ["proposal": ["id": "prop_1", "kind": "initiative_demotion", "scopeKey": "channel:feishu", "title": "降级主动性", "summary": "连续 3 次明确拒绝", "status": "accepted"]])
    case ("POST", "/api/proposals/prop_2/reject"):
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
  await store.policy.fetchPolicyDials(scopeKey: "channel:feishu")
  #expect(store.policy.policyDials?.initiative.value == 4)
  #expect(store.policy.policyDials?.initiative.displayLabel == "主动预调研 (4)")
  #expect(store.policy.policyDials?.initiative.source == "channel:feishu")
  #expect(store.policy.policyDials?.initiative.revision == 3)
  let resetOk = await store.policy.resetPolicyDial(scopeKey: "channel:feishu", field: "initiative")
  #expect(resetOk)
  #expect(store.policy.policyDials?.initiative.value == 1)

  // 3) Desk refresh: Morning Note Keep + Unified Proposals Accept & Reject
  await desk.refreshSuperAgent()
  #expect(desk.morningNote?.dreamId == "dream_1")
  #expect(desk.proposals.count == 2)
  #expect(desk.proposals[0].kind == LearningProposalKind.initiativeDemotion)
  #expect(desk.proposals[1].kind == LearningProposalKind.skillPromote)

  store.memory.syncFromDeskSnapshot(
    dreamRuns: desk.dreamRuns,
    dreamDiffs: desk.dreamDiffs,
    proposals: desk.proposals,
    morningNote: desk.morningNote,
    evolutionRules: desk.evolutionRules
  )
  #expect(await store.memory.keepMorningNote())
  #expect(store.memory.morningNote?.status == "kept")
  #expect(V4MockCoreProtocol.calls(port: port).contains { $0.method == "POST" && $0.path == "/api/proposals/dream/dream_1/keep" })

  #expect(await store.memory.actOnProposal("prop_1", action: "accept"))
  #expect(V4MockCoreProtocol.calls(port: port).contains { $0.method == "POST" && $0.path == "/api/proposals/prop_1/accept" })
  #expect(await store.memory.actOnProposal("prop_2", action: "reject"))
  #expect(V4MockCoreProtocol.calls(port: port).contains { $0.method == "POST" && $0.path == "/api/proposals/prop_2/reject" })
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
  #expect(store.harness.harnessSessions.first?.state == .completed)
  #expect(store.harness.harnessSessions.first?.summary == "Finished")
  #expect(store.harness.lastHarnessEventId == "22")
}
