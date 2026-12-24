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
