import AppKit
import Combine
import Testing
@testable import SupaMecClient
import SupaMecAPI

final class M4MockCoreProtocol: URLProtocol, @unchecked Sendable {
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
  private static var handlers: [Int: (String, String, String?, [String: Any]?) throws -> MockReply] = [:]

  static func install(port: Int, handler: @escaping (String, String, String?, [String: Any]?) throws -> MockReply) {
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
    let reply: MockReply
    do {
      reply = try handler?(method, url.path, url.query, json) ?? Self.json(404, ["error": "not found"])
    } catch {
      client?.urlProtocol(self, didFailWithError: error)
      return
    }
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

func makeM4TempDir() throws -> URL {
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

  #expect(SuperAgentSpec.sandboxTier(for: "local:opencode", sandbox: .readOnly) == "srt")
  #expect(SuperAgentSpec.sandboxTier(for: "local:pty", sandbox: .workspaceWrite) == "srt")
  #expect(SuperAgentSpec.sandboxTier(for: "local:microvm", sandbox: .readOnly) == "microvm")
  #expect(SuperAgentSpec.sandboxTier(for: "local:codex", sandbox: .readOnly) == "seatbelt_ro")
  #expect(SuperAgentSpec.sandboxTier(for: "local:claude", sandbox: .workspaceWrite) == "seatbelt_rw")
}

@MainActor
@Test func chiefMainConversationStreamsAndReconcilesOnlyItsOwnTurns() async throws {
  let port = 29451
  let question = "核对 MR!17"
  let answer = "已核对 MR!17 状态。"
  M4MockCoreProtocol.install(port: port) { method, path, _, body in
    if method == "GET" && path == "/api/sessions" {
      return M4MockCoreProtocol.json(200, ["sessions": [SessionFixtures.chief]])
    }
    if method == "POST" && path == "/api/chief/ask", let id = body?["requestId"] as? String {
      if body?["question"] as? String == "offline" { throw URLError(.notConnectedToInternet) }
      if body?["question"] as? String == "interrupted" {
        return M4MockCoreProtocol.json(503, ["error": "core_unavailable"])
      }
      let result = SessionFixtures.chiefAnswer(answer, requestID: id)
      let done = try JSONSerialization.data(withJSONObject: ["type": "done", "result": result])
      return M4MockCoreProtocol.sse("""
        event: text_delta
        data: {"type":"text_delta","delta":"已核对 "}

        event: text_delta
        data: {"type":"text_delta","delta":"MR!17 状态。"}

        event: done
        data: \(String(decoding: done, as: UTF8.self))


        """)
    }
    if method == "GET" && path == "/api/sessions/chief",
       let first = M4MockCoreProtocol.calls(port: port).first(where: { $0.path == "/api/chief/ask" }),
       let id = first.bodyJSON?["requestId"] as? String {
      let messages: [[String: Any]] = [
        ["id": id + ":user", "stream": "chief", "author": "fixture", "name": "Owner",
         "text": question, "isSelf": true, "at": 1],
        ["id": id + ":assistant", "stream": "chief", "author": "chief-spec", "name": "Chief",
         "text": answer, "isSelf": false, "at": 2, "reference": "desk/summary"],
      ]
      return M4MockCoreProtocol.json(200, [
        "session": SessionFixtures.chief, "results": [], "related": [], "messages": messages,
      ])
    }
    return M4MockCoreProtocol.json(404, ["error": "not found"])
  }

  let context = try SessionFixtures.context(port: port, using: M4MockCoreProtocol.self)
  await context.refresh()
  let chief = try #require(context.navigation.current)
  let input = context.navigation.chiefDraft(context, session: chief)
  let desk = context.desk
  var streamed: [String] = []
  let subscription = input.$local.sink { messages in
    if let last = messages.last, !last.own { streamed.append(last.text) }
  }
  defer { subscription.cancel() }

  try #require(desk.sendChiefMessage(question, input: input, in: context))
  #expect(!desk.sendChiefMessage("duplicate", input: input, in: context))
  try await SessionFixtures.waitUntil { !input.thinking }
  let calls = M4MockCoreProtocol.calls(port: port).filter { $0.method == "POST" && $0.path == "/api/chief/ask" }
  #expect(calls.count == 1)
  let body = try #require(calls.first?.bodyJSON)
  #expect(Set(body.keys) == ["question", "mainConversation", "requestId", "stream"])
  #expect(body["question"] as? String == question)
  #expect(body["mainConversation"] as? Bool == true && body["stream"] as? Bool == true)
  let id = try #require(body["requestId"] as? String)
  #expect(UUID(uuidString: id) != nil)
  #expect(streamed.contains("已核对 ") && streamed.last == answer)
  #expect(input.history.map(\.id) == [id + ":user", id + ":assistant"])
  #expect(input.local.isEmpty && input.loadFailure == nil)
  #expect(input.messages.map(\.text) == [question, answer])
  #expect(input.messages.last?.isOfflineError == false && desk.chiefOfflineError == nil)

  try #require(desk.sendChiefMessage("interrupted", input: input, in: context))
  try await SessionFixtures.waitUntil { !input.thinking }
  #expect(desk.chiefOfflineError == sessionText("macDeskStreamError"))
  #expect(input.messages.last?.text == desk.chiefOfflineError)
  #expect(input.messages.last?.isOfflineError == false)

  try #require(desk.sendChiefMessage("offline", input: input, in: context))
  try await SessionFixtures.waitUntil { !input.thinking }
  #expect(desk.chiefOfflineError == sessionText("macDeskCoreOffline"))
  #expect(input.messages.last?.text == desk.chiefOfflineError)
  #expect(input.messages.last?.isOfflineError == true)
  let asks = M4MockCoreProtocol.calls(port: port).filter { $0.path == "/api/chief/ask" }
  #expect(asks.count == 3)
  #expect(Set(asks.compactMap { $0.bodyJSON?["requestId"] as? String }).count == 3)
  #expect(asks.allSatisfy { $0.bodyJSON?["history"] == nil && $0.bodyJSON?["sessionId"] == nil })

  desk.privacyMasked = true
  #expect(!desk.sendChiefMessage("hidden", input: input, in: context))
  desk.privacyMasked = false
  #expect(!desk.sendChiefMessage("stale", input: input, in: context))
  let fresh = context.navigation.chiefDraft(context, session: chief)
  #expect(fresh !== input && fresh.messages.isEmpty)
}

@MainActor
@Test func chiefHistoryKeepsMessagesTheChiefSentWithoutAQuestion() async throws {
  let port = 29497
  let row = { (id: String, text: String, own: Bool) -> [String: Any] in
    ["id": id, "stream": "chief", "author": own ? "fixture" : "chief-spec", "name": "x", "text": text, "isSelf": own, "at": 1]
  }
  var built = row("app_build:b1:assistant", "Stock Watch is ready", false)
  built["appPreview"] = [
    "appId": "stock-watch", "name": "Stock Watch", "description": "Quotes", "tabs": [["id": "watch", "title": "Watchlist"]],
    "snapshotSha256": String(repeating: "a", count: 64), "previewUrl": "/api/apps/v2/stock-watch/preview?tab=watch",
  ]
  let messages = [row("q1:user", "Build a stock app", true), row("q1:assistant", "On it", false), built]
  M4MockCoreProtocol.install(port: port) { _, path, _, _ in
    path == "/api/sessions"
      ? M4MockCoreProtocol.json(200, ["sessions": [SessionFixtures.chief]])
      : M4MockCoreProtocol.json(200, ["session": SessionFixtures.chief, "messages": messages, "results": [], "related": []])
  }
  let context = try SessionFixtures.context(port: port, using: M4MockCoreProtocol.self)
  await context.refresh()
  let input = context.navigation.chiefDraft(context, session: try #require(context.navigation.current))
  await context.desk.reloadChiefMessages(input, in: context)
  #expect(input.loadFailure == nil)
  #expect(input.messages.map(\.text) == ["Build a stock app", "On it", "Stock Watch is ready"])
  #expect(input.messages.last?.appPreview?.appId == "stock-watch")
}

@MainActor
@Test func chiefRejectsMismatchedResponsesAndClearsDraftOnForeignHistory() async throws {
  let port = 29498
  M4MockCoreProtocol.install(port: port) { method, path, _, _ in
    switch (method, path) {
    case ("GET", "/api/sessions"):
      return M4MockCoreProtocol.json(200, ["sessions": [SessionFixtures.chief]])
    case ("POST", "/api/chief/ask"):
      return M4MockCoreProtocol.json(200, SessionFixtures.chiefAnswer("Unrelated reply", requestID: "other"))
    case ("GET", "/api/sessions/chief"):
      let reads = M4MockCoreProtocol.calls(port: port).filter { $0.path == path }.count
      var session = SessionFixtures.chief
      if reads > 1 { session["owner"] = "other" }
      return M4MockCoreProtocol.json(200, ["session": session, "messages": [], "results": [], "related": []])
    default:
      return M4MockCoreProtocol.json(404, ["error": "not found"])
    }
  }
  let context = try SessionFixtures.context(port: port, using: M4MockCoreProtocol.self)
  await context.refresh()
  let chief = try #require(context.navigation.current)
  let input = context.navigation.chiefDraft(context, session: chief)
  try #require(context.desk.sendChiefMessage("Check status", input: input, in: context))
  try await SessionFixtures.waitUntil { !input.thinking }
  #expect(input.messages.map(\.text) == ["Check status", sessionText("macDeskStreamError")])
  #expect(input.loadFailure == nil)
  input.text = "Private draft"
  await context.desk.reloadChiefMessages(input, in: context)
  #expect(input.accessDenied && input.text.isEmpty && input.messages.isEmpty)
  #expect(!context.desk.sendChiefMessage("blocked", input: input, in: context))
  #expect(M4MockCoreProtocol.calls(port: port).filter { $0.method == "POST" }.count == 1)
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
          "autonomyLevel": ["value": overridden ? "auto_undo" : "ask", "source": overridden ? "channel:room1" : "owner", "revision": 2],
          "initiative": ["value": 2, "source": "owner", "revision": 1],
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

  let rejectedEmpty = await store.harness.addAgentToBoard(runId: "run_m4_1", specId: "spec_del_1", runtimeId: "local:opencode")
  #expect(!rejectedEmpty)

  let standbyOk = await store.harness.addAgentToBoard(runId: "run_m4_1", specId: "spec_del_1", runtimeId: "local:opencode", standby: true)
  #expect(standbyOk)
  #expect(store.harness.harnessSessions.first?.state == .waiting)

  #expect(await store.harness.killHarnessSession(sessionId: "hs_m4_1"))
  #expect(store.harness.harnessSessions.first?.state == .stopped)
  #expect(await store.harness.resumeHarnessSession(sessionId: "hs_m4_1"))
  #expect(store.harness.harnessSessions.first?.state == .running)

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

  #expect(await store.harness.deleteSpecFromCore("spec_del_1"))

  await store.policy.refreshCoreStatus()
  await store.policy.fetchPacksFromCore()
  #expect(store.policy.connectors.count == 2)
  #expect(store.policy.connectors[0].id == "feishu-live")
  #expect(store.policy.connectors[0].statusText == "在线")
  #expect(store.policy.connectors[1].statusText == "补齐历史中")
  #expect(store.policy.activePacks.map(\.id) == ["coding", "research"])

  await store.policy.fetchPolicyDials(scopeKey: "channel:room1")
  #expect(store.policy.policyDials?.autonomyLevel.value == "ask")
  #expect(store.policy.policyDials?.autonomyLevel.source == "owner")
  #expect(store.policy.policyDials?.autonomyLevel.revision == 2)
  #expect(store.policy.policyDials?.initiative.value == 2)
  #expect(await store.policy.setPolicyDial(scopeKey: "channel:room1", field: "autonomyLevel", value: "auto_undo"))
  #expect(await store.policy.setPolicyDial(scopeKey: "channel:room1", field: "initiative", value: 1))
  #expect(await store.policy.resetPolicyDial(scopeKey: "channel:room1", field: "autonomyLevel"))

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
  M4MockCoreProtocol.install(port: port) { method, path, _, body in
    if method == "GET" && path == "/api/sessions" {
      return M4MockCoreProtocol.json(200, ["sessions": [SessionFixtures.chief]])
    }
    if method == "GET" && path == "/api/ledger" {
      let item: [String: Any] = [
        "id": "task", "owner": "fixture", "state": "pending_me", "actionVersion": "v1",
        "systemOfRecord": "chat", "conclusion": "Review release", "history": [],
      ]
      return M4MockCoreProtocol.json(200, ["pending_me": [item], "waiting_other": [], "done_today": [], "life": []])
    }
    if method == "GET" && path == "/api/health" {
      return M4MockCoreProtocol.json(200, ["ok": true])
    }
    if method == "POST" && path == "/api/outbound/ik_vis_1/visible" {
      return M4MockCoreProtocol.json(200, ["ok": true, "visibleAt": 1700000000000])
    }
    if method == "POST" && path == "/api/funnel/cand_1/feedback" {
      return M4MockCoreProtocol.json(200, ["ok": true, "action": body?["action"] as? String ?? "promote"])
    }
    if method == "POST" && path == "/api/presence" {
      return M4MockCoreProtocol.json(200, ["ok": true])
    }
    if method == "POST" && path == "/api/chief/ask", let id = body?["requestId"] as? String {
      let revised = body?["sensitivity"] as? String == "l4" ? "Private revision" : "Normal revision"
      return M4MockCoreProtocol.json(200, SessionFixtures.chiefAnswer(revised, requestID: id))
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

  let context = try SessionFixtures.context(port: port, using: M4MockCoreProtocol.self)
  defer { context.reader.closeSessionWorkspace() }
  await context.refresh()
  context.navigation.showDesk()
  let client = context.client
  let desk = context.desk
  await desk.refresh()
  desk.presentOutboundUndoToast(idempotencyKey: "ik_vis_1", text: "Auto 60s")
  let undo = try #require(desk.pendingUndo)
  #expect(undo.idempotencyKey == "ik_vis_1" && undo.duration == 60)
  #expect(!M4MockCoreProtocol.calls(port: port).contains { $0.path == "/api/outbound/ik_vis_1/visible" })

  desk.reportOutboundVisibleIfNeeded(undo)
  desk.reportOutboundVisibleIfNeeded(undo)
  for _ in 0..<25 {
    if M4MockCoreProtocol.calls(port: port).contains(where: { $0.path == "/api/outbound/ik_vis_1/visible" }) { break }
    try await Task.sleep(nanoseconds: 20_000_000)
  }
  let visCalls = M4MockCoreProtocol.calls(port: port).filter { $0.path == "/api/outbound/ik_vis_1/visible" }
  #expect(visCalls.count == 1)
  #expect(visCalls.first?.method == "POST")
  desk.cancelUndo(runCancel: false)

  // Funnel feedback contract verification
  let fbReq = CoreRequest<JSONValue>(
    method: .post,
    path: ["api", "funnel", "cand_1", "feedback"],
    body: SendFunnelFeedbackBody(action: .promote)
  )
  let fbReply = try await client.send(fbReq)
  #expect(fbReply["action"]?.stringValue == "promote")
  let fbCall = try #require(M4MockCoreProtocol.calls(port: port).first { $0.path == "/api/funnel/cand_1/feedback" })
  #expect((fbCall.bodyJSON?["action"] as? String) == "promote")

  let preference = "superagent.ownerSensitivityL4"
  let saved = UserDefaults.standard.object(forKey: preference)
  defer { UserDefaults.standard.set(saved, forKey: preference) }
  for (sensitive, expected) in [(true, "Private revision"), (false, "Normal revision")] {
    desk.ownerSensitivityL4 = sensitive
    let episode = try #require(desk.selectedEpisode)
    try #require(desk.rewriteDraftViaChief(episode: episode, instruction: "Make concise"))
    try await SessionFixtures.waitUntil { desk.rewriteGeneration == nil }
    #expect(desk.rewriteError == nil && desk.selectedEpisode?.plainDraftText == expected)
    let call = try #require(M4MockCoreProtocol.calls(port: port).last { $0.path == "/api/chief/ask" })
    let body = try #require(call.bodyJSON)
    #expect(body["sensitivity"] as? String == (sensitive ? "l4" : "normal"))
    #expect(body["mainConversation"] == nil && body["history"] == nil && body["sessionId"] == nil)
    #expect(UUID(uuidString: body["requestId"] as? String ?? "") != nil)
    let prompt = try #require(body["question"] as? String)
    #expect(prompt.contains("Make concise") && prompt.contains(episode.plainDraftText.isEmpty ? episode.title : episode.plainDraftText))
  }
  #expect(M4MockCoreProtocol.calls(port: port).filter { $0.path == "/api/chief/ask" }.count == 2)

  // OS Presence probe
  let probe = StateProbe(client: client)
  await probe.reportNow()
  let presCall = try #require(M4MockCoreProtocol.calls(port: port).first { $0.method == "POST" && $0.path == "/api/presence" })
  #expect(presCall.bodyJSON?["idle"] != nil)
  #expect(presCall.bodyJSON?["inMeeting"] != nil)
  #expect(presCall.bodyJSON?["updatedAt"] != nil)
}

@MainActor
@Test func autoUndoIsBoundToTheVisibleSessionCardAndDraftVersion() async throws {
  let port = 29454
  let stream = "ref:channel/local/conversation/room_auto"
  let room: [String: Any] = [
    "id": "room", "owner": "fixture", "scenario": "work", "kind": "person", "title": "Peer",
    "surface": "builtin:conversation", "attention": "needs", "attentionCount": 1,
    "canDeliver": true, "level": "auto_undo", "streams": [stream],
    "pinned": false, "muted": false, "updatedAt": 1,
    "avatar": ["kind": "monogram", "text": "P", "color": "#264673"],
  ]
  let card: [String: Any] = [
    "id": "auto-1", "version": 2, "level": "auto_undo", "channel": "needs", "messageId": "msg-1",
    "state": "draft", "text": "Release update", "redLines": [], "createdAt": 1,
    "undo": ["phase": "waiting", "remainingMs": 60_000, "visibleMs": 0],
  ]
  let decisionPath = "/api/sessions/room/deliveries/auto-1/decision"
  M4MockCoreProtocol.install(port: port) { method, path, _, body in
    switch (method, path) {
    case ("GET", "/api/sessions"):
      return M4MockCoreProtocol.json(200, ["sessions": [SessionFixtures.chief, room]])
    case ("GET", "/api/stop"):
      return M4MockCoreProtocol.json(200, ["owner": "fixture", "stopped": false, "on": false, "updatedAt": 1])
    case ("GET", "/api/sessions/room"):
      let message: [String: Any] = [
        "id": "msg-1", "stream": stream, "author": "peer", "name": "Peer",
        "text": "Ready?", "isSelf": false, "at": 1,
      ]
      var detail: [String: Any] = ["session": room, "messages": [message], "related": [], "results": []]
      let rejected = M4MockCoreProtocol.calls(port: port).contains {
        $0.path == decisionPath && $0.bodyJSON?["decision"] as? String == "reject"
      }
      if !rejected { detail["delivery"] = card }
      return M4MockCoreProtocol.json(200, detail)
    case ("POST", decisionPath):
      var updated = card
      if body?["decision"] as? String == "visible" {
        updated["undo"] = ["phase": "counting", "remainingMs": 58_200, "visibleMs": 1_800]
      } else if body?["decision"] as? String == "reject" {
        updated["state"] = "denied"
        updated["undo"] = nil
      } else {
        return M4MockCoreProtocol.json(400, ["error": "unexpected decision"])
      }
      return M4MockCoreProtocol.json(200, updated)
    default:
      return M4MockCoreProtocol.json(404, ["error": "unexpected"])
    }
  }

  let context = try SessionFixtures.context(port: port, using: M4MockCoreProtocol.self)
  await context.refresh()
  context.navigation.open("room")
  await context.desk.refreshFrozenState()
  let row = try #require(context.navigation.current)
  let model = NativeRoomModel(context: context, session: row)
  _ = NSApplication.shared
  let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 420, height: 180),
                        styleMask: .borderless, backing: .buffered, defer: true)
  defer { model.suspend(); window.orderOut(nil) }
  model.visibility.host = window.contentView
  model.load()
  await model.operation?.value
  let draft = try #require(model.detail?.delivery)
  #expect(draft.id == "auto-1" && draft.undo?.remainingMs == 60_000)
  #expect(draft.undo?.phase == .waiting && model.canSend)
  model.tickUndo()
  #expect(model.undoPaused && model.pulse == nil)
  #expect(!M4MockCoreProtocol.calls(port: port).contains { $0.method == "POST" })

  let button = NativeRoomUndoButton.Coordinator(draft)
  button.room = model
  var changed = draft
  changed.version += 1
  #expect(!button.matches(changed))
  changed = draft
  changed.messageId = "later-message"
  #expect(!button.matches(changed))

  let counting = try await context.client.send(CoreAPI.decideDelivery(
    sessionId: row.id, deliveryId: draft.id, .init(decision: .visible, version: draft.version, continuousMs: 1800)
  ))
  #expect(counting.undo?.phase == .counting && counting.undo?.remainingMs == 58_200)
  #expect(button.matches(counting))
  model.updateCard(counting)
  button.undo()
  await model.operation?.value
  try await SessionFixtures.waitUntil { !model.busy }
  #expect(model.detail?.session.id == "room" && model.detail?.delivery == nil)
  let posts = M4MockCoreProtocol.calls(port: port).filter { $0.method == "POST" }
  try #require(posts.map(\.path) == [decisionPath, decisionPath])
  #expect(posts.compactMap { $0.bodyJSON?["decision"] as? String } == ["visible", "reject"])
  #expect(posts.allSatisfy { $0.bodyJSON?["version"] as? Int == 2 })
  #expect(posts[0].bodyJSON?["continuousMs"] as? Int == 1800 && posts[1].bodyJSON?["continuousMs"] == nil)
}
