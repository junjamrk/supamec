import AppKit
import Testing
@testable import SupaMecClient
import SupaMecAPI

private final class MockOutboundCore: URLProtocol, @unchecked Sendable {
  struct RecordedCall {
    let method: String
    let path: String
    let bodyJSON: [String: Any]?
  }

  private static let lock = NSLock()
  private static var callsByPort: [Int: [RecordedCall]] = [:]
  private static var handlers: [Int: (String, String, [String: Any]?) -> (Int, Any)] = [:]

  static func install(port: Int, handler: @escaping (String, String, [String: Any]?) -> (Int, Any)) {
    lock.withLock {
      callsByPort[port] = []
      handlers[port] = { method, path, body in
        if method == "GET" && path == "/api/stop" {
          return (200, ["owner": "fixture", "stopped": false, "on": false, "updatedAt": 1])
        }
        return handler(method, path, body)
      }
    }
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
    Self.lock.withLock {
      Self.callsByPort[port, default: []].append(RecordedCall(method: method, path: url.path, bodyJSON: json))
    }

    let handler = Self.lock.withLock { Self.handlers[port] }
    let (status, payload) = handler?(method, url.path, json) ?? (404, ["error": "not found"])
    let data = (try? JSONSerialization.data(withJSONObject: payload)) ?? Data("{}".utf8)
    let resp = HTTPURLResponse(
      url: url,
      statusCode: status,
      httpVersion: "HTTP/1.1",
      headerFields: ["Content-Type": "application/json"]
    )!
    client?.urlProtocol(self, didReceive: resp, cacheStoragePolicy: .notAllowed)
    client?.urlProtocol(self, didLoad: data)
    client?.urlProtocolDidFinishLoading(self)
  }
}

@MainActor
private func makeMockDeskStore(port: Int) throws -> DeskStore {
  let cfg = URLSessionConfiguration.ephemeral
  cfg.protocolClasses = [MockOutboundCore.self]
  let client = try CoreClient(
    baseURL: URL(string: "http://127.0.0.1:\(port)")!,
    token: "synthetic-test-token",
    configuration: cfg
  )
  return DeskStore(client: client, inbox: nil)
}

private struct ReplyFixture {
  let group: Bool
  var stream: String { "ref:feishu/t1/conversation/" + (group ? "oc_group_alpha" : "oc_dm_1") }
  let message = "ref:feishu/t1/message/om_msg_100"
  let peerA = "ref:feishu/t1/participant/ou_peer_a"
  let peerB = "ref:feishu/t1/participant/ou_peer_b"
  let prepare = "/api/sessions/room/deliveries"
  let decide = "/api/sessions/room/deliveries/delivery-1/decision"
  let text = "Confirm the release window."

  func delivery(_ state: String, redLines: [String] = [], evidence: String? = nil) -> [String: Any] {
    var value: [String: Any] = [
      "id": "delivery-1", "version": 3, "state": state, "level": "ask", "text": text,
      "createdAt": 1, "redLines": redLines,
    ]
    if let evidence {
      value["evidence"] = evidence
      value["receipt"] = "ref:test/local/message/confirmed-approval"
    }
    return value
  }

  @MainActor
  func open(port: Int, post: @escaping (String) -> (Int, Any)) async throws -> SessionContext {
    let room: [String: Any] = [
      "id": "room", "owner": "fixture", "scenario": "work", "kind": group ? "group" : "person",
      "title": group ? "Release group" : "Peer A", "surface": "builtin:conversation",
      "attention": "quiet", "attentionCount": 0, "muted": false, "pinned": false, "updatedAt": 1,
      "canDeliver": true, "level": "ask", "streams": [stream], "episodeIds": ["obl-1"],
    ]
    let item: [String: Any] = [
      "id": "obl-1", "owner": "fixture", "project": "release", "entityKey": stream, "streams": [stream],
      "state": "pending_me", "actionVersion": "action-v2", "systemOfRecord": "chat",
      "conclusion": "Confirm release", "sourceNames": group ? [peerA: "A", peerB: "B"] : [peerA: "A"],
      "history": [["state": "pending_me", "occurredAt": "2026-12-04T08:00:00Z", "reason": "Release",
                   "evidence": [["kind": "event", "ref": message]]]],
    ]
    let last: [String: Any] = [
      "id": message, "stream": stream, "author": peerA, "name": "A", "text": "Ready?", "isSelf": false, "at": 1,
    ]
    MockOutboundCore.install(port: port) { method, path, _ in
      if method == "POST" { return post(path) }
      switch path {
      case "/api/sessions":
        return (200, ["sessions": [SessionFixtures.chief, room]])
      case "/api/sessions/room":
        return (200, ["session": room, "replyRevision": "reply-v4", "messages": [last], "related": [], "results": []])
      case "/api/ledger":
        return (200, ["pending_me": [item], "waiting_other": [], "done_today": [], "life": []])
      default:
        return (404, ["error": "not found"])
      }
    }
    let context = try SessionFixtures.context(port: port, using: MockOutboundCore.self)
    await context.refresh()
    context.navigation.showDesk()
    await context.desk.refreshFrozenState()
    await context.desk.refresh()
    let episode = try #require(context.desk.selectedEpisode)
    context.desk.setCustomDraft(text, for: episode.id)
    return context
  }
}

