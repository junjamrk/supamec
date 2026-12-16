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
      handlers[port] = handler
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

@MainActor
@Test func outboundWorksWithoutFunnelAndUsesValidOpKindAudienceAndTargetKind() async throws {
  let port = 29401
  let msgRef = "ref:feishu/t1/message/om_msg_100"
  let convRef = "ref:feishu/t1/conversation/oc_group_alpha"
  let peerARef = "ref:feishu/t1/participant/ou_peer_a"
  let peerBRef = "ref:feishu/t1/participant/ou_peer_b"

  MockOutboundCore.install(port: port) { method, path, _ in
    if method == "GET" && path == "/api/health" {
      return (200, ["ok": true])
    }
    if method == "GET" && path == "/api/ledger" {
      let item: [String: Any] = [
        "id": "obl_grp_1",
        "owner": "ref:feishu/t1/participant/ou_owner",
        "project": "proj_alpha",
        "entityKey": convRef,
        "state": "pending_me",
        "conclusion": "确认发布排期",
        "systemOfRecord": "chat",
        "sourceNames": [
          peerARef: "peer_a",
          peerBRef: "peer_b",
        ],
        "history": [
          [
            "state": "pending_me",
            "occurredAt": "2026-12-04T08:00:00Z",
            "reason": "请确认发布排期",
            "evidence": [["kind": "event", "ref": msgRef]],
          ],
        ],
      ]
      return (200, ["pending_me": [item], "waiting_other": [], "done_today": [], "life": []])
    }
    if method == "GET" && path == "/api/obligations/obl_grp_1" {
      return (404, ["error": "not found"])
    }
    if method == "GET" && path == "/api/obligations/obl_grp_1/rule" {
      return (200, [
        "origin": "obl_grp_1",
        "project": "proj_alpha",
        "conditions": [
          [
            "leaf": ["field": "counterparty", "op": "eq", "value": peerARef],
            "label": "对方是「peer_a」",
            "selected": true,
          ],
          [
            "leaf": ["field": "conversation", "op": "eq", "value": convRef],
            "label": "会话「proj_alpha 群」",
            "selected": true,
          ],
        ],
      ])
    }
    if method == "GET" && path == "/api/funnel" {
      // Funnel intentionally absent (removed in v2)! Core outbound must NOT depend on funnelPage != nil.
      return (404, ["error": "funnel removed"])
    }
    if method == "POST" && path == "/api/drafts" {
      return (201, [
        "intent": [
          "idempotencyKey": "ikey_clean_001",
          "draftRevision": 1,
          "state": "draft",
          "redLines": [] as [[String: Any]],
        ],
        "redLines": [] as [[String: Any]],
        "audienceWarnings": [] as [[String: Any]],
      ])
    }
    if method == "POST" && path == "/api/intents/ikey_clean_001/approve" {
      return (200, [
        "intent": ["idempotencyKey": "ikey_clean_001", "state": "submitted"],
        "state": "submitted",
      ])
    }
    return (404, ["error": "unexpected \(method) \(path)"])
  }

  let desk = try makeMockDeskStore(port: port)
  await desk.refresh()

  #expect(desk.coreApiReady == true)
  let ep = try #require(desk.episodes.first)

  await desk.submitOutbound(for: ep)

  let calls = MockOutboundCore.calls(port: port)
  let rawDraftCall = calls.first { $0.method == "POST" && $0.path == "/api/drafts" }
  let draftCall = try #require(rawDraftCall)
  let draftBody = try #require(draftCall.bodyJSON)
  #expect((draftBody["targetKind"] as? String) == "group")
  #expect((draftBody["target"] as? String) == convRef)
  #expect((draftBody["ownerHasSentToTarget"] as? Bool) == false)
  #expect((draftBody["ownerHasPostedInTarget"] as? Bool) == false)
  let provenance = try #require(draftBody["provenance"] as? [[String: Any]])
  #expect(!provenance.isEmpty)
  #expect(provenance.allSatisfy { ($0["sensitivity"] as? String) == "unknown" })

  let op = try #require(draftBody["op"] as? [String: Any])
  #expect((op["kind"] as? String) == "reply")
  #expect((op["target"] as? String) == msgRef)

  let audience = try #require(draftBody["audience"] as? [String])
  #expect(!audience.isEmpty)
  #expect(audience.contains(peerARef))
  #expect(audience.contains(peerBRef))

  let rawApproveCall = calls.first { $0.method == "POST" && $0.path == "/api/intents/ikey_clean_001/approve" }
  let approveCall = try #require(rawApproveCall)
  let approveBody = try #require(approveCall.bodyJSON)
  #expect((approveBody["acknowledgedRedLines"] as? Bool) == false)

  #expect(desk.pendingRedLineApproval == nil)
  #expect(desk.errorMessage == nil)
  #expect(desk.overlay.walReceipts.isEmpty)
  #expect(desk.superAgentToast == "已提交，等待回执")
}

