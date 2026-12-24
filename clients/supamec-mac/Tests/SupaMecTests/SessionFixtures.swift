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
