import AppKit
import Testing
@testable import SupaMecClient

private final class M4MockCoreProtocol: URLProtocol, @unchecked Sendable {
  struct RecordedCall {
    let method: String
    let path: String
    let query: String?
    let headers: [String: String]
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

  static func sse(_ events: String) -> MockReply {
    MockReply(status: 200, contentType: "text/event-stream", body: Data(events.utf8))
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
        RecordedCall(method: method, path: url.path, query: url.query, headers: headers, bodyJSON: json)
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

private func makeM4TempDir() throws -> URL {
  let url = FileManager.default.temporaryDirectory
    .appendingPathComponent("m4-swiftui-test-\(UUID().uuidString)", isDirectory: true)
  try FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
  return url
}

@MainActor
@Test func productionModeStartsCleanWithoutFakeJSONOrSimulationStubs() throws {
  let root = try makeM4TempDir()
  defer { try? FileManager.default.removeItem(at: root) }

  let store = SuperAgentStore(
    rootDirectory: root,
    autoProbe: false,
    vaultStorage: InMemoryVaultStorage(),
    demoMode: false
  )

  #expect(!store.demoMode)
  #expect(store.harness.harnessSessions.isEmpty)
  #expect(store.harness.routines.isEmpty)
  #expect(store.harness.hosts.count == 1)
  #expect(store.policy.connectors.isEmpty)
  #expect(store.harness.pendingApprovals.isEmpty)
  #expect(store.memory.pages.isEmpty)
  #expect(store.memory.memorySentences.isEmpty)
  #expect(store.harness.specs.isEmpty)
  #expect(store.policy.vault.isEmpty)

  // Pure-API architecture: ZERO direct ~/.mec/ JSON or markdown files written on init
  let fm = FileManager.default
  #expect(!fm.fileExists(atPath: root.appendingPathComponent("sessions.json").path))
  #expect(!fm.fileExists(atPath: root.appendingPathComponent("routines.json").path))
  #expect(!fm.fileExists(atPath: root.appendingPathComponent("permissions.json").path))
  #expect(!fm.fileExists(atPath: root.appendingPathComponent("hosts.json").path))
  #expect(!fm.fileExists(atPath: root.appendingPathComponent("connectors.json").path))
  #expect(!fm.fileExists(atPath: root.appendingPathComponent("pages.json").path))
  #expect(!fm.fileExists(atPath: root.appendingPathComponent("memory-sentences.json").path))
  #expect(!fm.fileExists(atPath: root.appendingPathComponent("specs.json").path))
  #expect(!fm.fileExists(atPath: root.appendingPathComponent("Identity.md").path))
  #expect(!fm.fileExists(atPath: root.appendingPathComponent("Soul.md").path))
  #expect(!fm.fileExists(atPath: root.appendingPathComponent("Memory.md").path))
  #expect(!fm.fileExists(atPath: root.appendingPathComponent("vault.json").path))

  // Runtime-to-sandboxTier mapping per core/harness/spec-sync.ts
  #expect(SuperAgentSpec.sandboxTier(for: "local:opencode", sandbox: .readOnly) == "srt")
  #expect(SuperAgentSpec.sandboxTier(for: "local:pty", sandbox: .workspaceWrite) == "srt")
  #expect(SuperAgentSpec.sandboxTier(for: "local:microvm", sandbox: .readOnly) == "microvm")
  #expect(SuperAgentSpec.sandboxTier(for: "local:codex", sandbox: .readOnly) == "seatbelt_ro")
  #expect(SuperAgentSpec.sandboxTier(for: "local:claude", sandbox: .workspaceWrite) == "seatbelt_rw")
}

@MainActor
@Test func chiefAskSendsL4SensitivityRequestIdSessionIdStreamsSSEAndSurfacesOfflineError() async throws {
  let port = 29451
  let cfg = URLSessionConfiguration.ephemeral
  cfg.protocolClasses = [M4MockCoreProtocol.self]
  let client = try CoreReadClient(baseURL: URL(string: "http://127.0.0.1:\(port)")!, token: "tok-m4", configuration: cfg)
  let desk = DeskStore(client: client, inbox: nil)

  var failChief = false
  M4MockCoreProtocol.install(port: port) { method, path, _, _ in
    if method == "GET" && path == "/api/health" {
      return M4MockCoreProtocol.json(200, ["ok": true])
    }
    if method == "POST" && path == "/api/chief/ask" {
      if failChief {
        return M4MockCoreProtocol.json(503, ["error": "core_unavailable"])
      }
      return M4MockCoreProtocol.sse(
        """
        event: text_delta
        data: {"type":"text_delta","text":"已核对 "}

        event: text_delta
        data: {"type":"text_delta","text":"MR!17 状态。"}

        event: done
        data: {"type":"done","result":{"answer":"已核对 MR!17 状态。"},"model":"claude-sonnet"}

        """
      )
    }
    if method == "GET" && path == "/api/desk" {
      return M4MockCoreProtocol.json(200, ["pending_me": [], "waiting_other": [], "brief": [], "suppressed_count": 0])
    }
    if method == "GET" && path == "/api/memory/status" {
      return M4MockCoreProtocol.json(200, ["paused": false, "dreamRuns": []])
    }
    if method == "GET" && path == "/api/mutes" { return M4MockCoreProtocol.json(200, ["items": []]) }
    if method == "GET" && path == "/api/memory" { return M4MockCoreProtocol.json(200, ["items": []]) }
    if method == "GET" && path == "/api/digest/latest" { return M4MockCoreProtocol.json(404, ["error": "none"]) }
    return M4MockCoreProtocol.json(404, ["error": "unexpected"])
  }

  desk.ownerSensitivityL4 = true
  await desk.sendChiefMessage("帮我核对 L4 私密上下文中的 MR!17")

  let chiefCalls = M4MockCoreProtocol.calls(port: port).filter { $0.method == "POST" && $0.path == "/api/chief/ask" }
  #expect(chiefCalls.count == 1)
  let body1 = try #require(chiefCalls[0].bodyJSON)
  #expect((body1["sensitivity"] as? String) == "l4")
  #expect(UUID(uuidString: (body1["requestId"] as? String) ?? "") != nil)
  #expect(UUID(uuidString: (body1["sessionId"] as? String) ?? "") != nil)
  #expect((body1["sessionId"] as? String) == desk.chiefSessionId)
  #expect(desk.overlay.chiefMessages.last?.text == "已核对 MR!17 状态。")
  #expect(desk.overlay.chiefMessages.last?.isOfflineError == false)

  // Toggling privacy drops sensitivity to normal
  desk.ownerSensitivityL4 = false
  failChief = true
  await desk.sendChiefMessage("codex 测试")

  let chiefCalls2 = M4MockCoreProtocol.calls(port: port).filter { $0.method == "POST" && $0.path == "/api/chief/ask" }
  #expect(chiefCalls2.count == 2)
  #expect((chiefCalls2[1].bodyJSON?["sensitivity"] as? String) == "normal")
  // Offline error is explicitly surfaced (NO silent keyword-matching mock fallback!)
  #expect(desk.chiefOfflineError != nil)
  #expect(desk.overlay.chiefMessages.last?.isOfflineError == true)
}

@MainActor
@Test func cockpitRunKillResumeDiffNotesSpecDeleteAndPolicyDialsWork() async throws {
  let root = try makeM4TempDir()
  defer { try? FileManager.default.removeItem(at: root) }

  let port = 29452
  M4MockCoreProtocol.install(port: port) { method, path, query, body in
    if method == "POST" && path == "/api/harness/runs" {
      return M4MockCoreProtocol.json(200, [
        "run": [
          "runId": "run_m4_1",
          "owner": "owner",
          "title": body?["title"] as? String ?? "M4 Run",
          "goal": body?["goal"] as? String ?? "",
          "state": "running",
          "outboxFrozen": false,
          "createdAt": 1700000000000,
          "updatedAt": 1700000000000,
        ],
      ])
    }
    if method == "POST" && path == "/api/harness/runs/run_m4_1/agents" {
      return M4MockCoreProtocol.json(200, [
        "session": [
          "sessionId": "hs_m4_1",
          "runId": "run_m4_1",
          "runtimeId": body?["runtimeId"] as? String ?? "local:opencode",
          "model": "gpt-5",
          "role": "reviewer",
          "state": (body?["auto_start"] as? Bool) == false ? "waiting" : "running",
          "createdAt": 1700000000000,
          "updatedAt": 1700000000000,
        ],
      ])
    }
    if method == "POST" && path == "/api/harness/sessions/hs_m4_1/kill" {
      return M4MockCoreProtocol.json(200, [
        "session": [
          "sessionId": "hs_m4_1", "runId": "run_m4_1", "runtimeId": "local:opencode",
          "role": "reviewer", "state": "stopped", "createdAt": 1700000000000, "updatedAt": 1700000001000,
        ],
      ])
    }
    if method == "POST" && path == "/api/harness/sessions/hs_m4_1/resume" {
      return M4MockCoreProtocol.json(200, [
        "session": [
          "sessionId": "hs_m4_1", "runId": "run_m4_1", "runtimeId": "local:opencode",
          "role": "reviewer", "state": "running", "createdAt": 1700000000000, "updatedAt": 1700000002000,
        ],
      ])
    }
    if method == "GET" && path == "/api/harness/sessions/hs_m4_1/diff" {
      return M4MockCoreProtocol.json(200, [
        "sessionId": "hs_m4_1",
        "runId": "run_m4_1",
        "worktreePath": "/tmp/wt/hs_m4_1",
        "branch": "wt/m4-fix",
        "baseSha": "1111111",
        "headSha": "2222222",
        "diffIdentity": "diff_abc",
        "files": [["path": "Sources/Foo.swift", "status": "modified", "additions": 3, "deletions": 1]],
        "unifiedDiff": "--- a/Sources/Foo.swift\n+++ b/Sources/Foo.swift\n@@ -1,2 +1,3 @@\n+let x = 1",
      ])
    }
    if method == "GET" && path == "/api/harness/sessions/hs_m4_1/diff-notes" {
      return M4MockCoreProtocol.json(200, ["notes": []])
    }
    if method == "POST" && path == "/api/harness/sessions/hs_m4_1/diff-notes" {
      return M4MockCoreProtocol.json(200, [
        "note": [
          "noteId": "dn_1",
          "sessionId": "hs_m4_1",
          "filePath": body?["filePath"] as? String ?? "Sources/Foo.swift",
          "startLine": body?["startLine"] as? Int ?? 1,
          "endLine": body?["endLine"] as? Int ?? 3,
          "body": body?["body"] as? String ?? "",
          "status": "pending",
        ],
      ])
    }
    if method == "POST" && path == "/api/harness/sessions/hs_m4_1/diff-notes/send" {
      return M4MockCoreProtocol.json(200, ["sentCount": 1, "noteIds": ["dn_1"], "prompt": "Review notes"])
    }
    if method == "GET" && path == "/api/harness/specs" {
      return M4MockCoreProtocol.json(200, ["specs": []])
    }
    if method == "POST" && path == "/api/harness/specs" || method == "DELETE" && path == "/api/harness/specs/spec_del_1" {
      return M4MockCoreProtocol.json(200, ["ok": true, "deleted": true])
    }
    if method == "GET" && path == "/api/status" {
      return M4MockCoreProtocol.json(200, [
        "connectors": [
          ["name": "feishu-live", "link": "online", "gaps": []],
          ["name": "codebase-mr", "link": "catching_up", "gaps": [["from": "1", "to": "2"]]],
        ],
      ])
    }
    if method == "GET" && path == "/api/packs" {
      return M4MockCoreProtocol.json(200, [
        "packs": [
          ["id": "coding", "name": "coding", "label": "Coding & Git"],
          ["id": "research", "name": "research", "label": "Deep Research"],
        ],
      ])
    }
    if method == "GET" && path == "/api/policy/dials" {
      let overridden = (query ?? "").contains("override=1")
      return M4MockCoreProtocol.json(200, [
        "resolved": [
          "sendMode": ["value": overridden ? "auto-60s" : "default", "source": overridden ? "channel:room1" : "owner", "revision": 2],
          "initiative": ["value": 2, "source": "owner", "revision": 1],
          "allowAuto60s": ["value": true, "source": "owner", "revision": 1],
        ],
        "dials": [],
      ])
    }
    if (method == "PUT" || method == "DELETE") && path == "/api/policy/dials" {
      return M4MockCoreProtocol.json(200, ["ok": true, "deleted": true])
    }
    return M4MockCoreProtocol.json(404, ["error": "unexpected \(method) \(path)"])
  }

  let cfg = URLSessionConfiguration.ephemeral
  cfg.protocolClasses = [M4MockCoreProtocol.self]
  let store = SuperAgentStore(
    rootDirectory: root,
    autoProbe: false,
    vaultStorage: InMemoryVaultStorage(),
    coreBaseURL: URL(string: "http://127.0.0.1:\(port)")!,
    bearerToken: "tok-m4",
    urlSessionConfiguration: cfg,
    demoMode: false
  )

  let run = try #require(await store.harness.createHarnessRun(title: "M4 Review", goal: "Check diff"))
  #expect(run.runId == "run_m4_1")

  // Reject adding agent when neither prompt nor standby mode is specified
  let rejectedEmpty = await store.harness.addAgentToBoard(runId: "run_m4_1", specId: "spec_del_1", runtimeId: "local:opencode")
  #expect(!rejectedEmpty)

  // Accept explicit standby mode
  let standbyOk = await store.harness.addAgentToBoard(runId: "run_m4_1", specId: "spec_del_1", runtimeId: "local:opencode", standby: true)
  #expect(standbyOk)
  #expect(store.harness.harnessSessions.first?.state == .waiting)

  // Kill & Resume
  #expect(await store.harness.killHarnessSession(sessionId: "hs_m4_1"))
  #expect(store.harness.harnessSessions.first?.state == .stopped)
  #expect(await store.harness.resumeHarnessSession(sessionId: "hs_m4_1"))
  #expect(store.harness.harnessSessions.first?.state == .running)

  // Diff Review + line-range notes + send
  let diff = try #require(await store.harness.fetchSessionDiff(sessionId: "hs_m4_1"))
  #expect(diff.diffIdentity == "diff_abc")
  let note = try #require(await store.harness.addDiffNote(
    sessionId: "hs_m4_1",
    filePath: "Sources/Foo.swift",
    startLine: 2,
    endLine: 4,
    body: "Use constant instead of magic 1",
    diffIdentity: diff.diffIdentity
  ))
  #expect(note.startLine == 2 && note.endLine == 4)
  #expect(note.status == "pending")
  #expect(await store.harness.sendDiffNotes(sessionId: "hs_m4_1"))