@MainActor
@Test func redLinesRequireExplicitOwnerConfirmationBeforeApprove() async throws {
  let port = 29402
  MockOutboundCore.install(port: port) { method, path, _ in
    if method == "GET" && path == "/api/health" {
      return (200, ["ok": true])
    }
    if method == "GET" && path == "/api/ledger" {
      let item: [String: Any] = [
        "id": "obl_dm_1",
        "owner": "ref:feishu/t1/participant/ou_owner",
        "project": "proj_beta",
        "entityKey": "ref:feishu/t1/conversation/oc_dm_1",
        "state": "pending_me",
        "conclusion": "同步指标结论",
        "systemOfRecord": "chat",
        "history": [
          ["state": "pending_me", "occurredAt": "2026-12-04T09:00:00Z", "reason": "请确认指标"],
        ],
      ]
      return (200, ["pending_me": [item], "waiting_other": [], "done_today": [], "life": []])
    }
    if method == "POST" && path == "/api/drafts" {
      return (201, [
        "intent": [
          "idempotencyKey": "ikey_redline_002",
          "draftRevision": 1,
          "state": "draft",
          "redLines": [
            [
              "code": "sensitive_disclosure",
              "reason": "Draft uses unknown sensitivity provenance",
              "refs": ["ref:feishu/t1/conversation/oc_secret"],
            ],
          ],
        ],
        "redLines": [
          [
            "code": "sensitive_disclosure",
            "reason": "Draft uses unknown sensitivity provenance",
            "refs": ["ref:feishu/t1/conversation/oc_secret"],
          ],
        ],
      ])
    }
    if method == "POST" && path == "/api/intents/ikey_redline_002/approve" {
      return (200, ["state": "confirmed", "receipt": "ref:test/local/message/confirmed-approval"])
    }
    return (404, ["error": "not found"])
  }

  let desk = try makeMockDeskStore(port: port)
  await desk.refresh()
  let ep = try #require(desk.episodes.first)

  await desk.submitOutbound(for: ep)

  // Must NOT auto-approve when redLines are present!
  let callsBeforeConfirm = MockOutboundCore.calls(port: port)
  #expect(!callsBeforeConfirm.contains(where: { $0.path.contains("/approve") }))
  #expect(desk.overlay.walReceipts.isEmpty)
  let pending = try #require(desk.pendingRedLineApproval)
  #expect(pending.idempotencyKey == "ikey_redline_002")
  #expect(pending.redLines.map(\.code) == ["sensitive_disclosure"])

  // Second explicit owner confirmation sends acknowledgedRedLines = true.
  await desk.confirmPendingRedLineApproval()
  let callsAfterConfirm = MockOutboundCore.calls(port: port)
  let rawApproveCall = callsAfterConfirm.first { $0.path == "/api/intents/ikey_redline_002/approve" }
  let approveCall = try #require(rawApproveCall)
  #expect((approveCall.bodyJSON?["acknowledgedRedLines"] as? Bool) == true)
  #expect(desk.pendingRedLineApproval == nil)
  #expect(desk.overlay.walReceipts.first?.id == "ref:test/local/message/confirmed-approval")
}

