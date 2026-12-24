import Foundation
import Testing
import SupaMecAPI
@testable import SupaMecClient

final class AccountHTTP: URLProtocol, @unchecked Sendable {
  private static let lock = NSLock()
  private static var counts: [Int: Int] = [:]
  private static var held: [Int: () -> Void] = [:]
  static func release(_ port: Int) { lock.withLock { held.removeValue(forKey: port) }?() }
  static func waiting(_ port: Int) -> Bool { lock.withLock { held[port] != nil } }
  override class func canInit(with request: URLRequest) -> Bool { true }
  override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
  override func stopLoading() {}

  override func startLoading() {
    guard let url = request.url, let port = url.port, url.path == "/api/sessions" else {
      client?.urlProtocol(self, didFailWithError: URLError(.unsupportedURL))
      return
    }
    let turn = Self.lock.withLock {
      Self.counts[port, default: 0] += 1
      return Self.counts[port, default: 0]
    }
    func reply() {
      let owner = port == 22003 && turn > 1 ? "changed" : "fixture"
      func row(_ kind: String, _ id: String, _ surface: String, scenario: String) -> [String: Any] {
        ["owner": owner, "id": id, "scenario": scenario, "kind": kind, "title": id,
         "surface": surface, "attention": "quiet", "attentionCount": 0,
         "muted": false, "pinned": kind == "superagent" || kind == "brain", "updatedAt": turn,
         "avatar": ["kind": "monogram", "text": String(id.prefix(1)).uppercased(), "color": "#264673"]]
      }
      var rows = [
        row("superagent", "chief", "builtin:chief", scenario: "chief"),
        row("person", "person", "builtin:conversation", scenario: "work"),
        row("assistant", "assistant", "builtin:assistant", scenario: "assistant"),
        row("brain", "brain", "builtin:brain", scenario: "brain"),
      ]
      rows[2]["specId"] = "writer"
      if port == 22004 && turn > 1 { rows[1]["owner"] = "other" }
      if port == 22005 && turn > 1 { rows.remove(at: 1) }
      let body = try! JSONSerialization.data(withJSONObject: ["sessions": rows])
      let code = port == 22001 && turn == 2 ? 403 : 200
      let response = HTTPURLResponse(url: url, statusCode: code, httpVersion: "HTTP/1.1", headerFields: nil)!
      client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
      client?.urlProtocol(self, didLoad: body)
      client?.urlProtocolDidFinishLoading(self)
    }
    if turn == 2 && (port == 22001 || port == 22002) {
      Self.lock.withLock { Self.held[port] = reply }
    } else {
      reply()
    }
  }
}

private func accountClient(_ port: Int) throws -> CoreClient {
  let config = URLSessionConfiguration.ephemeral
  config.protocolClasses = [AccountHTTP.self]
  return try CoreClient(baseURL: URL(string: "http://127.0.0.1:\(port)")!, token: "fixture", configuration: config)
}

private func untilHeld(_ port: Int) async throws {
  for _ in 0..<100 {
    if AccountHTTP.waiting(port) { return }
    try await Task.sleep(for: .milliseconds(10))
  }
  throw URLError(.timedOut)
}

@Test @MainActor func lateDenialCannotReplaceTheLatestSessionList() async throws {
  let client = try accountClient(22001)
  let navigation = SessionNavigation()
  await navigation.reload(client)
  navigation.open("person")
  let pending = Task { await navigation.reload(client) }
  try await untilHeld(22001)
  await navigation.reload(client)
  AccountHTTP.release(22001)
  await pending.value
  #expect(navigation.current?.id == "person")
  #expect(navigation.current?.updatedAt == 3)
  #expect(!navigation.failed)
}

@Test @MainActor func suspensionDiscardsLateSessionHistory() async throws {
  let client = try accountClient(22002)
  let navigation = SessionNavigation()
  await navigation.reload(client)
  navigation.open("person")
  let pending = Task { await navigation.reload(client) }
  try await untilHeld(22002)
  navigation.clear()
  AccountHTTP.release(22002)
  await pending.value
  #expect(navigation.current == nil && navigation.rows.isEmpty)
}

@Test @MainActor func accountSwitchResetsSelectionEvenWithTheSameRowKeys() async throws {
  let context = try SessionFixtures.context(port: 22003, using: AccountHTTP.self)
  let navigation = context.navigation
  await context.refresh()
  let chief = try #require(navigation.current)
  let draft = navigation.chiefDraft(context, session: chief)
  draft.text = "Private note"
  navigation.openLibrary("person", files: [URL(fileURLWithPath: "/fixture/document")])
  try #require(navigation.current?.id == "person" && navigation.sheet == .knowledge("person"))
  #expect(navigation.files(for: "person").count == 1)
  await context.refresh()
  let current = try #require(navigation.current)
  #expect(current.owner == "changed")
  #expect(current.kind == .superagent && navigation.sheet == nil)
  #expect(!draft.isCurrent(context))
  let fresh = navigation.chiefDraft(context, session: current)
  #expect(fresh !== draft && fresh.text.isEmpty)
  navigation.open("person")
  navigation.sheet = .knowledge("person")
  #expect(navigation.files(for: "person").isEmpty)
}

@Test @MainActor func mixedOwnersClearEveryVisibleSession() async throws {
  let client = try accountClient(22004)
  let navigation = SessionNavigation()
  await navigation.reload(client)
  navigation.open("person")
  await navigation.reload(client)
  #expect(navigation.failed && navigation.current == nil && navigation.rows.isEmpty)
}

@Test @MainActor func removingSourceClosesItsLibrary() async throws {
  let client = try accountClient(22005)
  let navigation = SessionNavigation()
  await navigation.reload(client)
  navigation.open("person")
  navigation.sheet = .knowledge("person")
  await navigation.reload(client)
  #expect(navigation.current?.kind == .superagent && navigation.sheet == nil)
}

@Test @MainActor func dragTargetIsAnAssistantSpec() async throws {
  let context = try SessionFixtures.context(port: 22006, using: AccountHTTP.self)
  let store = context.store
  await context.refresh()
  store.requestDispatch(specId: "writer", episodeId: "ep-linked")
  #expect(store.pendingDispatch?.specId == "writer" && store.pendingDispatch?.episodeId == "ep-linked")
  #expect(store.navigation.current?.id == "assistant")
  #expect(store.navigation.current?.surface == "builtin:assistant")
  store.openSession("execution-id")
  #expect(store.navigation.selection == .execution("execution-id"))
  store.navigation.backFromExecution()
  #expect(store.navigation.current?.specId == "writer")
}