  // Spec DELETE
  #expect(await store.harness.deleteSpecFromCore("spec_del_1"))

  // Core /api/status ({ name, link, gaps, error? }) & /api/packs projection
  await store.policy.refreshCoreStatus()
  await store.policy.fetchPacksFromCore()
  #expect(store.policy.connectors.count == 2)
  #expect(store.policy.connectors[0].id == "feishu-live")
  #expect(store.policy.connectors[0].statusText == "在线")
  #expect(store.policy.connectors[1].statusText == "补齐历史中")
  #expect(store.policy.activePacks.map(\.id) == ["coding", "research"])

  // Policy Dials inheritance GET / PUT / DELETE with Core enums & numeric initiative
  await store.policy.fetchPolicyDials(scopeKey: "channel:room1")
  #expect(store.policy.policyDials?.sendMode.value == "default")
  #expect(store.policy.policyDials?.sendMode.source == "owner")
  #expect(store.policy.policyDials?.sendMode.revision == 2)
  #expect(store.policy.policyDials?.initiative.value == 2)
  #expect(await store.policy.setPolicyDial(scopeKey: "channel:room1", field: "sendMode", value: "auto-60s"))
  #expect(await store.policy.setPolicyDial(scopeKey: "channel:room1", field: "initiative", value: 1))
  #expect(await store.policy.resetPolicyDial(scopeKey: "channel:room1", field: "sendMode"))

