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
  #expect(store.sessions.isEmpty)
  #expect(store.routines.isEmpty)
  #expect(store.hosts.isEmpty)
  #expect(store.connectors.isEmpty)
  #expect(store.permissions.isEmpty)
  #expect(store.pages.isEmpty)
  #expect(store.memorySentences.isEmpty)
  #expect(store.specs.isEmpty)
  #expect(store.vault.isEmpty)

  let fm = FileManager.default
  #expect(!fm.fileExists(atPath: root.appendingPathComponent("sessions.json").path))
  #expect(!fm.fileExists(atPath: root.appendingPathComponent("routines.json").path))
  #expect(!fm.fileExists(atPath: root.appendingPathComponent("permissions.json").path))
  #expect(!fm.fileExists(atPath: root.appendingPathComponent("hosts.json").path))
  #expect(!fm.fileExists(atPath: root.appendingPathComponent("connectors.json").path))
  #expect(!fm.fileExists(atPath: root.appendingPathComponent("pages.json").path))
  #expect(!fm.fileExists(atPath: root.appendingPathComponent("memory-sentences.json").path))
  #expect(!fm.fileExists(atPath: root.appendingPathComponent("specs.json").path))

  // User-owned files & secure 0600 vault still initialize cleanly
  #expect(fm.fileExists(atPath: root.appendingPathComponent("Identity.md").path))
  #expect(fm.fileExists(atPath: root.appendingPathComponent("Soul.md").path))
  #expect(fm.fileExists(atPath: root.appendingPathComponent("Memory.md").path))
  let vaultPath = root.appendingPathComponent("vault.json").path
  #expect(fm.fileExists(atPath: vaultPath))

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

  let run = try #require(await store.createHarnessRun(title: "M4 Review", goal: "Check diff"))
  #expect(run.runId == "run_m4_1")

  // Reject adding agent when neither prompt nor standby mode is specified
  let rejectedEmpty = await store.addAgentToBoard(runId: "run_m4_1", specId: "spec_del_1", runtimeId: "local:opencode")
  #expect(!rejectedEmpty)

  // Accept explicit standby mode
  let standbyOk = await store.addAgentToBoard(runId: "run_m4_1", specId: "spec_del_1", runtimeId: "local:opencode", standby: true)
  #expect(standbyOk)
  #expect(store.harnessSessions.first?.state == .waiting)

  // Kill & Resume
  #expect(await store.killHarnessSession(sessionId: "hs_m4_1"))
  #expect(store.harnessSessions.first?.state == .stopped)
  #expect(await store.resumeHarnessSession(sessionId: "hs_m4_1"))
  #expect(store.harnessSessions.first?.state == .running)

  // Diff Review + line-range notes + send
  let diff = try #require(await store.fetchSessionDiff(sessionId: "hs_m4_1"))
  #expect(diff.diffIdentity == "diff_abc")
  let note = try #require(await store.addDiffNote(
    sessionId: "hs_m4_1",
    filePath: "Sources/Foo.swift",
    startLine: 2,
    endLine: 4,
    body: "Use constant instead of magic 1",
    diffIdentity: diff.diffIdentity
  ))
  #expect(note.startLine == 2 && note.endLine == 4)
  #expect(note.status == "pending")
  #expect(await store.sendDiffNotes(sessionId: "hs_m4_1"))

  // Spec DELETE
  #expect(await store.deleteSpecFromCore("spec_del_1"))

  // Core /api/status ({ name, link, gaps, error? }) & /api/packs projection
  await store.refreshCoreStatus()
  await store.fetchPacksFromCore()
  #expect(store.connectors.count == 2)
  #expect(store.connectors[0].id == "feishu-live")
  #expect(store.connectors[0].statusText == "在线")
  #expect(store.connectors[1].statusText == "补齐历史中")
  #expect(store.activePacks.map(\.id) == ["coding", "research"])

  // Policy Dials inheritance GET / PUT / DELETE with Core enums & numeric initiative
  await store.fetchPolicyDials(scopeKey: "channel:room1")
  #expect(store.policyDials?.sendMode.value == "default")
  #expect(store.policyDials?.sendMode.source == "owner")
  #expect(store.policyDials?.sendMode.revision == 2)
  #expect(store.policyDials?.initiative.value == 2)
  #expect(await store.setPolicyDial(scopeKey: "channel:room1", field: "sendMode", value: "auto-60s"))
  #expect(await store.setPolicyDial(scopeKey: "channel:room1", field: "initiative", value: 1))
  #expect(await store.resetPolicyDial(scopeKey: "channel:room1", field: "sendMode"))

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