@MainActor
@Test func outboundWorksWithoutFunnelAndBindsTheGroupReplyToTheSessionAndTask() async throws {
  let port = 29401
  let fixture = ReplyFixture(group: true)
  let context = try await fixture.open(port: port) { path in
    if path == fixture.prepare { return (201, fixture.delivery("draft")) }
    if path == fixture.decide { return (200, fixture.delivery("submitted")) }
    return (404, [:])
  }
  defer { context.reader.closeSessionWorkspace() }
  let desk = context.desk
  #expect(desk.coreApiReady && !desk.frozen)
  let ep = try #require(desk.selectedEpisode)
  let metadata = DeskProjection.outboundMetadata(for: ep, proposal: nil)
  #expect(metadata.targetKind == "group" && metadata.targetRef == fixture.stream)
  #expect(!metadata.ownerHasSentToTarget && !metadata.ownerHasPostedInTarget)
  #expect(metadata.provenance == [["kind": "conversation", "ref": fixture.stream, "sensitivity": "unknown"]])
  #expect(metadata.op["kind"] as? String == "reply" && metadata.op["target"] as? String == fixture.message)
  #expect(metadata.audience == [fixture.peerA, fixture.peerB])

  desk.privacyMasked = true
  await desk.submitOutbound(for: ep)
  #expect(!MockOutboundCore.calls(port: port).contains { $0.method == "POST" })
  desk.privacyMasked = false
  await desk.submitOutbound(for: ep)
  let calls = MockOutboundCore.calls(port: port)
  #expect(!calls.contains { $0.path == "/api/funnel" })
  let posts = calls.filter { $0.method == "POST" }
  try #require(posts.map(\.path) == [fixture.prepare, fixture.decide])
  let draft = try #require(posts[0].bodyJSON)
  #expect(Set(draft.keys) == ["text", "replyRevision", "obligations", "requestId"])
  #expect(UUID(uuidString: draft["requestId"] as? String ?? "") != nil)
  #expect(draft["text"] as? String == fixture.text)
  #expect(draft["replyRevision"] as? String == "reply-v4")
  #expect(draft["obligations"] as? [[String: String]] == [["id": "obl-1", "actionVersion": "action-v2"]])
  let decision = try #require(posts[1].bodyJSON)
  #expect(decision["decision"] as? String == "approve")
  #expect(decision["version"] as? Int == 3)
  #expect(decision["acknowledgedRedLines"] as? Bool == false)
  #expect(desk.pendingRedLineApproval == nil && desk.overlay.walReceipts.isEmpty)
  #expect(desk.superAgentToast == sessionText("macDeskSubmitted"))
  #expect(desk.errorMessage == sessionText("macDeskSubmitted"))
  #expect(desk.selectedEpisode?.staleReason == sessionText("macDeskSubmitted"))
  await desk.submitOutbound(for: ep)
  #expect(MockOutboundCore.calls(port: port).filter { $0.method == "POST" }.count == 2)
}