  let calls = M4MockCoreProtocol.calls(port: port)
  #expect(calls.contains { $0.method == "POST" && $0.path == "/api/harness/sessions/hs_m4_1/kill" })
  #expect(calls.contains { $0.method == "POST" && $0.path == "/api/harness/sessions/hs_m4_1/resume" })
  #expect(calls.contains { $0.method == "POST" && $0.path == "/api/harness/sessions/hs_m4_1/diff-notes/send" })
  #expect(calls.contains { $0.method == "DELETE" && $0.path == "/api/harness/specs/spec_del_1" })
  #expect(calls.contains { $0.method == "PUT" && $0.path == "/api/policy/dials" })
  #expect(calls.contains { $0.method == "DELETE" && $0.path == "/api/policy/dials" })
}

@MainActor
@Test func outboundVisibleFunnelFeedbackChiefRewriteAndPresenceEndpoints() async throws {
  let port = 29453
  M4MockCoreProtocol.install(port: port) { method, path, _, _ in
    if method == "GET" && path == "/api/health" {
      return M4MockCoreProtocol.json(200, ["ok": true])
    }
    if method == "POST" && path == "/api/outbound/ik_vis_1/visible" {
      return M4MockCoreProtocol.json(200, ["ok": true, "visibleAt": 1700000000000])
    }
    if method == "POST" && path == "/api/funnel/cand_1/feedback" {
      return M4MockCoreProtocol.json(200, ["ok": true])
    }
    if method == "POST" && path == "/api/presence" {
      return M4MockCoreProtocol.json(200, ["ok": true])
    }
    if method == "POST" && path == "/api/chief/ask" {
      return M4MockCoreProtocol.json(200, ["answer": "收到，我已核查并稍后同步结论。"])
    }
    if method == "POST" && path == "/api/learnings" {
      return M4MockCoreProtocol.json(200, ["ok": true])
    }
    if method == "GET" && path == "/api/desk" {
      return M4MockCoreProtocol.json(200, ["pending_me": [], "waiting_other": [], "brief": [], "suppressed_count": 0])
    }
    if method == "GET" && path == "/api/memory/status" {
      return M4MockCoreProtocol.json(200, ["paused": false, "dreamRuns": []])
    }
    if method == "GET" && path == "/api/mutes" { return M4MockCoreProtocol.json(200, ["items": []]) }
    if method == "GET" && path == "/api/memory" { return M4MockCoreProtocol.json(200, ["items": []]) }
    if method == "GET" && path == "/api/digest/latest" { return M4MockCoreProtocol.json(404, ["error": "none"]) }
    return M4MockCoreProtocol.json(404, ["error": "unexpected"])
  }

  let cfg = URLSessionConfiguration.ephemeral
  cfg.protocolClasses = [M4MockCoreProtocol.self]
  let client = try CoreReadClient(baseURL: URL(string: "http://127.0.0.1:\(port)")!, token: "tok-m4", configuration: cfg)
  let desk = DeskStore(client: client, inbox: nil)

  // Present undo toast without appearing -> visible endpoint NOT called yet
  desk.presentOutboundUndoToast(idempotencyKey: "ik_vis_1", text: "Auto 60s")
  let undo = try #require(desk.pendingUndo)
  #expect(!M4MockCoreProtocol.calls(port: port).contains { $0.path == "/api/outbound/ik_vis_1/visible" })

  // Trigger visibility callback (same as DeskUndoToast.onAppear) -> reported once
  desk.reportOutboundVisibleIfNeeded(undo)
  desk.reportOutboundVisibleIfNeeded(undo)
  for _ in 0..<25 {
    if M4MockCoreProtocol.calls(port: port).contains(where: { $0.path == "/api/outbound/ik_vis_1/visible" }) { break }
    try await Task.sleep(nanoseconds: 20_000_000)
  }
  let visCalls = M4MockCoreProtocol.calls(port: port).filter { $0.path == "/api/outbound/ik_vis_1/visible" }
  #expect(visCalls.count == 1)

  // Funnel feedback
  #expect(await desk.sendFunnelFeedback(candidateId: "cand_1", action: "promote"))
  let fbCall = try #require(M4MockCoreProtocol.calls(port: port).first { $0.path == "/api/funnel/cand_1/feedback" })
  #expect((fbCall.bodyJSON?["action"] as? String) == "promote")

  // OS Presence probe
  let probe = StateProbe(client: client)
  await probe.reportNow()
  let presCall = try #require(M4MockCoreProtocol.calls(port: port).first { $0.method == "POST" && $0.path == "/api/presence" })
  #expect(presCall.bodyJSON?["idle"] != nil)
  #expect(presCall.bodyJSON?["inMeeting"] != nil)
  #expect(presCall.bodyJSON?["updatedAt"] != nil)
}

@MainActor
@Test func submitOutboundAuto60sTriggersUndoToastAndVisibleEndpoint() async throws {
  let port = 29454
  M4MockCoreProtocol.install(port: port) { method, path, _, _ in
    if method == "GET" && path == "/api/health" {
      return M4MockCoreProtocol.json(200, ["ok": true])
    }
    if method == "GET" && path == "/api/ledger" {
      let item: [String: Any] = [
        "id": "obl_auto_1",
        "owner": "ref:channel/local/participant/owner",
        "project": "proj_m4",
        "entityKey": "ref:channel/local/conversation/room_auto",
        "state": "pending_me",
        "conclusion": "确认发布时间",
        "systemOfRecord": "chat",
        "history": [[
          "state": "pending_me",
          "occurredAt": "2026-12-04T01:00:00Z",
          "reason": "对方询问发布时间。",
          "evidence": [["kind": "event", "ref": "ref:channel/local/message/msg_1"]],
        ]],
      ]
      return M4MockCoreProtocol.json(200, [
        "pending_me": [item],
        "waiting_other": [],
        "done_today": [],
        "life": [],
      ])
    }
    if method == "GET" && path == "/api/obligations/obl_auto_1" {
      return M4MockCoreProtocol.json(404, ["error": "none"])
    }
    if method == "GET" && path == "/api/obligations/obl_auto_1/rule" {
      return M4MockCoreProtocol.json(404, ["error": "none"])
    }
    if method == "POST" && path == "/api/drafts" {
      return M4MockCoreProtocol.json(201, [
        "intent": [
          "idempotencyKey": "ik_auto60_1",
          "draftRevision": 1,
          "state": "draft",
          "redLines": [],
          "sendMode": "auto-60s",
        ],
        "sendMode": "auto-60s",
        "transportPlan": [
          "effectiveSendMode": "auto-60s",
          "undoWindowSec": 60,
        ],
      ])
    }
    if method == "POST" && path == "/api/outbound/ik_auto60_1/visible" {
      return M4MockCoreProtocol.json(200, ["ok": true, "visibleAt": 1700000000000])
    }
    if method == "GET" && path == "/api/desk" {
      return M4MockCoreProtocol.json(200, ["pending_me": [], "waiting_other": [], "brief": [], "suppressed_count": 0])
    }
    if method == "GET" && path == "/api/memory/status" {
      return M4MockCoreProtocol.json(200, ["paused": false, "dreamRuns": []])
    }
    if method == "GET" && path == "/api/mutes" { return M4MockCoreProtocol.json(200, ["items": []]) }
    if method == "GET" && path == "/api/memory" { return M4MockCoreProtocol.json(200, ["items": []]) }
    if method == "GET" && path == "/api/digest/latest" { return M4MockCoreProtocol.json(404, ["error": "none"]) }
    return M4MockCoreProtocol.json(404, ["error": "unexpected \(method) \(path)"])
  }

  let cfg = URLSessionConfiguration.ephemeral
  cfg.protocolClasses = [M4MockCoreProtocol.self]
  let client = try CoreReadClient(baseURL: URL(string: "http://127.0.0.1:\(port)")!, token: "tok-m4", configuration: cfg)
  let desk = DeskStore(client: client, inbox: nil)

  await desk.refresh()
  let ep = try #require(desk.episodes.first)
  await desk.submitOutbound(for: ep)

  let undo = try #require(desk.pendingUndo)
  #expect(undo.idempotencyKey == "ik_auto60_1")
  #expect(undo.duration == 60)
  // Simulate DeskUndoToast.onAppear
  desk.reportOutboundVisibleIfNeeded(undo)
  for _ in 0..<25 {
    if M4MockCoreProtocol.calls(port: port).contains(where: { $0.path == "/api/outbound/ik_auto60_1/visible" }) { break }
    try await Task.sleep(nanoseconds: 20_000_000)
  }
  #expect(M4MockCoreProtocol.calls(port: port).contains { $0.method == "POST" && $0.path == "/api/outbound/ik_auto60_1/visible" })
}

private func marketCatalog(
  installed: Bool = false, enabled: Bool = false, active: Bool = false,
  update: Bool = false, digest: String = "manifest-1",
  permissions: [String] = ["observations:read", "agents:trigger"]
) -> M4MockCoreProtocol.MockReply {
  let app: [String: Any] = [
    "id": "local-demo", "name": "本地示例", "author": "Local", "description": "样例输入",
    "version": digest == "manifest-1" ? "1.0.0" : "2.0.0", "digest": digest, "installed": installed,
    "installedVersion": installed ? (update || digest == "manifest-1" ? "1.0.0" : "2.0.0") as Any : NSNull(),
    "enabled": enabled, "active": active, "restartRequired": enabled && !active,
    "updateAvailable": update, "permissions": permissions,
    "agents": permissions.contains("agents:trigger") ? [["id": "one", "name": "分析助手", "task": "整理新增记录"]] : [],
    "pollIntervalMs": 10000, "journalPath": installed ? "/tmp/local-demo/observations.jsonl" : "",
  ]
  return M4MockCoreProtocol.json(200, ["items": [app]])
}

@MainActor
private func makeMarketPolicy(port: Int) -> PolicyAndVaultStore {
  let cfg = URLSessionConfiguration.ephemeral
  cfg.protocolClasses = [M4MockCoreProtocol.self]
  return PolicyAndVaultStore(transport: CoreApiTransport(
    coreBaseURL: URL(string: "http://127.0.0.1:\(port)"), bearerToken: "test-market", urlSessionConfiguration: cfg
  ))
}

@MainActor
@Test func scenarioPacksShowPendingRestartAndPreserveActiveState() async throws {
  let port = 29863
  M4MockCoreProtocol.install(port: port) { method, path, _, _ in
    switch (method, path) {
    case ("POST", "/api/packs/feishu/enable"):
      return M4MockCoreProtocol.json(202, ["ok": true, "id": "feishu", "enabled": false, "restartRequired": true])
    case ("POST", "/api/packs/im-ingress/disable"):
      return M4MockCoreProtocol.json(202, ["ok": true, "id": "im-ingress", "enabled": true, "restartRequired": true])
    case ("GET", "/api/packs"):
      return M4MockCoreProtocol.json(200, ["available": [
        ["id": "feishu", "enabled": false], ["id": "im-ingress", "enabled": true]
      ]])
    default: return M4MockCoreProtocol.json(404, [:])
    }
  }
  let policy = makeMarketPolicy(port: port)
  var toasts: [String] = []
  policy.onToast = { toasts.append($0) }
  await policy.toggleScenarioPack("feishu", enabled: true)
  await policy.toggleScenarioPack("im-ingress", enabled: false)
  #expect(toasts == ["已保存选择，重启 Core 后启用场景包 feishu", "已保存选择，重启 Core 后停用场景包 im-ingress"])
  #expect(policy.activePacks.map(\.id) == ["im-ingress"])
  #expect(policy.hubAuditLog.first?.text == toasts.last)
  #expect(policy.lastActionError == nil)
}

@MainActor
@Test func appMarketConfirmsEveryChangeAndUsesTheReturnedCatalog() async throws {
  let port = 29455
  M4MockCoreProtocol.install(port: port) { method, path, _, _ in
    switch (method, path) {
    case ("GET", "/api/apps"), ("POST", "/api/apps/local-demo/uninstall"):
      return marketCatalog()
    case ("POST", "/api/apps/local-demo/install"):
      return marketCatalog(installed: true, enabled: true)
    case ("POST", "/api/apps/local-demo/disable"):
      return marketCatalog(installed: true, update: true, digest: "manifest-2")
    case ("POST", "/api/apps/local-demo/update"):
      return marketCatalog(installed: true, digest: "manifest-2")
    case ("POST", "/api/apps/local-demo/enable"):
      return marketCatalog(installed: true, enabled: true, active: true, digest: "manifest-2")
    default: return M4MockCoreProtocol.json(404, [:])
    }
  }
  let policy = makeMarketPolicy(port: port)
  let market = AppMarketModel(policy: policy)
  await market.refresh()
  let app = try #require(market.items.first)
  #expect(app.actions == [.install])
  #expect(app.agents.first?.task == "整理新增记录")
  #expect(app.inputPath == nil)
  market.prepare(.install, for: app)
  #expect(market.review?.app.digest == "manifest-1")
  market.cancel()
  await market.confirm()
  #expect(M4MockCoreProtocol.calls(port: port).count == 1)
  for action in [MarketAction.install, .disable, .update, .enable, .uninstall] {
    let item = try #require(market.items.first)
    market.prepare(action, for: item)
    #expect(market.review?.action == action)
    await market.confirm()
    #expect(market.review == nil)
    #expect(market.errorMessage == nil)
    let call = try #require(M4MockCoreProtocol.calls(port: port).last)
    #expect(call.method == "POST")
    #expect(call.path == "/api/apps/local-demo/\(action.rawValue)")
    #expect(call.bodyJSON as? [String: String] == ["digest": item.digest])
    #expect(call.headers["Authorization"] == "Bearer test-market")
    switch action {
    case .install:
      #expect(market.receipt?.contains("重启") == true)
      #expect(market.items.first?.inputPath == "/tmp/local-demo/observations.jsonl")
    case .disable:
      #expect(market.items.first?.actions == [.update, .uninstall])
      #expect(market.items.first?.versionLabel == "已安装 v1.0.0  ·  可升级至 v2.0.0")
    case .update: #expect(market.items.first?.actions == [.enable, .uninstall])
    case .enable: #expect(market.items.first?.status == "运行中")
    case .uninstall: #expect(market.items.first?.installed == false)
    }
  }
  #expect(policy.hubAuditLog.count == 5)
  #expect(M4MockCoreProtocol.calls(port: port).count == 6)
}

@MainActor
@Test func appMarketRejectsStaleReviewsAndDoesNotRepeatConflictingRequests() async throws {
  let port = 29456
  M4MockCoreProtocol.install(port: port) { method, _, _, _ in
    method == "GET" ? marketCatalog(permissions: ["observations:read"]) : M4MockCoreProtocol.json(409, [:])
  }
  let policy = makeMarketPolicy(port: port)
  let market = AppMarketModel(policy: policy)
  await market.refresh()
  let original = try #require(market.items.first)
  #expect(original.agents.isEmpty)
  market.prepare(.install, for: original)
  policy.transport.configure(baseURL: policy.transport.coreBaseURL, bearerToken: "new-owner")
  await market.confirm()
  #expect(market.errorMessage?.contains("连接已变化") == true)
  #expect(M4MockCoreProtocol.calls(port: port).count == 1)

  await market.refresh()
  market.prepare(.install, for: try #require(market.items.first))
  await market.confirm()
  await market.confirm()
  #expect(market.errorMessage?.contains("重新核对权限") == true)
  #expect(market.items.isEmpty)
  #expect(policy.hubAuditLog.isEmpty)
  #expect(M4MockCoreProtocol.calls(port: port).count == 3)
}

@MainActor
@Test func appMarketUnknownPermissionsBlockGrantsButAllowRevocation() async throws {
  let port = 29457
  M4MockCoreProtocol.install(port: port) { _, _, _, _ in
    marketCatalog(installed: true, enabled: true, active: true, update: true, permissions: ["observations:read", "unknown"])
  }
  let market = AppMarketModel(policy: makeMarketPolicy(port: port))
  await market.refresh()
  let app = try #require(market.items.first)
  #expect(app.actions == [.disable, .uninstall])
  market.prepare(.update, for: app)
  #expect(market.review == nil)
  M4MockCoreProtocol.install(port: port) { _, _, _, _ in marketCatalog(digest: "") }
  await market.refresh()
  #expect(market.errorMessage != nil)
  #expect(market.items.isEmpty)
}

@MainActor
@Test func appMarketShowsScopedMemoryAndBindsReadbackToInstalledDigest() async throws {
  let port = 29469
  M4MockCoreProtocol.install(port: port) { method, path, _, _ in
    switch (method, path) {
    case ("GET", "/api/apps"):
      let app: [String: Any] = [
        "id": "triage", "name": "分诊", "author": "Local", "description": "测试", "version": "1.1.0",
        "digest": "installed", "installedDigest": "installed", "installed": true, "enabled": true,
        "active": true, "restartRequired": false, "updateAvailable": false,
        "permissions": ["observations:read","agents:trigger","history:subject","decisions:learn"],
        "agents": [
          ["id":"first","name":"检查","task":"诊断","when":["field":"failed","equals":true]],
          ["id":"second","name":"复核","task":"验证","after":["first"]]
        ], "memory": ["recent":2], "maxRunsPerHour":6,
        "acceptance":["agent":"second","field":"matched","equals":true],
        "learning":["feature":"category","fallback":"hold","allowed":["hold","review"]],
        "pollIntervalMs":10000, "journalPath":"/tmp/triage.jsonl"
      ]
      return M4MockCoreProtocol.json(200, ["items":[app]])
    case ("GET", "/api/apps/triage/activity"):
      return M4MockCoreProtocol.json(200, [
        "digest":"installed", "health":["runsLastHour":2],
        "learning":["batchId":"batch","revision":1,"reason":"retained"],
        "items":[["id":"e-1","status":"completed",
          "signal":["title":"CI","observedAt":"2026-12-15T08:00:00Z","subject":"repo-a","revision":"r1"],
          "progress":["decision":["decision":"hold","revision":1],"results":["second":["runId":"run","body":"ok"]]]]]
      ])
    case ("POST", "/api/apps/triage/review"):
      return M4MockCoreProtocol.json(200, ["status":"rejected"])
    default: return M4MockCoreProtocol.json(404, [:])
    }
  }
  let policy = makeMarketPolicy(port: port)
  let market = AppMarketModel(policy: policy)
  await market.refresh()
  let app = try #require(market.items.first)
  #expect(app.supportsPermissions)
  #expect(app.agents.last?.after == ["first"])
  #expect(app.agents.first?.when?.equals == .flag(true))
  #expect(app.memory?.recent == 2)
  let data = try await market.activity(for: app)
  #expect(data.items.first?.progress.decision?.decision == "hold")
  #expect(data.items.first?.progress.results?["second"]?.body == "ok")
  _ = try await market.activity(for: app, submit: [
    "digest":"stale","operation":"verify","eventId":"e-1","reference":"result","version":"1",
    "fields":["matched":false],"expectedDecision":"review"
  ])
  let submitted = try #require(M4MockCoreProtocol.calls(port: port).first { $0.method == "POST" })
  #expect(submitted.bodyJSON?["digest"] as? String == "installed")
}

private func hostWorkflowFixture(_ capability: String) -> [String: Any] {
  [
    "id": "repair", "name": "本地工作流", "author": "Local", "description": "测试", "version": "1.0.0",
    "digest": "v1", "installedDigest": "v1", "installed": true, "enabled": true, "active": true,
    "restartRequired": false, "updateAvailable": false, "maxRunsPerHour": 10,
    "permissions": ["observations:read", "agents:trigger", "workflow:" + capability, "decisions:trial", "decisions:learn"],
    "workflow": ["capability": capability],
    "agents": [
      ["id": "propose", "name": "修复", "task": "调整逻辑"],
      ["id": "review", "name": "复核", "task": "检查结果", "route": "review", "after": ["propose"]]
    ],
    "acceptance": ["agent": "propose", "field": "verified", "equals": true],
    "learning": ["feature": "category", "fallback": "review", "allowed": ["direct", "review"], "autoBatchSize": 3],
    "pollIntervalMs": 10000, "journalPath": "/tmp/repair.jsonl", "localInputDir": "/tmp/repair-input"
  ]
}

@MainActor
@Test func appMarketHostWorkflowsRequireExactGrantsAndKnownRoutes() throws {
  func decode(_ value: [String: Any]) throws -> MarketApp {
    try JSONDecoder().decode(MarketApp.self, from: JSONSerialization.data(withJSONObject: value))
  }
  for capability in ["ci-repair", "commitment-audit"] {
    var fixture = hostWorkflowFixture(capability)
    let app = try decode(fixture)
    #expect(app.supportsPermissions)
    #expect(app.workflow?.title != nil)
    #expect(app.learning?.autoBatchSize == 3)
    #expect(app.agents.last?.route == "review")
    #expect(app.localInputDir == "/tmp/repair-input")
    #expect(!app.allowsOwnerVerification)
    fixture["installed"] = false
    #expect(try decode(fixture).actions == [.install])
    fixture["permissions"] = app.permissions.filter { $0 != "decisions:trial" }
    #expect(try decode(fixture).actions.isEmpty)
    fixture["permissions"] = app.permissions
    fixture["workflow"] = ["capability": "other"]
    #expect(try decode(fixture).actions.isEmpty)
    fixture["workflow"] = ["capability": capability]
    fixture["agents"] = [["id": "check", "name": "复核", "task": "检查结果", "route": "unknown"]]
    #expect(try decode(fixture).actions.isEmpty)
  }
  let unknown = try decode(hostWorkflowFixture("unknown"))
  #expect(!unknown.supportsPermissions)
  #expect(unknown.actions == [.disable, .uninstall])
}

@MainActor
@Test func appMarketShowsHostRouteDispatchAndEvidenceWithoutManualVerify() async throws {
  let port = 29865
  M4MockCoreProtocol.install(port: port) { method, path, _, _ in
    switch (method, path) {
    case ("GET", "/api/apps"):
      return M4MockCoreProtocol.json(200, ["items": [hostWorkflowFixture("ci-repair")]])
    case ("GET", "/api/apps/repair/activity"):
      let progress: [String: Any] = [
        "plan": ["decision": "review", "revision": 3, "ruleId": "rule3"],
        "started": ["propose": 1800000000000, "review": 1800000000010],
        "results": ["propose": ["body": "done", "runId": "run1"]],
        "feedback": ["reference": "artifact", "version": "hash", "passed": true, "expectedDecision": "direct"]
      ]
      let signal = ["title": "单测失败", "observedAt": "2026-12-15T08:00:00Z", "subject": "repo", "revision": "1"]
      let item: [String: Any] = ["id": "event", "status": "verified", "signal": signal, "progress": progress]
      return M4MockCoreProtocol.json(200, ["digest": "v1", "health": ["runsLastHour": 2], "items": [item]])
    default: return M4MockCoreProtocol.json(404, [:])
    }
  }
  let market = AppMarketModel(policy: makeMarketPolicy(port: port))
  await market.refresh()
  let app = try #require(market.items.first)
  let data = try await market.activity(for: app)
  let progress = try #require(data.items.first?.progress)
  #expect(progress.plan?.decision == "review")
  #expect(progress.started?["propose"] == 1800000000000)
  #expect(progress.feedback?.passed == true)
  #expect(progress.feedback?.expectedDecision == "direct")
  do {
    _ = try await market.activity(for: app, submit: ["operation": "verify"])
    Issue.record("Host verification must remain independent")
  } catch CoreReadError.forbidden {}
  #expect(!M4MockCoreProtocol.calls(port: port).contains { $0.method == "POST" })
}

@Test func appMarketVerifiedHistoryRequiresMatchingWorkflowOptIn() throws {
  var fixture = hostWorkflowFixture("ci-repair")
  fixture["installed"] = false
  func actions() throws -> [MarketAction] {
    try JSONDecoder().decode(MarketApp.self, from: JSONSerialization.data(withJSONObject: fixture)).actions
  }
  #expect(try actions() == [.install])
  fixture["workflow"] = ["capability": "ci-repair", "transfer": true]
  #expect(try actions().isEmpty)
  let permissions = try #require(fixture["permissions"] as? [String])
  fixture["permissions"] = permissions + ["history:verified"]
  #expect(try actions() == [.install])
  fixture["workflow"] = ["capability": "ci-repair", "transfer": false]
  #expect(try actions().isEmpty)
  fixture["workflow"] = ["capability": "ci-repair"]
  #expect(try actions().isEmpty)
  fixture["workflow"] = nil
  fixture["agents"] = []
  fixture["learning"] = nil
  fixture["acceptance"] = nil
  fixture["permissions"] = ["observations:read", "history:verified"]
  #expect(try actions().isEmpty)
}

@MainActor
@Test func appMarketForgetsOnlyOneVerifiedLessonAndReadsBackAudit() async throws {
  let port = 29866
  M4MockCoreProtocol.install(port: port) { method, path, _, _ in
    switch (method, path) {
    case ("GET", "/api/apps"):
      var app = hostWorkflowFixture("commitment-audit")
      app["workflow"] = ["capability": "commitment-audit", "transfer": true]
      app["permissions"] = (app["permissions"] as? [String] ?? []) + ["history:verified"]
      return M4MockCoreProtocol.json(200, ["items": [app]])
    case ("GET", "/api/apps/repair/activity"):
      let removed = M4MockCoreProtocol.calls(port: port).contains { $0.method == "POST" }
      let lesson: [String: Any] = [
        "strategy": "latest", "note": "按最新版本核对承诺", "features": ["kind": "promise"], "verifiedAt": 1800000000000
      ]
      let signal = ["title": "承诺", "observedAt": "2026-12-15T08:00:00Z", "subject": "a", "revision": "1"]
      var progress: [String: Any] = [
        "started": ["propose": 1800000000000],
        "feedback": ["reference": "artifact", "version": "hash", "passed": true]
      ]
      if removed { progress["forgotten"] = true } else { progress["lesson"] = lesson }
      let items: [[String: Any]] = [
        ["id": "first", "status": "verified", "signal": signal, "progress": progress],
        ["id": "second", "status": "verified", "signal": signal, "progress": ["lesson": lesson]],
        ["id": "consumer", "status": "running", "signal": signal,
         "progress": ["recall": ["sources": ["first"], "keys": ["kind"]]]]
      ]
      return M4MockCoreProtocol.json(200, ["digest": "v1", "health": ["runsLastHour": 1], "items": items])
    case ("POST", "/api/apps/repair/review"):
      return M4MockCoreProtocol.json(200, ["eventId": "first", "forgotten": true])
    default: return M4MockCoreProtocol.json(404, [:])
    }
  }
  let market = AppMarketModel(policy: makeMarketPolicy(port: port))
  await market.refresh()
  let app = try #require(market.items.first)
  #expect(app.allowsForgettingLessons)
  let before = try await market.activity(for: app)
  let lesson = try #require(before.items.first?.reusableLesson)
  #expect(lesson.strategy == "latest")
  #expect(lesson.features["kind"] == "promise")
  #expect(lesson.verifiedAt == 1800000000000)
  #expect(before.items.last?.progress.recall?.sources == ["first"])
  #expect(before.items.last?.progress.recall?.keys == ["kind"])
  func forget(_ id: String) async throws -> MarketActivity {
    try await market.activity(for: app, submit: ["operation": "forget", "digest": "stale", "eventId": id])
  }
  do {
    _ = try await forget("consumer")
    Issue.record("A recall is not a saved lesson")
  } catch CoreReadError.forbidden {}
  #expect(!M4MockCoreProtocol.calls(port: port).contains { $0.method == "POST" })
  let after = try await forget("first")
  #expect(after.items.first?.progress.forgotten == true)
  #expect(after.items.first?.reusableLesson == nil)
  #expect(after.items.first?.progress.feedback?.passed == true)
  #expect(after.items.first?.progress.started?["propose"] == 1800000000000)
  #expect(after.items[1].reusableLesson?.note == lesson.note)
  do {
    _ = try await forget("first")
    Issue.record("Forgotten lessons must not be resubmitted")
  } catch CoreReadError.forbidden {}
  let posts = M4MockCoreProtocol.calls(port: port).filter { $0.method == "POST" }
  #expect(posts.count == 1)
  #expect(posts.first?.bodyJSON as? [String: String] == ["operation": "forget", "eventId": "first", "digest": "v1"])
}
