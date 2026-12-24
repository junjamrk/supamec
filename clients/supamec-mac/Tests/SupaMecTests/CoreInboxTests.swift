import AppKit
import SwiftUI
import Testing
@testable import SupaMecClient
import SupaMecAPI

private final class SyntheticCore: URLProtocol, @unchecked Sendable {
  // Every session in this suite installs this protocol for all URLs. No socket is opened.
  private static let lock = NSLock()
  private static var requests: [Int: [URLRequest]] = [:]
  private static var posts:[Int:[Data]]=[:]
  static func bodies(_ port:Int)->[Data] { lock.withLock { posts[port] ?? [] } }
  private static var delayed: [Int: () -> Void] = [:]
  static func log(_ port: Int) -> [URLRequest] { lock.withLock { requests[port] ?? [] } }
  static func hasDelayed(_ port: Int) -> Bool { lock.withLock { delayed[port] != nil } }
  static func completeDelayed(_ port: Int) { lock.withLock { delayed.removeValue(forKey: port) }?() }
  override class func canInit(with request: URLRequest) -> Bool { true }
  override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
  override func stopLoading() {}

  override func startLoading() {
    let url = request.url!, port = url.port!
    Self.lock.withLock { Self.requests[port, default: []].append(request) }
    func reply(_ status: Int, _ object: Any) {
      let response = HTTPURLResponse(url: url, statusCode: status, httpVersion: "HTTP/1.1",
                                     headerFields: ["Content-Type": "application/json"])!
      client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
      client?.urlProtocol(self, didLoad: try! JSONSerialization.data(withJSONObject: object))
      client?.urlProtocolDidFinishLoading(self)
    }
    if (21480...21481).contains(port) {
      let decision:[String:Any]=["id":5,"watchId":"watch","owner":"owner","project":"sample","choice":"digest","asOf":300,
        "reason":"Review due","evidenceRefs":["source"],"knowledgeRefs":["policy@1"]]
      let window:[String:Any]=["slot":300,"since":100,"cut":302,"timeZone":"UTC","items":[],"watches":[decision]]
      if url.path=="/api/briefings" {
        let index=Self.log(port).filter{$0.url?.path==url.path}.count
        reply(200,["windows":index==1 ? [window] : []]);return
      }
      if url.path=="/api/decisions/5" {
        Self.lock.withLock { Self.delayed[port] = { reply(200,decision) } };return
      }
      reply(404,[:]);return
    }
    if port==21473 {
      let row:[String:Any]=["id":"one","owner":"owner","project":"sample","state":"pending_me","actionVersion":"p/0/open",
        "conclusion":"Review due","systemOfRecord":"sample","history":[]]
      if url.path=="/api/ledger" { reply(200,["pending_me":[row],"snoozed":[],"done_today":[],"waiting_other":[],"life":[]]);return }
      if url.path=="/api/obligations/one" {
        var fresh=row
        let calls=Self.log(port).filter { $0.url?.path==url.path }
        if calls.count==1 { fresh["replyTargets"]=[["label":"同事","token":String(repeating:"a",count:64),"sentAt":"2031-03-01T00:00:00.000Z"]] }
        if calls.count==2 { Self.lock.withLock { Self.delayed[port] = { reply(200,fresh) } };return }
        reply(200,fresh);return
      }
      reply(409,[:]);return
    }
    if port==21490 {
      // Owner rule draft: three dry runs, then activation answers 503, 409 and finally 200.
      var bytes=request.httpBody ?? Data()
      if bytes.isEmpty,let stream=request.httpBodyStream {
        stream.open(); defer { stream.close() }
        var buf=[UInt8](repeating:0,count:1024)
        while true { let n=stream.read(&buf,maxLength:buf.count); if n<=0 { break }; bytes.append(contentsOf:buf.prefix(n)) }
      }
      if request.httpMethod=="POST" { Self.lock.withLock { Self.posts[port,default:[]].append(bytes) } }
      let hit={ (id:String,title:String) -> [String:Any] in ["id":id,"title":title,"state":"pending_me"] }
      if url.path=="/api/obligations/one/rule" {
        reply(200,["origin":"one","project":"sample","conditions":[
          ["leaf":["field":"recognizer","op":"eq","value":"chat"],"label":"来源是「会话」","selected":true],
          ["leaf":["field":"counterparty","op":"in","value":["u1"],"scope":"any"],"label":"对方是「小林」","selected":false]]]);return
      }
      if url.path=="/api/rules/dry-run" {
        let runs=Self.log(port).filter { $0.url?.path==url.path }.count
        let affected=runs==1 ? [hit("one","核对周报"),hit("two","看下发布单")] : runs==2 ? [hit("one","核对周报")] : [hit("one","核对周报"),hit("three","整理会议纪要")]
        reply(200,["description":"规则","total":affected.count,"unknown":0,"expected":[],"affected":affected,
          "blocked":NSNull(),"sample":"small","proof":"proof-\(runs)"]);return
      }
      if url.path=="/api/rules" && request.httpMethod=="POST" {
        let tries=Self.log(port).filter { $0.url?.path==url.path }.count
        if tries==1 { reply(503,[:]);return }
        if tries==2 { reply(409,["error":"Dry run is stale"]);return }
        reply(200,["rule":["id":"rule_1","project":"sample","description":"规则","origin":"one","version":1,"status":"active",
          "activatedAt":1,"updatedAt":1,"effects":2],"ignored":["one","three"],"replayed":false]);return
      }
      reply(404,[:]);return
    }
    if (21470...21472).contains(port) {
      guard request.value(forHTTPHeaderField:"X-MEC-Token")=="synthetic-launch-token" else { reply(403,[:]);return }
      let log=Self.log(port), writes=log.filter { $0.httpMethod=="POST" }
      let item:[String:Any]=["id":"one","owner":"owner","project":"sample","state":"pending_me","actionVersion":"proof/0/open",
        "conclusion":"Review due","systemOfRecord":"example","history":[]]
      var paused=item; paused["state"]="snoozed";paused["actionVersion"]="proof/1/paused"
      if url.path=="/api/obligations/one/actions" && request.httpMethod=="POST" {
        var bytes=request.httpBody ?? Data()
        if bytes.isEmpty,let stream=request.httpBodyStream {
          stream.open(); defer { stream.close() }
          var buf=[UInt8](repeating:0,count:1024)
          while true {
            let n=stream.read(&buf,maxLength:buf.count)
            if n<=0 { break }
            bytes.append(contentsOf:buf.prefix(n))
          }
        }
        Self.lock.withLock { Self.posts[port,default:[]].append(bytes) }
        if port==21470 && writes.count==1 { reply(503,[:]);return }
        if port != 21470 { Self.lock.withLock { Self.delayed[port] = { reply(200,paused) } };return }
        reply(200,paused);return
      }
      if url.path=="/api/ledger" {
        let visible=port != 21472 || writes.isEmpty, snoozed=writes.count==2
        reply(200,["pending_me":visible && !snoozed ? [item]:[],"snoozed":visible && snoozed ? [paused]:[],
          "waiting_other":[],"done_today":[],"life":[]]); return
      }
      if url.path=="/api/obligations/one" { reply(200,item);return }
      reply(404,[:]);return
    }
    guard request.httpMethod == "GET", request.httpBody == nil,
          request.value(forHTTPHeaderField: "X-MEC-Token") == "synthetic-launch-token"
    else { reply(403, [:]); return }
    if port == 21409 && url.host == "127.0.0.1" {
      let elsewhere = URL(string: "https://offbox.invalid:21409/new-location")!
      let redirect = HTTPURLResponse(url: url, statusCode: 307, httpVersion: "HTTP/1.1",
                                     headerFields: ["Location": elsewhere.absoluteString])!
      client?.urlProtocol(self, didReceive: redirect, cacheStoragePolicy: .notAllowed)
      client?.urlProtocolDidFinishLoading(self)
      return
    }
    if port == 21403 { reply(403, ["error": "stub-raw-detail"]); return }
    guard url.host == "127.0.0.1" else { reply(404, [:]); return }
    let reads = Self.log(port).filter { $0.url?.path == url.path }.count
    if (21460...21465).contains(port) {
      let ref="observation/private/4", id=String(repeating:"b",count:64)
      let entry:[String:Any]=["state":"pending_me","occurredAt":"2031-03-01T00:00:00.000Z","reason":"审核",
        "evidence":[["kind":"observation","ref":ref]]]
      let item:[String:Any]=["id":id,"owner":"owner","project":"Project","entityKey":"example/record","sourceTitle":["zh":"示例","en":"Example"],
        "state":"pending_me","conclusion":"审核","conclusionEn":"Review due","systemOfRecord":"example","history":[entry]]
      if url.path=="/api/ledger" { reply(200,["pending_me":[item],"waiting_other":[],"done_today":[],"life":[]]);return }
      guard url.path=="/api/obligations/"+id+"/observations/4" else { reply(404,[:]);return }
      if port==21465 { reply(404,[:]);return }
      let at:Int64=1930089600000
      var proof:[String:Any]=["obligationId":id,"ref":ref,"owner":port==21461 ? "other" : "owner","project":"Project","entity":"example/record",
        "capability":"example","version":"1","title":["zh":"示例","en":"Example"],"observedAt":at,"checkedAt":at,
        "transitionAt":port==21463 ? at+1 : at,"fields":[["key":"ok","kind":"boolean","label":["zh":"待核对","en":"Verify"],"value":false]]]
      if port==21462 { proof["obligationId"]="other-id" }
      if port==21464 { proof["decisionId"]=8 }
      reply(200,proof); return
    }
    if port == 21451 || port == 21452 {
      let item: [String:Any] = ["id":"one","state":"waiting_other","conclusion":"demo/work!17","systemOfRecord":"codebase-mr","history":[]]
      if url.path == "/api/ledger" {
        reply(200,["pending_me":[],"waiting_other":(port == 21452 || reads == 1 ? [item] : []),"done_today":[],"life":[]])
      } else if url.path == "/api/obligations/one" {
        Self.lock.withLock { Self.delayed[port] = { reply(200,item) } }
      } else { reply(404,[:]) }
      return
    }
    if reads >= 2 {
      if port == 21417 && url.path == "/api/notifications" { reply(404, [:]); return }
      if port == 21418 && url.path == "/api/decisions/71" { reply(403, [:]); return }
      if port == 21419 && url.path == "/api/notifications" && reads == 2 {
        client?.urlProtocol(self, didFailWithError: URLError(.notConnectedToInternet)); return
      }
      if port == 21410 && url.path == "/api/notifications" { reply(403, [:]); return }
      if port == 21411 && url.path == "/api/decisions/71" { reply(404, [:]); return }
      if port == 21412 && url.path == "/api/notifications" {
        reply(200, ["items": [], "nextCursor": NSNull(), "hasMore": false]); return
      }
      if reads == 2 && ((port == 21413 && url.path == "/api/decisions/71") ||
                         (port == 21415 && url.path == "/api/notifications")) { reply(503, [:]); return }
    }
    let owner = port == 21414 && reads >= 2 ? "different-owner" : "synthetic-owner"
    let base: [String: Any] = ["owner": owner, "watchId": "watch-sim", "deliveredAt": 1_900_000_100_000 as Int64,
                               "evidenceRefs": ["event/sim-04"], "knowledgeRefs": ["revision/sim-02"]]
    func notice(_ id: String, _ decision: Int, _ reason: String) -> [String: Any] {
      var n = base; n["id"] = id; n["decisionId"] = decision; n["reason"] = reason; return n
    }
    if url.path == "/api/notifications" {
      let after = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems?.first(where: { $0.name == "after" })?.value
      if after == nil {
        reply(200, ["items": [notice("notice-1", 71, "发布窗口已接近，核验结果仍未返回。")],
                    "nextCursor": "opaque +/#&", "hasMore": true])
      } else if after == "opaque +/#&" {
        if port == 21421 && reads == 4 {
          reply(403, [:])
          return
        }
        if port == 21422 {
          var other = notice("notice-2", 86, "Other account")
          other["owner"] = "other-owner"
          reply(200, ["items": [other], "hasMore": false])
          return
        }
        if port == 21423 {
          Self.lock.withLock {
            Self.delayed[port] = { reply(200, ["items": [notice("notice-2", 86, "Late")], "hasMore": false]) }
          }
          return
        }
        reply(200, ["items": [notice("notice-1", 71, "重复"), notice("notice-2", 86, "另一条提醒")],
                    "nextCursor": "notice-2", "hasMore": false])
      } else { reply(400, [:]) }
      return
    }
    let event = "ref:demo/tenant/message/a%2Fb+%23", stream = "ref:demo/tenant/conversation/room"
    if url.path.hasSuffix("/context") {
      let query = URLComponents(url:url,resolvingAgainstBaseURL:false)!.queryItems!
      guard query.contains(URLQueryItem(name:"event",value:event)), query.contains(URLQueryItem(name:"decision",value:"71"))
      else { reply(404,[:]); return }
      if port == 21433 && SyntheticCore.log(port).filter({ $0.url?.path.hasSuffix("/context") == true }).count == 1 { return }
      if port == 21434 { reply(403,[:]); return }
      let row:[String:Any] = ["id":event,"stream":stream,"author":"service","name":"Service","role":"bot",
        "own":false,"at":5,"text":"可见的原文"]
      reply(200,["event":event,"stream":stream,"focus":event,"title":"来源会话","checkedAt":10,"gaps":[],
                 "owner":port == 21432 ? "other" : "synthetic-owner","related":["decisions":[71]],
                 "items":port == 21431 ? [row,row]:[row]])
      return
    }
    if url.path == "/api/decisions/71/observations/4" {
      if port == 21444 && reads > 1 { reply(404, [:]); return }
      let fields: [[String:Any]] = [["key":"closed","label":["zh":"结束","en":"Closed"],"kind":"boolean",
                                      "value":port == 21442 ? "false" as Any : false as Any]]
      reply(200, ["decisionId":71,"owner":port == 21441 ? "different" : "synthetic-owner","project":"演示项目",
                  "ref":port == 21443 ? "observation/private/5" : "observation/private/4","entity":"case/Test","capability":"fixture",
                  "title":["zh":"审批","en":"Approval"],"version":"1","asOf":1_900_000_000_000 as Int64,
                  "observedAt":10,"checkedAt":11,"freshUntil":20,"fields":fields])
      return
    }
    guard url.path.hasPrefix("/api/decisions/"), let id = Int(url.lastPathComponent) else { reply(404, [:]); return }
    if id == 86 && port != 21408 { reply(404, [:]); return }
    var detail: [String: Any] = ["id": id, "watchId": "watch-sim", "owner": "synthetic-owner", "project": "演示项目",
                                 "choice": "remind_owner", "reason": "发布窗口接近，来源仍显示审批待处理。",
                                 "asOf": 1_900_000_000_000 as Int64, "nextCheckAt": 1_900_003_600_000 as Int64,
                                 "evidenceRefs": ["observation/synthetic-approval@2", "event/sim-04"],
                                 "knowledgeRefs": ["revision/release-window@1"]]
    if (21430...21434).contains(port) {
      detail["evidenceRefs"]=[event]
      detail["messageAnchors"]=[["event":event,"stream":stream]]
    }
    if (21440...21444).contains(port) {
      detail["evidenceRefs"]=["observation/private/4"]
      detail["observationRef"]="observation/private/4"
    }
    if port == 21416 && reads >= 2 { detail["owner"] = "different-owner" }
    if port == 21404 { detail["watchId"] = "other-watch" }
    if port == 21405 { detail["id"] = 999 }
    if port == 21406 { detail["asOf"] = "bad-date" }
    if [21408, 21420].contains(port) && id == 71 {
      Self.lock.withLock { Self.delayed[port] = { reply(200, detail) } }
    } else { reply(200, detail) }
  }
}

