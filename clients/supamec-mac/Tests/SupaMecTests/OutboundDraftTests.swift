import AppKit
import Testing
@testable import SupaMecClient
import SupaMecAPI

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
      "avatar": ["kind": "monogram", "text": "R", "color": "#264673"],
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
    MockCore.install(port: port) { method, path, _, _ in
      if method == "POST" {
        let (status, body) = post(path)
        return MockCore.json(status, body)
      }
      switch path {
      case "/api/stop":
        return MockCore.json(200, ["owner": "fixture", "stopped": false, "on": false, "updatedAt": 1])
      case "/api/sessions":
        return MockCore.json(200, ["sessions": [SessionFixtures.chief, room]])
      case "/api/sessions/room":
        return MockCore.json(200, ["session": room, "replyRevision": "reply-v4", "messages": [last], "related": [], "results": []])
      case "/api/ledger":
        return MockCore.json(200, ["pending_me": [item], "waiting_other": [], "done_today": [], "life": []])
      default:
        return MockCore.json(404, ["error": "not found"])
      }
    }
    let context = try SessionFixtures.context(port: port, using: MockCore.self)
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
  let preparedReply = try #require(desk.episodeReply(for: ep))
  #expect(preparedReply.stream == fixture.stream)
  #expect(preparedReply.session.kind == .group)

  desk.privacyMasked = true
  await desk.submitOutbound(for: ep)
  #expect(!MockCore.calls(port: port).contains { $0.method == "POST" })
  desk.privacyMasked = false
  await desk.submitOutbound(for: ep)
  let calls = MockCore.calls(port: port)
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
  #expect(MockCore.calls(port: port).filter { $0.method == "POST" }.count == 2)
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
  await desk.submitOutbound(for: ep)
  #expect(MockCore.calls(port: port).filter { $0.method == "POST" }.map(\.path) == [fixture.prepare])
  #expect(desk.overlay.walReceipts.isEmpty)
  let pending = try #require(desk.currentRedLineApproval)
  #expect(pending.id == "delivery-1" && pending.draftRevision == 3)
  #expect(pending.redLines.map(\.code) == risks)
  #expect(pending.text == fixture.text && pending.head.last?.id == fixture.message)
  #expect(pending.source.stream == fixture.stream && pending.source.session.kind == .person)
  await desk.confirmPendingRedLineApproval()
  let calls = MockCore.calls(port: port)
  #expect(calls.filter { $0.method == "POST" }.map(\.path) == [fixture.prepare, fixture.decide])
  let approve = try #require(calls.first { $0.path == fixture.decide }?.bodyJSON)
  #expect(approve["decision"] as? String == "approve" && approve["version"] as? Int == 3)
  #expect(approve["acknowledgedRedLines"] as? Bool == true)
  #expect(desk.pendingRedLineApproval == nil && desk.errorMessage == nil)
  #expect(desk.overlay.walReceipts.map(\.id) == ["ref:test/local/message/confirmed-approval"])
  #expect(desk.overlay.walReceipts.first?.members == ep.memberVersions)
  #expect(desk.selectedEpisode?.status == .pending)
  #expect(desk.selectedEpisode?.canReply == false)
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
    let posts = MockCore.calls(port: port).filter { $0.method == "POST" }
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
    #expect(MockCore.calls(port: port).filter { $0.method == "POST" }.map(\.path) == [fixture.prepare])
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
    let posts = MockCore.calls(port: port).filter { $0.method == "POST" }
    #expect(posts.map(\.path) == (undoCard ? [fixture.prepare] : [fixture.prepare, fixture.decide]))
    #expect(desk.errorMessage == sessionText(undoCard ? "delivery_changed" : "macDeskAccepted"))
    #expect(desk.pendingUndo == nil && desk.overlay.walReceipts.isEmpty)
    #expect(desk.selectedEpisode?.status == .pending)
  }
}