@MainActor
@Test func http400And409SurfaceVisiblyWithoutCreatingFakeWalReceipt() async throws {
  let port = 29403
  MockOutboundCore.install(port: port) { method, path, _ in
    if method == "GET" && path == "/api/health" {
      return (200, ["ok": true])
    }
    if method == "GET" && path == "/api/ledger" {
      let item: [String: Any] = [
        "id": "obl_err_1",
        "project": "proj_gamma",
        "state": "pending_me",
        "conclusion": "测试失败透传",
        "systemOfRecord": "chat",
        "history": [
          ["state": "pending_me", "occurredAt": "2026-12-04T09:00:00Z", "reason": "请确认"],
        ],
      ]
      return (200, ["pending_me": [item], "waiting_other": [], "done_today": [], "life": []])
    }
    if method == "POST" && path == "/api/drafts" {
      return (400, ["error": "Invalid draft request"])
    }
    return (404, ["error": "not found"])
  }

  let desk = try makeMockDeskStore(port: port)
  await desk.refresh()
  let ep = try #require(desk.episodes.first)

  await desk.submitOutbound(for: ep)
  #expect(desk.overlay.walReceipts.isEmpty)
  #expect(desk.errorMessage?.contains("400") == true)
  #expect(desk.superAgentToast?.contains("400") == true)

  // Now verify 409 stale_approval surfaces into staleReasons without creating a WAL receipt
  let port409 = 29404
  MockOutboundCore.install(port: port409) { method, path, _ in
    if method == "GET" && path == "/api/health" { return (200, ["ok": true]) }
    if method == "GET" && path == "/api/ledger" {
      let item: [String: Any] = [
        "id": "obl_409_1",
        "project": "proj_delta",
        "state": "pending_me",
        "conclusion": "测试 409",
        "systemOfRecord": "chat",
        "history": [["state": "pending_me", "occurredAt": "2026-12-04T09:00:00Z", "reason": "请确认"]],
      ]
      return (200, ["pending_me": [item], "waiting_other": [], "done_today": [], "life": []])
    }
    if method == "POST" && path == "/api/drafts" {
      return (201, ["intent": ["idempotencyKey": "ikey_409", "draftRevision": 1, "state": "draft", "redLines": []]])
    }
    if method == "POST" && path == "/api/intents/ikey_409/approve" {
      return (409, ["error": "stale_approval", "code": "stale_approval"])
    }
    return (404, ["error": "not found"])
  }

  let desk409 = try makeMockDeskStore(port: port409)
  await desk409.refresh()
  let ep409 = try #require(desk409.episodes.first)
  await desk409.submitOutbound(for: ep409)

  #expect(desk409.overlay.walReceipts.isEmpty)
  #expect(desk409.overlay.staleReasons[ep409.id]?.contains("409") == true)
  #expect(desk409.errorMessage?.contains("409") == true)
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
  MockOutboundCore.install(port: port) { method, path, _ in
    if method == "GET" && path == "/api/funnel" {
      return (404, ["error": "funnel removed"])
    }
    if method == "GET" && path == "/api/health" {
      return (200, ["ok": true])
    }
    if method == "POST" && path == "/api/stop" {
      return (200, ["ok": true])
    }
    if method == "POST" && path == "/api/chief/ask" {
      return (200, [
        "answer": "当前有 1 项待处理事项，已按 Core 实查汇总。",
        "citations": ["desk/summary"],
      ])
    }
    if method == "GET" && path == "/api/desk" {
      return (200, ["pending_me": [], "waiting_other": [], "brief": [], "suppressed_count": 0])
    }
    return (404, ["error": "not found"])
  }

  let desk = try makeMockDeskStore(port: port)
  let stopped = await desk.syncFrozenState(true)
  #expect(stopped == true)
  #expect(desk.coreApiReady == true)
  #expect(desk.frozen == true)

  await desk.sendChiefMessage("总结当前待办")
  #expect(desk.overlay.chiefMessages.last?.text.contains("当前有 1 项待处理事项") == true)

  let calls = MockOutboundCore.calls(port: port)
  #expect(calls.contains { $0.method == "POST" && $0.path == "/api/stop" && ($0.bodyJSON?["stopped"] as? Bool) == true })
  #expect(calls.contains { $0.method == "POST" && $0.path == "/api/chief/ask" })
  #expect(!calls.contains { $0.path == "/api/funnel" })
}