private func synthetic(_ port: Int, token: String = "synthetic-launch-token") throws -> CoreClient {
  let configuration = URLSessionConfiguration.ephemeral
  configuration.protocolClasses = [SyntheticCore.self]
  return try CoreClient(baseURL: URL(string: "http://127.0.0.1:\(port)")!, token: token, configuration: configuration)
}

@MainActor @Test func historicalBusinessEvidenceValidatesScopeTypesAndRevocation() async throws {
  for port in 21440...21444 {
    let api = try synthetic(port), inbox = CoreInbox(client: api)
    await inbox.refresh()
    await inbox.select(try #require(inbox.notices.first))
    let decision = try #require(inbox.decision), ref = try #require(decision.observationRef)
    await #expect(throws: CoreError.missing) { try await api.observation("observation/private/9", for: decision) }
    switch port {
    case 21441: await #expect(throws: CoreError.identityChanged) { try await api.observation(ref, for: decision) }
    case 21442,21443: await #expect(throws: CoreError.badResponse) { try await api.observation(ref, for: decision) }
    default:
      let item = try await api.observation(ref, for: decision)
      guard case .boolean(false) = item.fields.first?.value else { Issue.record("Lost false field"); return }
      if port == 21444 { await #expect(throws: CoreError.missing) { try await api.observation(ref, for: decision) } }
    }
  }
}

@MainActor @Test func sourceNavigationChecksWindowIdentityAndReloadsTheOriginalDecision() async throws {
  for port in [21430,21431,21432,21434] {
    let inbox=try CoreInbox(client:synthetic(port))
    await inbox.refresh()
    await inbox.select(try #require(inbox.notices.first))
    let anchor=try #require(inbox.decision?.messageAnchors?.first)
    await inbox.openSource(anchor)
    if port == 21430 {
      #expect(inbox.sourceWindow?.items.first?.text == "可见的原文")
      await inbox.returnFromSource()
      #expect(inbox.sourceWindow == nil && inbox.decision?.id == 71)
      #expect(SyntheticCore.log(port).filter({ $0.url?.path == "/api/decisions/71" }).count == 2)
    } else if port == 21431 {
      #expect(inbox.sourceWindow == nil && inbox.sourceError == CoreError.badResponse.localizedDescription)
    } else { #expect(inbox.sourceWindow == nil && inbox.notices.isEmpty && inbox.decision == nil) }
  }
}

@MainActor @Test func replacingAnInFlightSourceReadCannotRestoreOldContent() async throws {
  let inbox=try CoreInbox(client:synthetic(21433))
  await inbox.refresh()
  await inbox.select(try #require(inbox.notices.first))
  let anchor=try #require(inbox.decision?.messageAnchors?.first)
  let old=Task { await inbox.openSource(anchor) }
  for _ in 0..<100 where !SyntheticCore.log(21433).contains(where: { $0.url?.path.hasSuffix("/context") == true }) {
    try await Task.sleep(nanoseconds:10_000_000)
  }
  #expect(inbox.sourceAnchor == anchor && inbox.sourceWindow == nil)
  await inbox.openSource(anchor)
  await old.value
  #expect(inbox.sourceWindow?.event == anchor.event && inbox.sourceError == nil)
  inbox.closeDetail()
  #expect(inbox.sourceWindow == nil && inbox.sourceAnchor == nil)
}

@Test func coreLaunchIsLoopbackOnlyAndTokenComesFromCaller() throws {
  for bad in ["https://example.invalid", "http://127.0.0.1.e.invalid", "http://name@127.0.0.1",
              "file:///tmp", "http://127.0.0.1/api", "http://127.0.0.1?token=x", "http://[::2]", "http://127.0.0.1:0"] {
    #expect(ReadOnlyLaunchMode(arguments: ["--core", bad]) == nil)
  }
  #expect(ReadOnlyLaunchMode(arguments: ["--core", "http://localhost:8100"]) == .core(URL(string: "http://127.0.0.1:8100")!))
  #expect(ReadOnlyLaunchMode(arguments: ["--core", "http://[::1]:8100"]) != nil)
  #expect(ReadOnlyLaunchMode(arguments: ["--core", "http://127.0.0.1", "secret"]) == nil)
  #expect(throws: CoreError.missingToken) { try synthetic(21401, token: "") }
  #expect(throws: CoreError.missingToken) { try synthetic(21401, token: "line\nvalue") }
}

@MainActor @Test func listAndDetailUseSeparateIDsAndPassOnlyTheReadToken() async throws {
  let inbox = try CoreInbox(client: synthetic(21401))
  await inbox.refresh()
  let first = try #require(inbox.notices.first)
  #expect(first.id == "notice-1" && first.decisionId == 71 && inbox.hasMore)
  await inbox.select(first)
  let detail = try #require(inbox.decision)
  #expect(detail.watchId == first.watchId && detail.id == 71)
  #expect(detail.evidenceRefs == ["observation/synthetic-approval@2", "event/sim-04"])
  #expect(detail.knowledgeRefs == ["revision/release-window@1"])
  #expect(detail.nextCheckAt == 1_900_003_600_000)
  await inbox.loadMore()
  #expect(inbox.notices.map(\.id) == ["notice-2", "notice-1"] && !inbox.hasMore)
  await inbox.select(try #require(inbox.notices.first))
  #expect(inbox.decision == nil && inbox.detailError == CoreError.missing.localizedDescription)
  let requests = SyntheticCore.log(21401)
  #expect(requests.compactMap { $0.url?.path } == ["/api/notifications", "/api/decisions/71", "/api/notifications", "/api/decisions/86"])
  #expect(requests.allSatisfy { $0.httpMethod == "GET" && $0.httpBody == nil && $0.value(forHTTPHeaderField: "X-MEC-Token") == "synthetic-launch-token" })
  #expect(requests.allSatisfy { $0.value(forHTTPHeaderField: "Authorization") == "Bearer synthetic-launch-token" && !($0.url?.absoluteString.contains("token") ?? true) })
  #expect(requests[2].url?.absoluteString.contains("%2B") == true)
}

@MainActor @Test func pagedReceiptsCannotSurviveRevocationOrMixOwners() async throws {
  for port in [21421, 21422, 21423] {
    let inbox = try CoreInbox(client: synthetic(port))
    await inbox.refresh()
    await inbox.select(try #require(inbox.notices.first))
    try #require(inbox.hasMore && inbox.decision?.id == 71)
    let visibility = inbox.receiptVisibility
    switch port {
    case 21421:
      await inbox.loadMore()
      try #require(inbox.notices.map(\.decisionId) == [86, 71] && !inbox.hasMore)
      await inbox.refresh()
      let lists = SyntheticCore.log(port).filter { $0.url?.path == "/api/notifications" }
      #expect(lists.map { $0.url?.query != nil } == [false, true, false, true])
    case 21422:
      await inbox.loadMore()
    default:
      let pending = Task { await inbox.loadMore() }
      defer { SyntheticCore.completeDelayed(port) }
      try await SessionFixtures.waitUntil { SyntheticCore.hasDelayed(port) }
      inbox.liveFailure(CoreError.forbidden)
      SyntheticCore.completeDelayed(port)
      await pending.value
    }
    let failure = port == 21422 ? CoreError.identityChanged : .forbidden
    #expect(inbox.receiptVisibility != visibility)
    #expect(inbox.listError == failure.localizedDescription && inbox.detailError == failure.localizedDescription)
    #expect(inbox.notices.isEmpty && inbox.selected == nil && inbox.decision == nil)
    #expect(!inbox.hasMore && !inbox.loading && !inbox.loadingDetail)
    let count = SyntheticCore.log(port).count
    await inbox.loadMore()
    #expect(SyntheticCore.log(port).count == count)
  }
}

@MainActor @Test func authorizationAndIncompatibleDetailsHaveExplicitStates() async throws {
  let denied = try CoreInbox(client: synthetic(21403))
  await denied.refresh()
  #expect(denied.notices.isEmpty && denied.listError == CoreError.forbidden.localizedDescription)
  for port in [21404, 21405, 21406] {
    let inbox = try CoreInbox(client: synthetic(port))
    await inbox.refresh()
    await inbox.select(try #require(inbox.notices.first))
    #expect(inbox.decision == nil && inbox.detailError == CoreError.badResponse.localizedDescription)
    #expect(inbox.notices.count == 1)
  }
}

@MainActor @Test func redirectCannotLeaveTheLoopbackOrigin() async throws {
  let inbox = try CoreInbox(client: synthetic(21409))
  await inbox.refresh()
  #expect(inbox.notices.isEmpty && inbox.listError == CoreError.badStatus(307).localizedDescription)
  #expect(SyntheticCore.log(21409).compactMap { $0.url?.host } == ["127.0.0.1"])
}

@MainActor @Test func slowerPreviousSelectionCannotReplaceTheCurrentDecision() async throws {
  let inbox = try CoreInbox(client: synthetic(21408))
  await inbox.refresh()
  await inbox.loadMore()
  let old = try #require(inbox.notices.last), new = try #require(inbox.notices.first)
  let waiting = Task { await inbox.select(old) }
  for _ in 0..<1000 {
    if SyntheticCore.hasDelayed(21408) { break }
    try await Task.sleep(nanoseconds: 1_000_000)
  }
  try #require(SyntheticCore.hasDelayed(21408))
  defer { SyntheticCore.completeDelayed(21408) }
  await inbox.select(new)
  SyntheticCore.completeDelayed(21408)
  await waiting.value
  #expect(inbox.decision?.id == new.decisionId && inbox.selected?.id == new.id)
}

@MainActor @Test func closingDetailDuringReadKeepsTimelineAndDropsLateResponse() async throws {
  let inbox = try CoreInbox(client: synthetic(21420))
  await inbox.refresh()
  let notice = try #require(inbox.notices.first)
  let pending = Task { await inbox.select(notice) }
  for _ in 0..<1000 {
    if SyntheticCore.hasDelayed(21420) { break }
    try await Task.sleep(nanoseconds: 1_000_000)
  }
  defer { SyntheticCore.completeDelayed(21420) }
  try #require(SyntheticCore.hasDelayed(21420))
  inbox.closeDetail()
  SyntheticCore.completeDelayed(21420)
  await pending.value
  #expect(inbox.selected == nil && inbox.decision == nil && !inbox.loadingDetail)
  #expect(inbox.notices == [notice])
}

@MainActor @Test func refreshDropsRevokedNoticesAndDetailsFromPreviouslyVisibleState() async throws {
  for port in [21410, 21411, 21412, 21414, 21416, 21417, 21418] {
    let inbox = try CoreInbox(client: synthetic(port))
    await inbox.refresh()
    await inbox.select(try #require(inbox.notices.first))
    try #require(inbox.decision?.reason.isEmpty == false)
    await inbox.refresh()
    #expect(inbox.selected == nil && inbox.decision == nil && inbox.notices.isEmpty)
    #expect(inbox.detailError != nil)
    let lists = SyntheticCore.log(port).filter { $0.url?.path == "/api/notifications" }
    #expect(lists.count == 2 && lists.allSatisfy { $0.url?.query == nil })
    if port == 21411 {
      // Even if a list repeats a removed notice, do not restore its private summary
      // until that decision is independently visible again.
      await inbox.refresh()
      #expect(inbox.notices.isEmpty && inbox.decision == nil)
    }
  }
}

@MainActor @Test func ordinaryReadFailureMarksPreviouslyVisibleDataStaleUntilTheNextVerification() async throws {
  for port in [21413, 21415, 21419] {
    let inbox = try CoreInbox(client: synthetic(port))
    await inbox.refresh()
    await inbox.select(try #require(inbox.notices.first))
    await inbox.refresh()
    #expect(inbox.decision?.id == 71 && inbox.detailError?.contains("未核验") == true)
    #expect(inbox.listError?.contains("未核验") == (port != 21413 ? true : nil))
    await inbox.refresh()
    #expect(inbox.decision?.id == 71 && inbox.detailError == nil && inbox.listError == nil)
  }
}

@MainActor @Test func coreDecisionRendersOffscreen() async throws {
  let inbox = try CoreInbox(client: synthetic(21407))
  await inbox.refresh()
  await inbox.select(try #require(inbox.notices.first))
  try #require(inbox.decision != nil)
  for (width, height) in [(1280, 820), (960, 600)] {
    let view = CoreInboxView(inbox: inbox).environment(\.locale, Locale(identifier: "zh_CN"))
      .frame(width: CGFloat(width), height: CGFloat(height))
    let render = ImageRenderer(content: view)
    render.scale = 1
    let image = try #require(render.cgImage)
    #expect(image.width == width && image.height == height)
    let bitmap = NSBitmapImageRep(cgImage: image)
    func ink(_ columns: Range<Int>, _ rows: Range<Int>) -> Int {
      var count = 0
      for y in stride(from: rows.lowerBound, to: rows.upperBound, by: 2) {
        for x in stride(from: columns.lowerBound, to: columns.upperBound, by: 2) {
          if let c = bitmap.colorAt(x: x, y: y)?.usingColorSpace(.deviceRGB),
             max(c.redComponent, c.greenComponent, c.blueComponent) < 0.55 { count += 1 }
        }
      }
      return count
    }
    #expect(ink(10..<73, 40..<120) > 35)
    #expect(ink(100..<345, 115..<190) > 50)
    #expect(ink(385..<(width - 315), 102..<220) > 40)
    #expect(ink((width-275)..<(width-15), 105..<500) > 100)
    if width == 1280, let output = ProcessInfo.processInfo.environment["MEC_SYNTHETIC_PREVIEW"] {
      let data = try #require(bitmap.representation(using: .png, properties: [:]))
      try data.write(to: URL(fileURLWithPath: output))
    }
  }
}


@MainActor @Test func lateLedgerDetailCannotReappearAfterRevocationOrLeavingTheConversation() async throws {
  for port in [21451,21452] {
    let reader = LedgerReader(try synthetic(port))
    await reader.refresh()
    #expect(reader.page?.waiting_other.first?.id == "one")
    let request = Task { await reader.open("one") }
    for _ in 0..<80 {
      if SyntheticCore.hasDelayed(port) { break }
      try await Task.sleep(nanoseconds:5_000_000)
    }
    try #require(SyntheticCore.hasDelayed(port))
    if port == 21451 { await reader.refresh() } else { reader.hide() }
    SyntheticCore.completeDelayed(port)
    await request.value
    #expect(reader.detail == nil)
    #expect(reader.page?.items.isEmpty ?? true)
  }
}

@MainActor @Test func ledgerHistoryValidatesTheExactObligationTransitionAndLiveGrant() async throws {
  for port in 21460...21465 {
    let api=try synthetic(port),reader=LedgerReader(api)
    await reader.refresh()
    let item=try #require(reader.page?.items.first),entry=try #require(item.history.first)
    let ref=try #require(entry.evidence?.first?.ref)
    await #expect(throws:CoreError.missing) { try await api.observation("observation/private/14",for:item,entry:entry) }
    switch port {
    case 21461: await #expect(throws:CoreError.identityChanged) { try await api.observation(ref,for:item,entry:entry) }
    case 21462...21464: await #expect(throws:CoreError.badResponse) { try await api.observation(ref,for:item,entry:entry) }
    case 21465: await #expect(throws:CoreError.missing) { try await api.observation(ref,for:item,entry:entry) }
    default:
      let proof=try await api.observation(ref,for:item,entry:entry)
      #expect(proof.obligationId==item.id && proof.decisionId==nil && proof.freshUntil==nil)
    }
  }
}

@MainActor @Test func snoozeRetryUsesOneRequestAndLateAcknowledgmentsCannotRestorePrivateDetails() async throws {
  for port in 21470...21472 {
    let reader=LedgerReader(try synthetic(port))
    await reader.refresh(); await reader.open("one")
    let item=try #require(reader.detail)
    if port==21470 {
      await reader.apply(.hour,item:item,english:true)
      #expect(reader.actionError != nil)
      await reader.apply(.hour,item:item,english:true)
      let writes=SyntheticCore.log(port).filter { $0.httpMethod=="POST" }
      #expect(writes.count==2)
      let bodies=SyntheticCore.bodies(port),payload=try #require(bodies.first)
      #expect(bodies.count==2 && payload==bodies.last)
      let fields=try #require(JSONSerialization.jsonObject(with:payload) as? [String:Any])
      #expect(fields["requestId"] as? String != nil)
      #expect((fields["until"] as? [String:Int])?["afterSeconds"]==3600)
      #expect(reader.detail?.state=="snoozed")
    } else {
      let action=Task { await reader.apply(.completion,item:item,english:false) }
      for _ in 0..<80 {
        if SyntheticCore.hasDelayed(port) { break }
        try await Task.sleep(nanoseconds:5_000_000)
      }
      try #require(SyntheticCore.hasDelayed(port))
      if port==21471 { reader.hide() } else { await reader.refresh() }
      SyntheticCore.completeDelayed(port); await action.value
      #expect(reader.detail==nil)
      #expect(reader.page?.items.isEmpty ?? true)
      #expect(!reader.saving)
    }
  }
}

@Test func tomorrowSnoozeUsesLocalWallTimeAcrossDaylightSaving() throws {
  var calendar=Calendar(identifier:.gregorian)
  calendar.timeZone=try #require(TimeZone(identifier:"America/Los_Angeles"))
  let iso=ISO8601DateFormatter()
  let before=try #require(iso.date(from:"2026-03-08T07:55:00Z"))
  let payload=try LedgerChoice.tomorrow.payload(version:"sample",now:before,calendar:calendar)
  let fields=try #require(JSONSerialization.jsonObject(with:payload) as? [String:Any])
  #expect((fields["until"] as? [String:String])?["time"]=="2026-03-08T16:30:00Z")
}

@MainActor @Test func staleReplyMenuActionLosesItsTargetWhenTheChatIsRechecked() async throws {
  let port=21473,reader=LedgerReader(try synthetic(21473))
  await reader.refresh();await reader.open("one")
  let previous=try #require(reader.detail),target=try #require(previous.offeredReplies.first)
  let bytes=try LedgerChoice.reply(target.token).payload(version:try #require(previous.actionVersion))
  let fields=try #require(JSONSerialization.jsonObject(with:bytes) as? [String:Any])
  #expect(fields["until"] as? [String:String]==["condition":"reply","token":target.token])
  #expect(!String(decoding:bytes,as:UTF8.self).contains(target.label))
  let poll=Task { await reader.refresh() }
  for _ in 0..<100 {
    if SyntheticCore.hasDelayed(port) { break }
    try await Task.sleep(nanoseconds:5_000_000)
  }
  try #require(SyntheticCore.hasDelayed(port))
  #expect(reader.detail?.offeredReplies.isEmpty==true)
  await reader.apply(.reply(target.token),item:previous,english:false)
  SyntheticCore.completeDelayed(port);await poll.value
  await reader.apply(.reply(target.token),item:previous,english:true)
  #expect(reader.detail?.offeredReplies.isEmpty==true)
  #expect(SyntheticCore.log(port).allSatisfy { $0.httpMethod != "POST" })
}

@MainActor @Test func briefingWatchRefreshRejectsWithdrawalAndLateResponseAfterLeaving() async throws {
  for port in [21480,21481] {
    let ledger=LedgerReader(try synthetic(port))
    ledger.toggleBriefings();await ledger.refresh()
    #expect(ledger.briefings?.watch(5)?.knowledgeRefs==["policy@1"])
    let opening=Task { await ledger.openWatch(5) }
    for _ in 0..<80 {
      if SyntheticCore.hasDelayed(port) { break }
      try await Task.sleep(nanoseconds:5_000_000)
    }
    try #require(SyntheticCore.hasDelayed(port))
    if port==21481 { ledger.hide() }
    SyntheticCore.completeDelayed(port)
    await opening.value
    #expect(ledger.focusDecision==nil)
    if port==21481 {
      #expect(ledger.briefings==nil)
      #expect(SyntheticCore.log(port).filter{$0.url?.path=="/api/briefings"}.count==1)
    } else {
      #expect(ledger.briefings?.windows.count==0)
    }
  }
}

@MainActor @Test func ruleDraftBindsTheShownProofAndRetriesWithOneRequest() async throws {
  let port=21490,draft=IgnoreRuleDraft(api:try synthetic(port),item:"one")
  await draft.load(english:false)
  let proposal=try #require(draft.proposal)
  #expect(draft.leaves.map(\.field)==["recognizer"])
  #expect(draft.dryRun?.affected.map(\.id)==["one","two"] && !draft.canActivate)
  let person=try #require(proposal.conditions.first { $0.leaf.field=="counterparty" })
  await draft.toggle(person,english:false)
  #expect(draft.dryRun?.affected.map(\.id)==["one"] && draft.confirmed.isEmpty && !draft.canActivate)
  draft.confirmed=["one"]
  #expect(draft.canActivate)
  // A lost answer is retried with the very same request, so Core can replay it.
  #expect(await draft.activate(english:false)==nil)
  #expect(draft.failure != nil && draft.dryRun?.proof=="proof-2")
  // A stale proof re-runs the dry run and clears every confirmation.
  #expect(await draft.activate(english:false)==nil)
  #expect(draft.dryRun?.proof=="proof-3" && draft.confirmed.isEmpty && !draft.canActivate)
  #expect(draft.failure=="事项已变化，请重新核对干跑结果。")
  draft.confirmed=["one","three"]
  let enabled=await draft.activate(english:false)
  #expect(enabled?.ignored==["one","three"])
  let fields=try SyntheticCore.bodies(port).compactMap { try JSONSerialization.jsonObject(with:$0) as? [String:Any] }
  let activations=fields.filter { $0["requestId"] != nil }
  #expect(activations.count==3)
  let first=try #require(activations.first),retry=activations[1],last=activations[2]
  #expect(NSDictionary(dictionary:first).isEqual(to:retry))
  #expect(first["proof"] as? String=="proof-2" && first["acknowledged"] as? [String]==["one"])
  #expect(last["proof"] as? String=="proof-3" && last["acknowledged"] as? [String]==["one","three"])
  #expect(last["requestId"] as? String != first["requestId"] as? String)
  let narrowed=try #require(fields.filter { $0["requestId"]==nil }.dropFirst().first)
  #expect(((narrowed["predicate"] as? [String:Any])?["all"] as? [[String:Any]])?.map { $0["field"] as? String }==["recognizer","counterparty"])
}