@MainActor
@Test func autoUndoIsBoundToTheVisibleSessionCardAndDraftVersion() async throws {
  let port = 29454
  let stream = "ref:channel/local/conversation/room_auto"
  let room: [String: Any] = [
    "id": "room", "owner": "fixture", "scenario": "work", "kind": "person", "title": "Peer",
    "surface": "builtin:conversation", "attention": "needs", "attentionCount": 1,
    "canDeliver": true, "level": "auto_undo", "streams": [stream],
    "pinned": false, "muted": false, "updatedAt": 1,
    "avatar": ["kind": "monogram", "text": "P", "color": "#264673"],
  ]
  let card: [String: Any] = [
    "id": "auto-1", "version": 2, "level": "auto_undo", "channel": "needs", "messageId": "msg-1",
    "state": "draft", "text": "Release update", "redLines": [], "createdAt": 1,
    "undo": ["phase": "waiting", "remainingMs": 60_000, "visibleMs": 0],
  ]
  let decisionPath = "/api/sessions/room/deliveries/auto-1/decision"
  MockCore.install(port: port) { method, path, _, body in
    switch (method, path) {
    case ("GET", "/api/sessions"):
      return MockCore.json(200, ["sessions": [SessionFixtures.chief, room]])
    case ("GET", "/api/stop"):
      return MockCore.json(200, ["owner": "fixture", "stopped": false, "on": false, "updatedAt": 1])
    case ("GET", "/api/sessions/room"):
      let message: [String: Any] = [
        "id": "msg-1", "stream": stream, "author": "peer", "name": "Peer",
        "text": "Ready?", "isSelf": false, "at": 1,
      ]
      var detail: [String: Any] = ["session": room, "messages": [message], "related": [], "results": []]
      let rejected = MockCore.calls(port: port).contains {
        $0.path == decisionPath && $0.bodyJSON?["decision"] as? String == "reject"
      }
      if !rejected { detail["delivery"] = card }
      return MockCore.json(200, detail)
    case ("POST", decisionPath):
      var updated = card
      if body?["decision"] as? String == "visible" {
        updated["undo"] = ["phase": "counting", "remainingMs": 58_200, "visibleMs": 1_800]
      } else if body?["decision"] as? String == "reject" {
        updated["state"] = "denied"
        updated["undo"] = nil
      } else {
        return MockCore.json(400, ["error": "unexpected decision"])
      }
      return MockCore.json(200, updated)
    default:
      return MockCore.json(404, ["error": "unexpected"])
    }
  }

  let context = try SessionFixtures.context(port: port, using: MockCore.self)
  await context.refresh()
  context.navigation.open("room")
  await context.desk.refreshFrozenState()
  let row = try #require(context.navigation.current)
  let model = NativeRoomModel(context: context, session: row)
  _ = NSApplication.shared
  let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 420, height: 180),
                        styleMask: .borderless, backing: .buffered, defer: true)
  defer { model.suspend(); window.orderOut(nil) }
  model.visibility.host = window.contentView
  model.load()
  await model.operation?.value
  let draft = try #require(model.detail?.delivery)
  #expect(draft.id == "auto-1" && draft.undo?.remainingMs == 60_000)
  #expect(draft.undo?.phase == .waiting && model.canSend)
  model.tickUndo()
  #expect(model.undoPaused && model.pulse == nil)
  #expect(!MockCore.calls(port: port).contains { $0.method == "POST" })

  let button = NativeRoomUndoButton.Coordinator(draft)
  button.room = model
  var changed = draft
  changed.version += 1
  #expect(!button.matches(changed))
  changed = draft
  changed.messageId = "later-message"
  #expect(!button.matches(changed))

  let counting = try await context.client.send(CoreAPI.decideDelivery(
    sessionId: row.id, deliveryId: draft.id, .init(decision: .visible, version: draft.version, continuousMs: 1800)
  ))
  #expect(counting.undo?.phase == .counting && counting.undo?.remainingMs == 58_200)
  #expect(button.matches(counting))
  model.updateCard(counting)
  button.undo()
  await model.operation?.value
  try await SessionFixtures.waitUntil { !model.busy }
  #expect(model.detail?.session.id == "room" && model.detail?.delivery == nil)
  let posts = MockCore.calls(port: port).filter { $0.method == "POST" }
  try #require(posts.map(\.path) == [decisionPath, decisionPath])
  #expect(posts.compactMap { $0.bodyJSON?["decision"] as? String } == ["visible", "reject"])
  #expect(posts.allSatisfy { $0.bodyJSON?["version"] as? Int == 2 })
  #expect(posts[0].bodyJSON?["continuousMs"] as? Int == 1800 && posts[1].bodyJSON?["continuousMs"] == nil)
}

@MainActor
@Test func aMessageThatMayHaveBeenSentIsSettledInTheOwnersWords() async throws {
  let port = 29411
  let fixture = ReplyFixture(group: false)
  let resolve = "/api/intents/k1/resolve"
  let intent: [String: Any] = [
    "owner": "fixture", "idempotencyKey": "k2", "project": "session/room", "sourceRef": "s", "draftRevision": 1, "resendIndex": 1,
    "target": fixture.stream, "targetKind": "dm", "op": ["kind": "send", "text": "The blue one."], "knowledgeRevisions": [],
    "audience": [fixture.peerA], "grantVersion": "source:fixture", "provenance": [], "redLines": [], "audienceWarnings": [],
    "state": "draft", "createdAt": 1, "approvedAt": NSNull(), "submittedAt": NSNull(), "resolvedAt": NSNull(), "updatedAt": 1,
  ]
  let answers: [(UnconfirmedSendChoice, Int, [String: Any], SettledSend)] = [
    (.sent, 200, ["action": "mark_sent", "intent": intent], SettledSend(key: "send_settled_sent")),
    (.drop, 200, ["action": "abandon", "intent": intent], SettledSend(key: "send_settled_dropped")),
    (.again, 200, ["action": "mark_sent", "intent": intent], SettledSend(key: "send_settled_arrived")),
    (.again, 409, ["error": "x", "code": "conflict"], SettledSend(key: "send_refused_source", refused: true)),
    (.drop, 409, ["error": "x", "code": "invalid_state"], SettledSend(key: "send_refused_settled", refused: true)),
    // The conversation shows no draft to send, so the words go to the message box and the hidden draft is dropped.
    (.again, 200, ["action": "resend", "intent": intent], SettledSend(key: "send_settled_box", putBack: "The blue one.")),
  ]
  let send = UnconfirmedSend(id: "k1", text: "The blue one. 〔AI分身〕", accepted: false)
  for (choice, status, body, expected) in answers {
    let context = try await fixture.open(port: port) { path in path == resolve ? (status, body) : (404, [:]) }
    defer { context.reader.closeSessionWorkspace() }
    #expect(await context.client.settle(send, choice, in: "room") == expected)
    #expect(sessionText(expected.key) != expected.key)
    #expect(MockCore.calls(port: port).filter { $0.method == "POST" }.map(\.path)
      == [resolve] + (expected.putBack == nil ? [] : ["/api/sessions/room/deliveries/k2/decision"]))
  }
}
