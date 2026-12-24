import Foundation
import Testing
@testable import SupaMecAPI
@testable import SupaMecClient

private func json(_ text: String) throws -> JSONValue { try CoreJSON.decode(JSONValue.self, from: Data(text.utf8)) }

@MainActor
@Test func moneyMarksLockWhatTheAppListsAndSendOnlyChanges() throws {
  let choice = NativeMoneyChoice(
    requested: try json(#"{"egressDomains":["*.broker.com","bank.com","news.com"],"moneyDomains":["api.broker.com"]}"#),
    approved: try json(#"{"egressDomains":["bank.com","old.com"],"moneyDomains":["bank.com","old.com"]}"#)
  )
  #expect(choice.tickedDomains == ["*.broker.com", "bank.com"])
  choice.set("*.broker.com", false)
  #expect(choice.tickedDomains == ["*.broker.com", "bank.com"], "the app's own mark cannot be taken back")

  let approved = try json(#"{"egressDomains":["*.broker.com","bank.com","news.com","old.com"],"moneyDomains":["api.broker.com","bank.com","old.com"]}"#)
  #expect(choice.replacement(for: approved) == nil)
  choice.set("news.com", true)
  #expect(choice.replacement(for: approved) == ["*.broker.com", "bank.com", "news.com", "old.com"], "a mark this request does not mention stays")
  #expect(NativeMoneyChoice.requestedDomains(try json(#"["network:api.example.com","agent:scoped"]"#)) == ["api.example.com"])
}

@MainActor
@Test func unknownOutcomeComesFirstAndReachesThePageAsUnknown() throws {
  let row = try #require(NativeSurfaceActionRow.parseV2(try json("""
  {"actionLogId":"a1","actionId":"pay","outcome":"unknown","createdAt":1,
   "result":{"error":"no answer came back","_sentWrite":{"method":"POST","host":"api.bank.com","path":"/transfers"}}}
  """)))
  #expect(row.state == .unknown)
  #expect(row.sentWrite == "POST api.bank.com/transfers")
  let later = try #require(NativeSurfaceActionRow.parseV2(try json(#"{"actionLogId":"a2","actionId":"x","outcome":"scheduled_auto_undo","createdAt":9}"#)))
  #expect([later, row].sorted(by: NativeSurfaceActionRow.sort).map(\.id) == ["a1", "a2"])
  let reply = NativeSurfaceActionRow.mapV2ActionResponse(try json(#"{"actionLogId":"a1","outcome":"unknown"}"#), fallbackId: "f")
  #expect(reply["outcome"] == .string("unknown"))
  #expect(reply["status"] == .string("unknown"))
}

/// Answers an install the way Core refuses another publisher's package.
private final class PublisherRefusal: URLProtocol {
  override class func canInit(with request: URLRequest) -> Bool { true }
  override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
  override func stopLoading() {}
  override func startLoading() {
    let known = request.url!.path.hasSuffix("own") ? "null" : #""old""#
    let body = #"{"error":"came from a different publisher","code":"publisher_changed","knownKeyId":\#(known),"publisherKeyId":"new"}"#
    client?.urlProtocol(self, didReceive: HTTPURLResponse(url: request.url!, statusCode: 409, httpVersion: nil, headerFields: nil)!, cacheStoragePolicy: .notAllowed)
    client?.urlProtocol(self, didLoad: Data(body.utf8))
    client?.urlProtocolDidFinishLoading(self)
  }
}

@Test func anotherPublishersPackageTellsTheClientWhichKeysAreInvolved() async throws {
  let configuration = URLSessionConfiguration.ephemeral
  configuration.protocolClasses = [PublisherRefusal.self]
  let client = try CoreClient(baseURL: URL(string: "http://127.0.0.1:47999")!, token: "t", configuration: configuration)
  for (path, known) in [("other", "old"), ("own", nil)] as [(String, String?)] {
    await #expect(throws: CoreError.publisherChanged(CorePublisherChange(
      error: "came from a different publisher", knownKeyId: known, publisherKeyId: "new"
    ))) {
      _ = try await client.send(CoreRequest<JSONValue>(method: .post, path: ["api", path], body: JSONValue.object([:])), serverMessages: true)
    }
  }
}
