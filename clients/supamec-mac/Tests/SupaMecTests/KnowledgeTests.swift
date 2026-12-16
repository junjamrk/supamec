import AppKit
import Testing
@testable import SupaMecClient
import SupaMecAPI

private final class KnowledgeService: URLProtocol, @unchecked Sendable {
  private static let lock = NSLock()
  private static var posts: [Int: [[String: Any]]] = [:]
  private static var gets: [Int: Int] = [:]
  static func writes(_ port: Int) -> [[String: Any]] { lock.withLock { posts[port] ?? [] } }
  override class func canInit(with request: URLRequest) -> Bool { true }
  override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
  override func stopLoading() {}
  override func startLoading() {
    guard let url = request.url, let port = url.port, request.value(forHTTPHeaderField: "X-MEC-Token") == "fixture" else {
      client?.urlProtocol(self, didFailWithError: URLError(.badURL)); return
    }
    func reply(_ status: Int, _ body: [String: Any] = [:]) {
      let response = HTTPURLResponse(url: url, statusCode: status, httpVersion: nil, headerFields: nil)!
      client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
      client?.urlProtocol(self, didLoad: try! JSONSerialization.data(withJSONObject: body))
      client?.urlProtocolDidFinishLoading(self)
    }
    let encoded = URLComponents(url: url, resolvingAgainstBaseURL: false)!.percentEncodedPath
    let path = "/api/knowledge/a%2Fb%40c%23d"
    let version: [String: Any] = ["id":"a/b@c#d","project":"A","subject":"approval","value":"172800000","revision":1,
      "validFrom":0,"validTo":NSNull(),"recordedAt":0,"source":["kind":"document","ref":"doc/A","version":"1","anchor":"window"]]
    guard encoded == path || encoded == path + "/revisions" else { reply(404); return }
    if request.httpMethod == "GET" {
      guard url.query == "revision=1" || url.query == nil else { reply(404); return }
      if port == 21504 || port == 21505 {
        let count = Self.lock.withLock { Self.gets[port,default:0] += 1; return Self.gets[port]! }
        if count > 2 { reply(403); return }
        var item = version
        item["source"] = ["kind":"document","ref":"doc/A","version":"commit-1","anchor":"L5-L5"]
        let excerpt: [String:Any] = ["heading":"灰度观察","text":"观察期为 48 小时。","startLine":5,"endLine":port == 21504 ? 5 : 2]
        reply(200,["version":item,"canEdit":false,"valueKind":"duration_ms","currentRevision":1,"excerpt":excerpt]); return
      }
      reply(200,["version":version,"canEdit":true,"valueKind":"duration_ms","currentRevision":1,"previousRevision":NSNull()]); return
    }
    guard encoded == path + "/revisions", request.httpMethod == "POST",
          request.value(forHTTPHeaderField:"Content-Type") == "application/json" else { reply(405); return }
    var bytes = request.httpBody ?? Data()
    if bytes.isEmpty, let stream = request.httpBodyStream {
      stream.open()
      defer { stream.close() }
      var buf = [UInt8](repeating: 0, count: 1024)
      while true {
        let n = stream.read(&buf, maxLength: buf.count)
        if n <= 0 { break }
        bytes.append(contentsOf: buf.prefix(n))
      }
    }
    guard let body = (try? JSONSerialization.jsonObject(with: bytes)) as? [String:Any] else { reply(400); return }
    let count = Self.lock.withLock { Self.posts[port,default:[]].append(body); return Self.posts[port]!.count }
    if port == 21502 { reply(404); return }
    if port == 21503 { reply(409); return }
    if count == 1 { client?.urlProtocol(self,didFailWithError: URLError(.networkConnectionLost)); return }
    var newVersion = version
    newVersion["revision"] = 2
    newVersion["value"] = body["value"]
    reply(200,["version":newVersion,"impact":["watches":["watch-A"],"drafts":[],"decisions":[42]]])
  }
}

@MainActor @Test func documentDisclosureChecksTheCitedRevisionAgainAndDropsRevokedPassages() async throws {
  #expect(KnowledgeCorrectionEditor.displayedRevision(String(repeating:"1234abcd",count:5)) == "1234abcd1234")
  #expect(KnowledgeCorrectionEditor.displayedRevision("signed-release-7") == "signed-release-7")
  let model = try inspection(21504)
  await model.load()
  #expect(model.visibleExcerpt == nil && model.detail?.excerpt?.startLine == 5)
  await model.toggleExcerpt()
  #expect(model.visibleExcerpt?.text == "观察期为 48 小时。")
  #expect(model.visibleExcerpt?.lineRange(english:false) == "第 5 行")
  model.hideExcerpt()
  #expect(model.visibleExcerpt == nil)
  await model.toggleExcerpt()
  #expect(model.visibleExcerpt == nil && model.detail == nil && model.error == .forbidden)
  let invalid = try inspection(21505)
  await invalid.load()
  #expect(invalid.detail == nil && invalid.error == .badResponse)
}

@MainActor private func inspection(_ port: Int) throws -> KnowledgeInspection {
  let cfg = URLSessionConfiguration.ephemeral
  cfg.protocolClasses = [KnowledgeService.self]
  return try KnowledgeInspection(reference: #require(KnowledgeReference("a/b@c#d@1")),
    api: CoreClient(baseURL: URL(string:"http://127.0.0.1:" + String(port))!, token:"fixture", configuration:cfg))
}

@MainActor @Test func historicalKnowledgeReadAndRetriedOwnerEditKeepTheSameRequestID() async throws {
  for ref in ["x", "@1", "x@0", "x@01", "x@9007199254740992", "x@+2"] { #expect(KnowledgeReference(ref) == nil) }
  let model = try inspection(21501)
  await model.load()
  #expect(model.detail?.version.value == "172800000" && model.detail?.valueKind == "duration_ms")
  #expect(KnowledgeService.writes(21501).isEmpty)
  await model.save("259200000")
  #expect(model.receipt == nil && model.error == .unavailable)
  await model.save("259200000")
  #expect(model.receipt?.version.revision == 2 && model.detail?.version.revision == 1)
  let writes = KnowledgeService.writes(21501)
  try #require(writes.count == 2)
  #expect(Set(writes[0].keys) == ["baseRevision","value","requestId"])
  #expect(writes[0]["requestId"] as? String == writes[1]["requestId"] as? String)
}

@MainActor @Test func rejectedKnowledgeEditsRespectAccessAndVersionConflict() async throws {
  let revoked = try inspection(21502)
  await revoked.load()
  await revoked.save("259200000")
  #expect(revoked.detail == nil && revoked.receipt == nil && revoked.error == .missing)
  let raced = try inspection(21503)
  await raced.load()
  await raced.save("259200000")
  #expect(raced.detail?.version.revision == 1 && raced.receipt == nil && raced.error == .badStatus(409))
}
