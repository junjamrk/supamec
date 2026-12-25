import Foundation
import SupaMecAPI
import Testing
@testable import SupaMecClient

enum SessionFixtures {
  @MainActor
  static func context(port: Int, using mock: URLProtocol.Type) throws -> SessionContext {
    let configuration = URLSessionConfiguration.ephemeral
    configuration.protocolClasses = [mock]
    let store = SuperAgentStore(
      rootDirectory: FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString),
      autoProbe: false, vaultStorage: InMemoryVaultStorage(),
      coreBaseURL: URL(string: "http://127.0.0.1:\(port)"), bearerToken: "session-fixture",
      urlSessionConfiguration: configuration, demoMode: false
    )
    let client = try #require(store.transport.client)
    return SessionContext(reader: CoreInbox(client: client, superAgent: store), navigation: store.navigation)
  }

  static let chief: [String: Any] = [
    "owner": "fixture", "id": "chief", "scenario": "chief", "kind": "superagent", "title": "Chief",
    "surface": "builtin:chief", "attention": "quiet", "attentionCount": 0, "specId": "chief-spec",
    "muted": false, "pinned": true, "updatedAt": 1,
    "avatar": ["kind": "monogram", "text": "C", "color": "#264673"],
  ]

  static func chiefAnswer(_ answer: String, requestID: String) -> [String: Any] {
    [
      "requestId": requestID, "answer": answer, "citations": ["desk/summary"], "model": "fixture",
      "stoppedReason": "completed", "draftKeys": [], "toolCalls": [],
      "meter": [
        "turns": 1, "maxTurns": 4, "inputTokens": 8, "cachedInputTokens": 0,
        "outputTokens": 5, "totalTokens": 13, "maxTotalTokens": 256, "elapsedMs": 10, "timeoutMs": 30000,
      ],
    ]
  }

  @MainActor
  static func waitUntil(_ complete: () -> Bool) async throws {
    for _ in 0..<200 {
      if complete() { return }
      try await Task.sleep(for: .milliseconds(10))
    }
    throw URLError(.timedOut)
  }
}

/// A stand-in Core: answers per port and records every request.
final class MockCore: URLProtocol, @unchecked Sendable {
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
