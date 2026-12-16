import AppKit
import Testing
@testable import SupaMecClient
import SupaMecAPI

@Test func receiptHintsHandleSplitFramesHeartbeatsAndBoundSize() throws {
  var parser = SSEParser(maxFrameBytes: 4096)
  let bytes = ": ping\r\n\r\nevent: ready\r\ndata: {}\r\n\r\nevent: unknown\ndata: {}\n\nevent: inbox.changed\ndata: {}\n\n"
  let names = try bytes.utf8.compactMap { try parser.consume($0) }.map { $0.name }
  #expect(names == ["ready", "unknown", "inbox.changed"])
  #expect(throws: SSEParser.Failure.frameTooLarge) {
    for _ in 0...4096 { _ = try parser.consume(65) }
  }
}

@Test func receiptLinksAcceptOnlyAnOpaqueIDAndPositiveDecision() {
  let good = "notice/" + String(repeating:"a",count:64)
  #expect(PersonalReceiptLink(id:good,decisionID:2)?.id == good)
  for invalid in [good + "/extra",good.uppercased(),"../" + good,"notice/42"] {
    #expect(PersonalReceiptLink(id:invalid,decisionID:2) == nil)
  }
  #expect(PersonalReceiptLink(id:good,decisionID:0) == nil)
}

private final class ReceiptPages: URLProtocol, @unchecked Sendable {
  static func id(_ n: Int) -> String { "notice/" + String(format:"%064x",n) }
  override class func canInit(with request: URLRequest) -> Bool { true }
  override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
  override func stopLoading() {}
  override func startLoading() {
    let url = request.url!
    let after = URLComponents(url:url,resolvingAgainstBaseURL:false)?.queryItems?.first?.value
    let count = url.port == 21801 ? 3 : 4
    let ids = (1...count).map(Self.id)
    let start = after.flatMap { ids.firstIndex(of:$0) }.map { $0+1 } ?? 0
    let valid = after == nil || ids.contains(after!)
    let items: [[String:Any]] = (start..<min(start+2,count)).map { i in
      ["id":ids[i],"owner":"fixture","decisionId":i+1,"watchId":"watch-\(i+1)","reason":"demo","deliveredAt":0,
       "evidenceRefs":[],"knowledgeRefs":[]]
    }
    let page: [String:Any] = ["items":items,"hasMore":start+2<count,"nextCursor":items.last?["id"] ?? after as Any]
    client?.urlProtocol(self,didReceive:HTTPURLResponse(url:url,statusCode:valid ? 200 : 400,httpVersion:nil,headerFields:nil)!,
                        cacheStoragePolicy:.notAllowed)
    client?.urlProtocol(self,didLoad:try! JSONSerialization.data(withJSONObject:page))
    client?.urlProtocolDidFinishLoading(self)
  }
}

@Test @MainActor func inboxBaselineDrainsAllPagesAndSubsequentSessionsOnlyAnnounceNewReceipts() async throws {
  let domain = "supamec.test." + UUID().uuidString, defaults = UserDefaults(suiteName:domain)!
  defer { defaults.removePersistentDomain(forName:domain) }
  var announced: [Int] = []
  func open(_ port: Int) throws -> (CoreInbox,LiveInbox) {
    let cfg = URLSessionConfiguration.ephemeral
    cfg.protocolClasses = [ReceiptPages.self]
    let reader = CoreInbox(client:try CoreClient(baseURL:URL(string:"http://127.0.0.1:\(port)")!,token:"sample",configuration:cfg))
    return (reader,LiveInbox(inbox:reader,defaults:defaults) { announced.append($0.decisionID) })
  }
  let (initial,first) = try open(21801)
  await first.refresh()
  #expect(initial.notices.map(\.decisionId) == [3,2,1] && announced.isEmpty)
  first.stop()
  let (resumed,second) = try open(21802)
  await second.refresh()
  await second.refresh()
  #expect(resumed.notices.map(\.decisionId) == [4,3,2,1] && announced == [4])
  second.stop()
  // A previously saved cursor from a replaced database must rebaseline the account.
  let (replaced,third) = try open(21801)
  await third.refresh()
  #expect(replaced.notices.map(\.decisionId) == [3,2,1] && announced == [4])
  third.stop()
}

@Test @MainActor func bannerFailureRetriesOnlyTheUnacknowledgedSuffix() async throws {
  let domain = "supamec.test." + UUID().uuidString, defaults = UserDefaults(suiteName:domain)!
  defer { defaults.removePersistentDomain(forName:domain) }
  let cfg = URLSessionConfiguration.ephemeral
  cfg.protocolClasses = [ReceiptPages.self]
  let reader = CoreInbox(client:try CoreClient(baseURL:URL(string:"http://127.0.0.1:21802")!,token:"sample",configuration:cfg))
  defaults.set(ReceiptPages.id(1),forKey:"v2.lastReceipt")
  var attempts: [Int] = [], accepted: [Int] = [], failOnce = true
  let sync = LiveInbox(inbox:reader,defaults:defaults) { link in
    attempts.append(link.decisionID)
    if link.decisionID == 3 && failOnce { failOnce = false; throw URLError(.timedOut) }
    accepted.append(link.decisionID)
  }
  defer { sync.stop() }
  await sync.refresh()
  #expect(accepted == [2] && defaults.string(forKey:"v2.lastReceipt") == ReceiptPages.id(2))
  await sync.refresh()
  #expect(attempts == [2,3,3,4] && accepted == [2,3,4] && !reader.liveOffline)
}