@MainActor
@Test func redLinesRequireExplicitOwnerConfirmationBeforeApprove() async throws {
  let port = 29402
  let fixture = ReplyFixture(group: false)
  let risks = ["sensitive_disclosure"]
  let context = try await fixture.open(port: port) { path in
    if path == fixture.prepare { return (201, fixture.delivery("draft", redLines: risks)) }
    if path == fixture.decide { return (200, fixture.delivery("confirmed", redLines: risks, evidence: "read_back")) }
    return (404, [:])
  }
  defer { context.reader.closeSessionWorkspace() }
  let desk = context.desk
  let ep = try #require(desk.selectedEpisode)
  let metadata = DeskProjection.outboundMetadata(for: ep, proposal: nil)
  #expect(metadata.targetKind == "dm" && metadata.audience == [fixture.peerA])
  await desk.submitOutbound(for: ep)
  #expect(MockOutboundCore.calls(port: port).filter { $0.method == "POST" }.map(\.path) == [fixture.prepare])
  #expect(desk.overlay.walReceipts.isEmpty)
  let pending = try #require(desk.currentRedLineApproval)
  #expect(pending.id == "delivery-1" && pending.draftRevision == 3)
  #expect(pending.redLines.map(\.code) == risks)
  #expect(pending.text == fixture.text && pending.head.last?.id == fixture.message)
  #expect(pending.source.stream == fixture.stream && pending.source.session.kind == .person)
  await desk.confirmPendingRedLineApproval()
  let calls = MockOutboundCore.calls(port: port)
  #expect(calls.filter { $0.method == "POST" }.map(\.path) == [fixture.prepare, fixture.decide])
  let approve = try #require(calls.first { $0.path == fixture.decide }?.bodyJSON)
  #expect(approve["decision"] as? String == "approve" && approve["version"] as? Int == 3)
  #expect(approve["acknowledgedRedLines"] as? Bool == true)
  #expect(desk.pendingRedLineApproval == nil && desk.errorMessage == nil)
  #expect(desk.overlay.walReceipts.map(\.id) == ["ref:test/local/message/confirmed-approval"])
  #expect(desk.overlay.walReceipts.first?.members == ep.memberVersions)
  #expect(desk.selectedEpisode?.status == .pending)
  #expect(desk.selectedEpisode?.draftSegments == nil)
  let afterReply = try #require(desk.selectedEpisode)
  #expect(desk.episodeReply(for: afterReply) == nil)
}

@MainActor
@Test func http400And409SurfaceVisiblyWithoutCreatingFakeWalReceipt() async throws {
  let fixture = ReplyFixture(group: false)
  for status in [400, 409] {
    let port = status == 400 ? 29403 : 29404
    let context = try await fixture.open(port: port) { path in
      if path == fixture.prepare {
        if status == 400 { return (400, ["error": "Invalid draft request"]) }
        return (201, fixture.delivery("draft"))
      }
      if path == fixture.decide { return (409, ["error": "stale_approval"]) }
      return (404, [:])
    }
    defer { context.reader.closeSessionWorkspace() }
    let desk = context.desk
    let ep = try #require(desk.selectedEpisode)
    await desk.submitOutbound(for: ep)
    let posts = MockOutboundCore.calls(port: port).filter { $0.method == "POST" }
    #expect(posts.map(\.path) == (status == 400 ? [fixture.prepare] : [fixture.prepare, fixture.decide]))
    #expect(desk.overlay.walReceipts.isEmpty)
    #expect(desk.errorMessage?.contains(String(status)) == true)
    #expect(desk.superAgentToast == desk.errorMessage)
    if status == 409 {
      #expect(desk.overlay.staleReasons[ep.id] == sessionText("macLedgerConflict409"))
      #expect(desk.selectedEpisode?.staleReason == desk.errorMessage)
    }
  }
}

