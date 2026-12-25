import Combine
import Foundation
import SupaMecAPI
import Testing
@testable import SupaMecClient

/// An ask stream whose words arrive with pauses, as from a real agent.
private final class SlowAnswer: URLProtocol, @unchecked Sendable {
  static let port = 18977
  override class func canInit(with request: URLRequest) -> Bool { request.url?.port == port }
  override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
  override func stopLoading() {}
  override func startLoading() {
    let path = request.url!.path
    guard path == "/api/chief/ask" else {
      let body: [String: Any] = path == "/api/sessions" ? ["sessions": [SessionFixtures.chief]] : [:]
      reply("application/json", status: path == "/api/sessions" ? 200 : 404)
      client?.urlProtocol(self, didLoad: try! JSONSerialization.data(withJSONObject: body))
      client?.urlProtocolDidFinishLoading(self)
      return
    }
    reply("text/event-stream", status: 200)
    let words = ["先回", "小林，", "再看", "合同。"]
    for (index, word) in words.enumerated() {
      DispatchQueue.global().asyncAfter(deadline: .now() + 0.4 * Double(index)) { [self] in
        client?.urlProtocol(self, didLoad: Data("event: text_delta\ndata: {\"type\":\"text_delta\",\"delta\":\"\(word)\"}\n\n".utf8))
      }
    }
  }
  private func reply(_ type: String, status: Int) {
    let response = HTTPURLResponse(url: request.url!, statusCode: status, httpVersion: nil, headerFields: ["Content-Type": type])!
    client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
  }
}

@MainActor @Test func ownerReadsAnAnswerAsItIsWrittenAndCanStopIt() async throws {
  let context = try SessionFixtures.context(port: SlowAnswer.port, using: SlowAnswer.self)
  await context.refresh()
  let chief = try #require(context.navigation.chief)
  context.navigation.open(chief.id)
  let input = context.navigation.chiefDraft(context, session: chief)
  #expect(context.desk.sendChiefMessage("今天做什么？", input: input, in: context))
  try await SessionFixtures.waitUntil { input.local.last?.text == "先回小林，" }
  #expect(input.thinking && context.desk.chiefAnswering)
  context.desk.stopChiefAnswer(input)
  #expect(!input.thinking)
  #expect(input.local.last?.text == "先回小林，\n\n" + sessionText("chief_stopped"))
}

@Test func toolNamesReadAsWhatTheyDo() {
  #expect(chiefToolSummary(["ToolSearch", "mcp__mec-core__list_obligations", "list_matters", "search_events"])
    == ["tool_find", "tool_tasks", "tool_messages"].map { sessionText($0) }.joined(separator: " → "))
  #expect(chiefToolLabel("something_new") == sessionText("tool_other"))
}

@Test func answersShowBoldTextInsteadOfItsMarks() {
  #expect(String(chiefMarkdown("**跟踪你的工作：** 看\n第二行").characters) == "跟踪你的工作： 看\n第二行")
  #expect(String(chiefMarkdown("还没写完的 **粗").characters) == "还没写完的 **粗")
}

@MainActor
@Test func chiefMainConversationStreamsAndReconcilesOnlyItsOwnTurns() async throws {
  let port = 29451
  let question = "核对 MR!17"
  let answer = "已核对 MR!17 状态。"
  MockCore.install(port: port) { method, path, _, body in
    if method == "GET" && path == "/api/sessions" {
      return MockCore.json(200, ["sessions": [SessionFixtures.chief]])
    }
    if method == "POST" && path == "/api/chief/ask", let id = body?["requestId"] as? String {
      if body?["question"] as? String == "offline" { throw URLError(.notConnectedToInternet) }
      if body?["question"] as? String == "interrupted" {
        return MockCore.json(503, ["error": "core_unavailable"])
      }
      let result = SessionFixtures.chiefAnswer(answer, requestID: id)
      let done = try JSONSerialization.data(withJSONObject: ["type": "done", "result": result])
      return MockCore.sse("""
        event: text_delta
        data: {"type":"text_delta","delta":"已核对 "}

        event: text_delta
        data: {"type":"text_delta","delta":"MR!17 状态。"}

        event: done
        data: \(String(decoding: done, as: UTF8.self))


        """)
    }
    if method == "GET" && path == "/api/sessions/chief",
       let first = MockCore.calls(port: port).first(where: { $0.path == "/api/chief/ask" }),
       let id = first.bodyJSON?["requestId"] as? String {
      let messages: [[String: Any]] = [
        ["id": id + ":user", "stream": "chief", "author": "fixture", "name": "Owner",
         "text": question, "isSelf": true, "at": 1],
        ["id": id + ":assistant", "stream": "chief", "author": "chief-spec", "name": "Chief",
         "text": answer, "isSelf": false, "at": 2, "reference": "desk/summary"],
      ]
      return MockCore.json(200, [
        "session": SessionFixtures.chief, "results": [], "related": [], "messages": messages,
      ])
    }
    return MockCore.json(404, ["error": "not found"])
  }

  let context = try SessionFixtures.context(port: port, using: MockCore.self)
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
  let calls = MockCore.calls(port: port).filter { $0.method == "POST" && $0.path == "/api/chief/ask" }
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
  let asks = MockCore.calls(port: port).filter { $0.path == "/api/chief/ask" }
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
  MockCore.install(port: port) { _, path, _, _ in
    path == "/api/sessions"
      ? MockCore.json(200, ["sessions": [SessionFixtures.chief]])
      : MockCore.json(200, ["session": SessionFixtures.chief, "messages": messages, "results": [], "related": []])
  }
  let context = try SessionFixtures.context(port: port, using: MockCore.self)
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
  MockCore.install(port: port) { method, path, _, _ in
    switch (method, path) {
    case ("GET", "/api/sessions"):
      return MockCore.json(200, ["sessions": [SessionFixtures.chief]])
    case ("POST", "/api/chief/ask"):
      return MockCore.json(200, SessionFixtures.chiefAnswer("Unrelated reply", requestID: "other"))
    case ("GET", "/api/sessions/chief"):
      let reads = MockCore.calls(port: port).filter { $0.path == path }.count
      var session = SessionFixtures.chief
      if reads > 1 { session["owner"] = "other" }
      return MockCore.json(200, ["session": session, "messages": [], "results": [], "related": []])
    default:
      return MockCore.json(404, ["error": "not found"])
    }
  }
  let context = try SessionFixtures.context(port: port, using: MockCore.self)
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
  #expect(MockCore.calls(port: port).filter { $0.method == "POST" }.count == 1)
}
