import AppKit
import Testing
@testable import SupaMecClient
import SupaMecAPI

private final class AccountHTTP: URLProtocol, @unchecked Sendable {
  static let account=String(repeating:"a",count:64), session=String(repeating:"b",count:64)
  private static let lock=NSLock()
  private static var counts:[String:Int]=[:]
  private static var held:[Int:()->Void]=[:]
  static func release(_ port:Int) { lock.withLock { held.removeValue(forKey:port) }?() }
  static func waiting(_ port:Int) -> Bool { lock.withLock { held[port] != nil } }
  override class func canInit(with request:URLRequest)->Bool { true }
  override class func canonicalRequest(for request:URLRequest)->URLRequest { request }
  override func stopLoading() {}
  override func startLoading() {
    let url=request.url!,port=url.port!
    func reply(_ code:Int,_ fields:[String:Any]) {
      let response=HTTPURLResponse(url:url,statusCode:code,httpVersion:"HTTP/1.1",headerFields:nil)!
      client?.urlProtocol(self,didReceive:response,cacheStoragePolicy:.notAllowed)
      client?.urlProtocol(self,didLoad:try! JSONSerialization.data(withJSONObject:fields))
      client?.urlProtocolDidFinishLoading(self)
    }
    let common:[String:Any]=["enabled":true,"account":Self.account,"session":Self.session]
    if url.lastPathComponent=="chats" {
      reply(200,common.merging(["items":[["id":"oc_a","name":"A","kind":"p2p"],["id":"oc_b","name":"B","kind":"group"]]]){_,b in b})
      return
    }
    let room=url.deletingLastPathComponent().lastPathComponent
    let more=URLComponents(url:url,resolvingAgainstBaseURL:false)?.queryItems?.contains(where:{$0.name=="cursor"})==true
    let key="\(port)/\(room)/\(more)"
    let count=Self.lock.withLock { Self.counts[key,default:0]+=1; return Self.counts[key]! }
    func item(_ id:String,_ text:String,_ edited:Bool=false)->[String:Any] {
      ["id":id,"room":room,"author":"member","name":"Person","role":"human","kind":"text","displayTime":"09:30",
       "own":false,"edited":edited,"text":text]
    }
    let rows=more ? [item("om_latest","修订后的消息",true),item("om_earlier","较早的消息")] : [item("om_latest","最新 "+room)]
    let fields=common.merging(["room":room,"items":rows,"next":more ? NSNull() as Any : "next","withdrawn":[]]){_,b in b}
    if [22001,22002].contains(port),room=="oc_a",count==1 {
      Self.lock.withLock { Self.held[port]={ reply(403,["error":"account_access_changed"]) } }
    } else if port==22003,more,count==1 { reply(503,[:]) }
    else if port==22004,more,count==1 { reply(409,["error":"invalid_cursor"]) }
    else { reply(200,fields) }
  }
}
@MainActor private func accountFeed(_ port:Int) throws -> AccountChatFeed {
  let cfg=URLSessionConfiguration.ephemeral
  cfg.protocolClasses=[AccountHTTP.self]
  return AccountChatFeed(client:try CoreClient(baseURL:URL(string:"http://127.0.0.1:\(port)")!,token:"fixture",configuration:cfg))
}
private func untilHeld(_ port:Int) async throws {
  let limit=ContinuousClock.now.advanced(by:.seconds(3))
  while !AccountHTTP.waiting(port) {
    guard ContinuousClock.now<limit else { throw URLError(.timedOut) }
    await Task.yield()
  }
}
@Test @MainActor func oldRoomDenialCannotReplaceTheLatestABASelection() async throws {
  let port=22001,feed=try accountFeed(port)
  await feed.directory()
  let old=Task { await feed.history("oc_a") }
  try await untilHeld(port)
  await feed.history("oc_b")
  await feed.history("oc_a")
  AccountHTTP.release(port)
  await old.value
  #expect(feed.selected=="oc_a" && feed.messages.first?.text=="最新 oc_a" && feed.directoryError==nil)
}
@Test @MainActor func suspensionDiscardsLatePrivateHistory() async throws {
  let port=22002,feed=try accountFeed(port)
  await feed.directory()
  let read=Task { await feed.history("oc_a") }
  try await untilHeld(port)
  feed.suspend()
  AccountHTTP.release(port)
  await read.value
  #expect(feed.account==nil && feed.rooms.isEmpty && feed.messages.isEmpty && feed.directoryError==nil)
}
@Test @MainActor func retryRechecksEarlierPagesAndMergesAnEditedOverlap() async throws {
  let feed=try accountFeed(22003)
  await feed.directory()
  await feed.history("oc_a")
  await feed.history("oc_a",older:true)
  #expect(feed.historyError != nil && feed.messages.isEmpty)
  await feed.history("oc_a")
  #expect(feed.messages.map(\.id)==["om_earlier","om_latest"])
  #expect(feed.messages.last?.text=="修订后的消息" && !feed.hasOlderMessages)
}

@Test @MainActor func expiredCursorCompletesTheRequestedOlderPageFromAFreshHead() async throws {
  let feed=try accountFeed(22004)
  await feed.directory()
  await feed.history("oc_a")
  await feed.history("oc_a",older:true)
  #expect(feed.historyError==nil && feed.messages.map(\.id)==["om_earlier","om_latest"])
}