@MainActor
@Test func unrecognizedRiskAndRevokedVisibilityCannotAuthorizeDelivery() async throws {
  let fixture = ReplyFixture(group: false)
  for port in [29407, 29408] {
    let risks = port == 29407 ? ["future_risk"] : ["first_contact"]
    let context = try await fixture.open(port: port) { path in
      if path == fixture.prepare { return (201, fixture.delivery("draft", redLines: risks)) }
      return (404, [:])
    }
    defer { context.reader.closeSessionWorkspace() }
    let desk = context.desk
    let ep = try #require(desk.selectedEpisode)
    await desk.submitOutbound(for: ep)
    let pending = try #require(desk.currentRedLineApproval)
    #expect(pending.redLines.map(\.code) == risks)
    if port == 29408 {
      context.reader.liveFailure(CoreError.forbidden)
      #expect(desk.currentRedLineApproval == nil)
    }
    await desk.confirmPendingRedLineApproval()
    if port == 29407 { #expect(desk.errorMessage == sessionText("mac_room_unknownRisk")) }
    #expect(desk.overlay.walReceipts.isEmpty)
    #expect(MockOutboundCore.calls(port: port).filter { $0.method == "POST" }.map(\.path) == [fixture.prepare])
  }
}

@MainActor
@Test func taskDeliveryRejectsAnUndoCardAndRequiresReadBackForAReceipt() async throws {
  let fixture = ReplyFixture(group: false)
  for port in [29409, 29410] {
    let undoCard = port == 29409
    let context = try await fixture.open(port: port) { path in
      if path == fixture.prepare {
        var draft = fixture.delivery("draft")
        if undoCard {
          draft["level"] = "auto_undo"
          draft["undo"] = ["phase": "waiting", "remainingMs": 60_000, "visibleMs": 0]
        }
        return (201, draft)
      }
      if path == fixture.decide { return (200, fixture.delivery("confirmed", evidence: "provider_accepted")) }
      return (404, [:])
    }
    defer { context.reader.closeSessionWorkspace() }
    let desk = context.desk
    let episode = try #require(desk.selectedEpisode)
    await desk.submitOutbound(for: episode)
    let posts = MockOutboundCore.calls(port: port).filter { $0.method == "POST" }
    #expect(posts.map(\.path) == (undoCard ? [fixture.prepare] : [fixture.prepare, fixture.decide]))
    #expect(desk.errorMessage == sessionText(undoCard ? "delivery_changed" : "macDeskAccepted"))
    #expect(desk.pendingUndo == nil && desk.overlay.walReceipts.isEmpty)
    #expect(desk.selectedEpisode?.status == .pending)
  }
}

@Test func outboundMetadataDerivesTopicDmGroupAndNonEmptyAudience() throws {
  let page = try JSONDecoder().decode(
    LedgerPage.self,
    from: Data("""
    {
      "pending_me": [
        {
          "id": "obl_topic_1",
          "project": "proj_topic",
          "entityKey": "ref:feishu/t1/conversation/oc_topic_9",
          "state": "pending_me",
          "conclusion": "话题跟进",
          "systemOfRecord": "chat",
          "history": [{ "state": "pending_me", "occurredAt": "2026-12-04T09:00:00Z", "reason": "请跟进" }]
        }
      ],
      "waiting_other": [],
      "done_today": [],
      "life": []
    }
    """.utf8)
  )
  let proposal = try JSONDecoder().decode(
    RuleProposal.self,
    from: Data("""
    {
      "origin": "obl_topic_1",
      "project": "proj_topic",
      "conditions": [
        { "leaf": { "field": "counterparty", "op": "eq", "value": "ou_user_01" }, "label": "对方是「user_01」", "selected": true },
        { "leaf": { "field": "conversation", "op": "eq", "value": "ref:feishu/t1/conversation/oc_topic_9" }, "label": "话题「发布跟进」", "selected": true }
      ]
    }
    """.utf8)
  )
  let now = try #require(DeskProjection.parseISO("2026-12-04T10:00:00Z"))
  let built = DeskProjection.build(
    page: page,
    details: [:],
    proposals: ["obl_topic_1": proposal],
    knowledgeById: [:],
    noticeKnowledgeByObligation: [:],
    noticeKnowledgeByPrefix: [],
    overlay: DeskOverlay(),
    now: now
  )
  let ep = try #require(built.episodes.first)
  let meta = DeskProjection.outboundMetadata(for: ep, proposal: proposal)
  #expect(meta.targetKind == "topic")
  #expect(meta.targetRef == "ref:feishu/t1/conversation/oc_topic_9")
  #expect((meta.op["kind"] as? String) == "send")
  #expect(meta.audience == ["ref:feishu/t1/participant/ou_user_01"])
  #expect(meta.ownerHasSentToTarget == false)
  #expect(meta.ownerHasPostedInTarget == false)
  #expect(meta.provenance.contains { $0["kind"] == "conversation" && $0["ref"] == "ref:feishu/t1/conversation/oc_topic_9" && $0["sensitivity"] == "unknown" })
}

@MainActor
@Test func refreshSuperAgentPopulatesThreePlanesDreamAndSuppressedWithoutFunnel() async throws {
  let port = 29405
  let lock = NSLock()
  var isReverted = false
  MockOutboundCore.install(port: port) { method, path, _ in
    let revertedSnapshot = lock.withLock { isReverted }
    if method == "GET" && path == "/api/funnel" {
      return (404, ["error": "funnel removed"])
    }
    if method == "GET" && path == "/api/desk" {
      var briefItems: [[String: Any]] = []
      if !revertedSnapshot {
        briefItems.append([
          "id": "dream_42",
          "kind": "dream",
          "title": "昨晚自动更新了 4 页，查看 diff / 一键撤销 (git revert)",
          "project": "memory",
          "category": "kb_dream",
          "disposition": "brief",
          "reason": "Consolidated 4 pages in work-brain",
          "dueAt": NSNull(),
        ])
      }
      briefItems.append([
        "id": "cand_b1",
        "kind": "candidate",
        "title": "构建通知摘要",
        "project": "proj_alpha",
        "category": "recognized_card",
        "disposition": "brief",
        "reason": "常规广播自动折入简报",
        "dueAt": NSNull(),
      ])
      return (200, [
        "pending_me": [[
          "id": "obl_p1",
          "stream": "ref:feishu/t1/conversation/oc_p1",
          "title": "确认灰度窗口",
          "project": "proj_alpha",
          "category": "chat",
          "priority": "P1",
          "disposition": "interrupt",
          "state": "pending_me",
          "dueAt": NSNull(),
          "pendingSince": "2026-12-04T08:00:00Z",
          "freshness": "UNVERIFIED",
          "itemCount": 1,
          "items": [[
            "id": "obl_p1",
            "title": "确认灰度窗口",
            "category": "chat",
            "priority": "P1",
            "dueAt": NSNull(),
          ]],
        ]],
        "waiting_other": [[
          "id": "obl_w1",
          "stream": "ref:feishu/t1/conversation/oc_w1",
          "title": "等待 peer_a 确认日志",
          "project": "proj_alpha",
          "category": "chat",
          "priority": "P2",
          "disposition": "ledger",
          "state": "answered_unverified",
          "dueAt": NSNull(),
          "pendingSince": "2026-12-04T07:00:00Z",
          "freshness": "UNVERIFIED",
          "itemCount": 1,
          "items": [[
            "id": "obl_w1",
            "title": "等待 peer_a 确认日志",
            "category": "chat",
            "priority": "P2",
            "dueAt": NSNull(),
          ]],
          "replyStatus": "answered_unverified",
          "unverifiedReplyRef": "ref:feishu/t1/message/om_img_99",
          "reason": "对方回复了图片/截图，待核验",
        ]],
        "brief": briefItems,
        "suppressed_count": 7,
      ])
    }
    if method == "GET" && path == "/api/mutes" {
      return (200, ["items": [["id": "m1", "kind": "template", "target": "ci_bot", "label": "CI 推送", "active": true]]])
    }
    if method == "GET" && path == "/api/memory" {
      return (200, ["items": [["id": "mem1", "section": "user", "project": "global", "key": "rhythm", "value": "morning_focus"]]])
    }
    if method == "GET" && path == "/api/memory/status" {
      return (200, [
        "paused": false,
        "dreamRuns": [[
          "dreamId": "dream_42",
          "triggerKind": "nightly",
          "status": revertedSnapshot ? "manual_reverted" : "committed",
          "pagesUpdated": 4,
          "diffSummary": "+4 pages",
          "filesChanged": ["work-brain/MEMORY.md"],
        ]],
      ])
    }
    if method == "GET" && path == "/api/digest/latest" {
      return (200, [
        "slot": "morning",
        "generatedAt": "2026-12-05T08:30:00Z",
        "text": "【工作大脑早报】待你处理 1 · 等对方 1 · 简报 2 · 已替你挡下 7 条",
      ])
    }
    if method == "GET" && path == "/api/memory/dream/dream_42/diff" {
      return (200, ["diff": "--- a/MEMORY.md\n+++ b/MEMORY.md\n+Updated truth"])
    }
    if method == "POST" && path == "/api/memory/dream/dream_42/revert" {
      lock.withLock { isReverted = true }
      return (200, [
        "ok": true,
        "dreamRun": [
          "dreamId": "dream_42",
          "triggerKind": "nightly",
          "status": "manual_reverted",
          "pagesUpdated": 4,
          "diffSummary": "+4 pages",
          "revertedAt": 1700000008000,
        ],
      ])
    }
    return (404, ["error": "unexpected \(method) \(path)"])
  }

  let desk = try makeMockDeskStore(port: port)
  await desk.refreshSuperAgent()

  #expect(desk.deskPendingMe.count == 1)
  #expect(desk.deskPendingMe[0].id == "obl_p1")
  #expect(desk.deskWaitingOther.count == 1)
  #expect(desk.deskWaitingOther[0].isAnsweredUnverified == true)
  #expect(desk.deskWaitingOther[0].unverifiedReplyRef == "ref:feishu/t1/message/om_img_99")
  #expect(desk.deskBriefItems.count == 2)
  #expect(desk.suppressedCount == 7)
  #expect(desk.quickMutes.count == 1)
  #expect(desk.ownerMemory.count == 1)
  #expect(desk.activeDreamBrief?.dreamId == "dream_42")
  #expect(desk.activeDreamBrief?.pagesUpdated == 4)

  let diff = await desk.fetchDreamDiff(dreamId: "dream_42")
  #expect(diff?.contains("+Updated truth") == true)

  let reverted = await desk.revertDreamRun(dreamId: "dream_42")
  #expect(reverted == true)
  #expect(desk.dreamRuns.first?.status == "manual_reverted")

  let calls = MockOutboundCore.calls(port: port)
  #expect(!calls.contains { $0.path == "/api/funnel" })
  #expect(calls.contains { $0.method == "GET" && $0.path == "/api/desk" })
  #expect(calls.contains { $0.method == "GET" && $0.path == "/api/memory/dream/dream_42/diff" })
  #expect(calls.contains { $0.method == "POST" && $0.path == "/api/memory/dream/dream_42/revert" })
}

@MainActor
@Test func setFrozenAndSendChiefMessageWorkViaCoreApiReadyWithoutFunnel() async throws {
  let port = 29406
  MockOutboundCore.install(port: port) { method, path, body in
    if method == "GET" && path == "/api/sessions" {
      return (200, ["sessions": [SessionFixtures.chief]])
    }
    if method == "GET" && path == "/api/sessions/chief" {
      return (200, ["session": SessionFixtures.chief, "results": [], "related": [], "messages": []])
    }
    if method == "GET" && path == "/api/funnel" {
      return (404, ["error": "funnel removed"])
    }
    if method == "GET" && path == "/api/health" {
      return (200, ["ok": true])
    }
    if method == "POST" && path == "/api/stop" {
      return (200, ["owner": "fixture", "stopped": true, "on": true, "updatedAt": 2])
    }
    if method == "POST" && path == "/api/chief/ask", let id = body?["requestId"] as? String {
      return (200, SessionFixtures.chiefAnswer("当前有 1 项待处理事项，已按 Core 实查汇总。", requestID: id))
    }
    if method == "GET" && path == "/api/desk" {
      return (200, ["pending_me": [], "waiting_other": [], "brief": [], "suppressed_count": 0])
    }
    return (404, ["error": "not found"])
  }

  let context = try SessionFixtures.context(port: port, using: MockOutboundCore.self)
  await context.refresh()
  let chief = try #require(context.navigation.current)
  let input = context.navigation.chiefDraft(context, session: chief)
  let desk = context.desk
  let stopped = await desk.syncFrozenState(true)
  #expect(stopped == true)
  #expect(desk.coreApiReady == true)
  #expect(desk.frozen == true)

  try #require(desk.sendChiefMessage("总结当前待办", input: input, in: context))
  try await SessionFixtures.waitUntil { !input.thinking }
  #expect(input.messages.map(\.own) == [true, false])
  #expect(input.messages.last?.text == "当前有 1 项待处理事项，已按 Core 实查汇总。")
  #expect(input.messages.last?.ref == "desk/summary")
  #expect(input.loadFailure == nil && desk.chiefOfflineError == nil)
  #expect(desk.frozen)

  let calls = MockOutboundCore.calls(port: port)
  #expect(calls.contains { $0.method == "POST" && $0.path == "/api/stop" && ($0.bodyJSON?["stopped"] as? Bool) == true })
  #expect(calls.contains { $0.method == "POST" && $0.path == "/api/chief/ask" })
  #expect(!calls.contains { $0.path == "/api/funnel" })
}
