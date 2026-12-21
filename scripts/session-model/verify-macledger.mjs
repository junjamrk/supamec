import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// Run after swift build. The native store talks only to this in-memory URLProtocol.
const check = String.raw`
import Foundation
import SupaMecAPI
@testable import SupaMecClient

typealias JSON = [String: Any]

final class Peer: URLProtocol {
  static let stream = "ref:fixture/demo/conversation/room"
  static let sessionID = "work:group:room"
  static var room: JSON = [
    "id": sessionID, "owner": "owner", "scenario": "work", "kind": "group", "title": "Verified room",
    "source": ["id": "fixture", "label": "Test source"], "streams": [stream], "episodeIds": ["a", "b", "c"],
    "avatar": ["kind": "image", "asset": "group-launch"],
    "canDeliver": true, "level": "ask", "surface": "builtin:chat", "updatedAt": 1,
    "attention": "needs", "attentionCount": 2, "muted": false, "pinned": false,
  ]
  static var extraRooms: [JSON] = []
  static var includeKnowledge = false
  static var detailOverride: JSON = [:]
  static var stopOwner = "owner"
  static var stopped = false
  static var head = "head"
  static var revision: String? = String(repeating: "a", count: 64)
  static var card: JSON?
  static var rows: [JSON] = []
  static var drafts: [JSON] = []
  static var decisions: [JSON] = []
  static var latest: JSON = [:]
  static var prepareOverride: JSON = [:]
  static var resultOverride: JSON = [:]
  static var approveStatus = 200
  static var redLines = ["first_contact"]
  static var beforeDraftResponse: (@MainActor () -> Void)?
  static var beforeDecisionResponse: (@MainActor () -> Void)?
  static var actions: [String] = []
  static var unexpected: [String] = []
  override class func canInit(with request: URLRequest) -> Bool { true }
  override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
  override func stopLoading() {}
  private func payload() -> JSON {
    var data = request.httpBody ?? Data()
    if let stream = request.httpBodyStream {
      stream.open()
      defer { stream.close() }
      var bytes = [UInt8](repeating: 0, count: 4096)
      while stream.hasBytesAvailable {
        let count = stream.read(&bytes, maxLength: bytes.count)
        if count <= 0 { break }
        data.append(bytes, count: count)
      }
    }
    return try! JSONSerialization.jsonObject(with: data) as! JSON
  }
  override func startLoading() {
    let url = request.url!
    var status = 200
    var result: JSON = [:]
    let base = "/api/sessions/" + Self.sessionID
    switch (request.httpMethod, url.path) {
    case ("GET", "/api/stop"):
      result = ["owner": Self.stopOwner, "stopped": Self.stopped, "on": Self.stopped, "updatedAt": 1]
    case ("GET", "/api/ledger"):
      result = ["pending_me": Self.rows, "waiting_other": [], "done_today": [], "life": []]
    case ("GET", "/api/notifications") where Self.includeKnowledge:
      let note: JSON = ["id": "note", "decisionId": 1, "obligationId": "a", "deliveredAt": 1,
                        "reason": "Policy", "knowledgeRefs": ["policy@3"]]
      result = ["items": [note]]
    case ("GET", "/api/knowledge/policy"):
      let version: JSON = ["id": "policy", "revision": 3, "project": "p", "subject": "test", "value": "3600000",
        "source": ["kind": "document", "ref": "fixture", "version": "3", "anchor": "a"], "validFrom": 0, "recordedAt": 0]
      result = ["version": version, "valueKind": "duration_ms", "canEdit": false]
    case ("GET", "/api/sessions"):
      let chief: JSON = ["id": "core:superagent:chief", "owner": "owner", "scenario": "core", "kind": "superagent",
        "avatar": ["kind": "monogram", "text": "M", "color": "#345678"],
        "title": "Chief", "surface": "builtin:chief", "attention": "quiet", "attentionCount": 0,
        "level": NSNull(), "muted": false, "pinned": true, "updatedAt": 1]
      result = ["sessions": [chief, Self.room] + Self.extraRooms]
    case ("GET", base):
      let message: JSON = ["id": Self.head, "name": "Alex", "author": "peer", "isSelf": false,
                           "at": 1, "stream": Self.stream, "text": "Hello"]
      result = ["session": Self.room.merging(Self.detailOverride) { _, next in next },
                "messages": [message], "related": [], "results": []]
      result["replyRevision"] = Self.revision
      result["delivery"] = Self.card
    case ("POST", base + "/deliveries"):
      let body = payload()
      Self.drafts.append(body)
      Self.latest = ["id": "draft-\(Self.drafts.count)", "state": "draft", "level": "ask",
        "text": body["text"]!, "redLines": Self.redLines, "version": 7, "createdAt": 1]
      result = Self.latest.merging(Self.prepareOverride) { _, next in next }
      if let before = Self.beforeDraftResponse { DispatchQueue.main.sync { before() } }
    case ("POST", base + "/deliveries/" + (Self.latest["id"] as? String ?? "?") + "/decision"):
      let body = payload()
      Self.decisions.append(body)
      if body["decision"] as? String == "reject" {
        result = Self.latest
        result["state"] = "denied"
      } else {
        status = Self.approveStatus
        result = Self.latest.merging(Self.resultOverride) { _, next in next }
        if let before = Self.beforeDecisionResponse { DispatchQueue.main.sync { before() } }
      }
    case ("POST", let path) where path.hasSuffix("/actions"):
      let id = url.deletingLastPathComponent().lastPathComponent
      Self.actions.append(id)
      if (payload()["until"] as? JSON)?["condition"] as? String == "reply" {
        result = Self.rows.first(where: { $0["id"] as? String == id })!
      } else { status = 409 }
    case ("GET", let path) where path.hasPrefix("/api/obligations/"):
      if let row = Self.rows.first(where: { $0["id"] as? String == url.lastPathComponent }) { result = row }
      else { status = 404 }
    default:
      if request.httpMethod != "GET" || url.path.hasPrefix("/api/sessions/") {
        Self.unexpected.append(url.path)
      }
      status = 404
    }
    client!.urlProtocol(self, didReceive: HTTPURLResponse(url: url, statusCode: status, httpVersion: nil, headerFields: nil)!, cacheStoragePolicy: .notAllowed)
    client!.urlProtocol(self, didLoad: try! JSONSerialization.data(withJSONObject: result))
    client!.urlProtocolDidFinishLoading(self)
  }
}

@main struct CheckLedger {
  static func item(_ id: String, _ version: String, _ room: String = "room") -> JSON {
    let ref = "ref:fixture/demo/participant/peer-" + room
    let stream = "ref:fixture/demo/conversation/" + room
    return ["id": id, "state": "pending_me", "owner": "owner", "project": "p", "systemOfRecord": "chat",
      "streams": [stream], "rooms": [stream: "Room " + room], "counterparty": ["ref": ref, "name": "Alex"],
      "entityKey": "ref:fixture/demo/entity/" + id, "actionVersion": version,
      "pendingSince": "2026-12-10T00:00:0\(id == "a" ? 1 : 2)Z", "conclusion": "Same request", "history": []]
  }

  @MainActor static func main() async throws {
    let config = URLSessionConfiguration.ephemeral
    config.protocolClasses = [Peer.self]
    let api = try CoreClient(baseURL: URL(string: "http://127.0.0.1:1")!, token: "fixture", configuration: config)
    let agent = SuperAgentStore(rootDirectory: FileManager.default.temporaryDirectory, autoProbe: false,
      coreBaseURL: api.baseURL, bearerToken: "fixture", urlSessionConfiguration: config, demoMode: false)
    let reader = CoreInbox(client: api, superAgent: agent)
    let desk = reader.desk
    let navigation = agent.navigation
    let context = SessionContext(reader: reader, navigation: navigation)
    await context.refresh()
    precondition(!navigation.failed && navigation.rows.count == 2, "Invalid session fixture")
    precondition(desk.frozen)
    await desk.refreshFrozenState()
    precondition(!desk.frozen)
    Peer.rows = [item("a", "v1"), item("b", "v1"), item("z", "v1", "other")]
    await desk.refresh()
    let group = desk.episodes.first { $0.primary.id == "a" }!.id
    let other = desk.episodes.first { $0.primary.id == "z" }!.id
    context.openEpisode(group)
    func current() -> DeskEpisode { desk.episodes.first { $0.id == group }! }
    var failures: [String] = []
    func check(_ ok: Bool, _ name: String) { if !ok { failures.append(name) } }
    func approvals() -> [JSON] { Peer.decisions.filter { $0["decision"] as? String == "approve" } }
    func noSend(_ name: String, for subject: DeskEpisode? = nil) async {
      let candidate = subject ?? current()
      let count = Peer.drafts.count
      check(desk.episodeReply(for: candidate) == nil, name + " enabled")
      desk.startApproveBuffer(for: candidate)
      check(desk.pendingUndo == nil, name + " countdown")
      desk.cancelUndo(runCancel: false)
      await desk.submitOutbound(for: candidate)
      check(Peer.drafts.count == count && desk.pendingRedLineApproval == nil, name + " prepared")
    }
    // Changing either the owner or the room for the same person splits the group.
    // The old grouped reply and the separated, unaddressable member must both fail closed.
    func splitSecondary(_ key: String, _ value: Any, id: String) async {
      let previous = current()
      let originalRows = Peer.rows
      let draftCount = Peer.drafts.count
      check(previous.members.map { $0.id } == ["a", id], "missing group before changing " + key)
      Peer.rows[1][key] = value
      await desk.submitOutbound(for: previous)
      check(Peer.drafts.count == draftCount, key + " changed before refresh")
      await desk.refresh()
      let moved = desk.episodes.first { $0.primary.id == id }!
      check(current().members.map { $0.id } == ["a"] && moved.members.map { $0.id } == [id],
            "group spans two values of " + key)
      await desk.submitOutbound(for: previous)
      check(Peer.drafts.count == draftCount, key + " stale group after refresh")
      context.openEpisode(moved.id)
      await noSend("moved member " + key, for: moved)
      Peer.rows = originalRows
      await desk.refresh()
      context.openEpisode(group)
    }
    let room = Peer.room
    let rows = Peer.rows
    func snapshot(_ overrides: JSON = [:], inWaiting: Bool = false) throws -> LedgerPage {
      let value = rows[0].merging(overrides) { _, next in next }
      let data = try JSONSerialization.data(withJSONObject: [
        "pending_me": inWaiting ? [] : [value], "waiting_other": inWaiting ? [value] : [],
        "done_today": [], "life": []
      ])
      return try JSONDecoder().decode(LedgerPage.self, from: data)
    }
    let firstPage = try snapshot()
    check(try firstPage.sameTasks(as: snapshot(["actionAsOf": "2026-12-18T01:00:00Z"])), "read time triggered a reload")
    check(try !firstPage.sameTasks(as: snapshot(["dueAt": "2026-12-18T01:00:00Z"])), "deadline change missed")
    check(try !firstPage.sameTasks(as: snapshot(["undoUntil": "2026-12-18T01:00:00Z"])), "undo change missed")
    check(try !firstPage.sameTasks(as: snapshot(inWaiting: true)), "ledger grouping lost")
    let revision = Peer.revision
    let proof: JSON = ["state": "confirmed", "receipt": "proof", "evidence": "read_back"]
    check(current().members.count == 2 && navigation.selection == .desk, "Chief opens the grouped task")
    for (name, change) in [
      ("read-only", ["canDeliver": false]), ("observe", ["level": "observe"]),
      ("remote", ["remote": true]), ("non-chat", ["kind": "connection"]),
      ("wrong stream", ["streams": [Peer.stream + "other"]]),
      ("multiple streams", ["streams": [Peer.stream, Peer.stream + "2"]]),
      ("missing member", ["episodeIds": ["a"]]), ("already submitted", ["obligationReplies": [["id": "b", "status": "submitted"]]]),
    ] as [(String, JSON)] {
      Peer.room = room.merging(change) { _, next in next }
      await context.refresh()
      await noSend(name)
    }
    Peer.room = room.merging(["kind": "person", "id": "work:person:peer", "level": NSNull()]) { _, next in next }
    await context.refresh()
    check(desk.episodeReply(for: current())?.session.kind == .person, "inherited person level blocked")
    Peer.room = room
    Peer.extraRooms = [room.merging(["id": "work:person:other"]) { _, next in next }]
    await context.refresh()
    await noSend("ambiguous recipient")
    Peer.extraRooms = []
    await context.refresh()
    await splitSecondary("owner", "foreign", id: "b")
    for (key, value) in [("actionVersion", ""), ("actionVersion", "  "), ("actionVersion", NSNull()),
                         ("state", "waiting_other")] as [(String, Any)] {
      Peer.rows[1][key] = value
      await desk.refresh()
      await noSend("secondary " + key)
      Peer.rows = rows
    }
    await desk.refresh()
    desk.startApproveBuffer(for: current())
    check(desk.pendingUndo?.duration == 5, "local undo window")
    desk.selectedId = other
    check(desk.pendingUndo == nil, "selection kept local countdown")
    desk.selectedId = group
    desk.setCustomDraft("keep edit", for: group)
    desk.startApproveBuffer(for: current())
    desk.cancelUndo(runCancel: true)
    check(current().plainDraftText == "keep edit" && Peer.drafts.isEmpty, "undo lost text or sent")
    Peer.beforeDraftResponse = { desk.selectedId = other; desk.selectedId = group }
    await desk.submitOutbound(for: current())
    Peer.beforeDraftResponse = nil
    check(desk.pendingRedLineApproval == nil, "late draft response reopened review")
    desk.startApproveBuffer(for: current())
    for _ in 0..<160 where desk.pendingRedLineApproval == nil { try await Task.sleep(for: .milliseconds(50)) }
    guard let first = Peer.drafts.last, let pending = desk.currentRedLineApproval else {
      fatalError("No task preview after undo window. \(failures) \(Peer.unexpected) \(desk.errorMessage ?? "")")
    }
    check(Set(first.keys) == ["requestId", "text", "obligations", "replyRevision"], "extra authority on prepare")
    check(first["text"] as? String == "keep edit" && first["replyRevision"] as? String == revision, "wrong prepared text or revision")
    check(first["obligations"] as? [[String: String]] == [["id": "a", "actionVersion": "v1"],
          ["id": "b", "actionVersion": "v1"]], "missing grouped versions")
    check(pending.text == "keep edit" && pending.targetLabel.contains("Verified room"), "wrong review")
    check(pending.redLines.first?.reason == sessionText("delivery_first"), "red line not localized")
    Peer.rows[0]["actionAsOf"] = "2026-12-18T01:00:00Z"
    await desk.refresh()
    check(desk.currentRedLineApproval != nil, "unchanged review lost")
    await desk.rejectPendingRedLineApproval()
    check(Peer.decisions.last?["decision"] as? String == "reject" && Peer.decisions.last?["version"] as? Int == 7 &&
          Peer.decisions.last?["acknowledgedRedLines"] as? Bool == false && current().plainDraftText == "keep edit",
          "cancellation did not discard only the prepared draft")
    await desk.submitOutbound(for: current())
    desk.selectedId = other
    await desk.confirmPendingRedLineApproval()
    check(desk.pendingRedLineApproval == nil && approvals().isEmpty, "selection approved old draft")
    desk.selectedId = group
    await desk.submitOutbound(for: current())
    desk.setCustomDraft("edited", for: group)
    check(desk.pendingRedLineApproval == nil, "edit retained approval")
    await desk.refresh()
    check(current().plainDraftText == "edited", "unchanged edit lost")
    let old = current()
    await desk.submitOutbound(for: old)
    Peer.rows[1] = item("b", "v2")
    await desk.refresh()
    check(current().customDraft == nil && desk.pendingRedLineApproval == nil, "secondary version inherited edit or review")
    let count = Peer.drafts.count
    await desk.submitOutbound(for: old)
    check(Peer.drafts.count == count, "buffered old draft submitted")
    desk.setCustomDraft("latest edit", for: group)
    let changedRows = Peer.rows
    let card: JSON = ["id": "existing", "state": "draft", "text": "latest edit", "version": 4, "createdAt": 1,
                      "level": "ask", "redLines": [], "channel": "needs"]
    Peer.card = card
    await desk.submitOutbound(for: current())
    Peer.card = nil
    Peer.revision = nil
    await desk.submitOutbound(for: current())
    Peer.revision = revision
    Peer.rows[1]["streams"] = [Peer.stream, Peer.stream + "2"]
    await desk.submitOutbound(for: current())
    Peer.rows = changedRows
    Peer.rows[1]["actionVersion"] = 7
    await desk.submitOutbound(for: current())
    Peer.rows = changedRows
    Peer.stopOwner = "foreign"
    await desk.submitOutbound(for: current())
    Peer.stopOwner = "owner"
    check(Peer.drafts.count == count, "coexisting card, missing revision, other stream, invalid version or wrong stop owner prepared")
    await desk.refresh()

    for value in [["owner": "foreign"], ["id": "wrong"], ["canDeliver": false], ["remote": true],
                  ["title": "Wrong person"], ["obligationReplies": [["id": "a", "status": "submitted"]]], ["episodeIds": ["b"]],
                  ["level": "observe"], ["streams": [Peer.stream + "2"]]] as [JSON] {
      await desk.submitOutbound(for: current())
      check(desk.currentRedLineApproval != nil, "missing review before detail change")
      Peer.detailOverride = value
      await desk.confirmPendingRedLineApproval()
      Peer.detailOverride = [:]
      await desk.refresh()
    }
    for change in ["version", "account", "head", "revision", "card", "stop", "navigation"] {
      await desk.submitOutbound(for: current())
      check(desk.currentRedLineApproval != nil, "missing review before " + change)
      switch change {
      case "version": Peer.rows[1]["actionVersion"] = "v99"
      case "account": Peer.stopOwner = "foreign"
      case "head": Peer.head = "new"
      case "revision": Peer.revision = String(repeating: "b", count: 64)
      case "card": Peer.card = card
      case "stop": Peer.stopped = true
      default: navigation.showChief()
      }
      await desk.confirmPendingRedLineApproval()
      desk.dismissPendingRedLineApproval()
      Peer.rows = changedRows
      Peer.stopOwner = "owner"
      Peer.head = "head"
      Peer.revision = revision
      Peer.card = nil
      Peer.stopped = false
      context.openEpisode(group)
      await desk.refreshFrozenState()
      await desk.refresh()
    }
    for value in [["text": "rewritten"], ["version": 0], ["channel": "needs"], ["redLines": ["future_risk"]],
                  ["state": "unsupported"], ["level": "observe"]] as [JSON] {
      Peer.prepareOverride = value
      await desk.submitOutbound(for: current())
      await desk.confirmPendingRedLineApproval()
      desk.dismissPendingRedLineApproval()
      await desk.refresh()
    }
    Peer.prepareOverride = [:]
    check(approvals().isEmpty && current().plainDraftText == "latest edit", "approved stale or unsafe draft")
    Peer.resultOverride = proof
    await desk.submitOutbound(for: current())
    Peer.beforeDecisionResponse = { desk.startApproveBuffer(for: current()) }
    await desk.confirmPendingRedLineApproval()
    Peer.beforeDecisionResponse = nil
    await desk.confirmPendingRedLineApproval()
    check(approvals().count == 1 && desk.pendingUndo == nil, "duplicate approval")
    check(approvals().last?["version"] as? Int == 7 && approvals().last?["acknowledgedRedLines"] as? Bool == true &&
          Set(approvals().last?.keys.map { $0 } ?? []) == ["decision", "version", "acknowledgedRedLines"], "wrong approval")
    check(current().walReceipt?.id == "proof" && current().status == .pending &&
          current().draftSegments == nil && desk.episodeReply(for: current()) == nil, "reply closed or re-enabled pending task")
    Peer.rows[1] = item("b", "v3")
    await desk.refresh()
    check(current().walReceipt == nil && current().status == .pending, "new version inherited receipt")
    desk.setCustomDraft("old edit", for: group)
    Peer.rows[1] = item("c", "v2")
    await desk.refresh()
    check(current().walReceipt == nil && current().customDraft == nil && desk.walCount == 1, "replacement inherited edit or receipt")
    Peer.approveStatus = 409
    desk.setCustomDraft("unsent", for: group)
    await desk.submitOutbound(for: current())
    await desk.confirmPendingRedLineApproval()
    check(current().staleReason != nil, "conflict did not pause approval")
    await desk.refresh()
    check(current().staleReason == nil && desk.pendingRedLineApproval == nil, "refresh kept conflict")
    Peer.redLines = []
    for (status, value) in [
      (503, [:]), (200, ["state": "unsupported"]), (200, ["state": "denied"]), (200, ["state": "unknown"]),
      (200, ["state": "submitted"]), (200, ["state": "confirmed", "evidence": "read_back"]),
      (200, ["state": "confirmed", "evidence": "read_back", "receipt": "  "]),
      (200, ["state": "confirmed", "evidence": "provider_accepted", "receipt": "accepted"]),
      (200, proof.merging(["version": 9]) { _, next in next }), (200, proof.merging(["id": "another"]) { _, next in next }),
      (200, proof.merging(["text": "changed"]) { _, next in next }),
    ] as [(Int, JSON)] {
      Peer.approveStatus = status
      Peer.resultOverride = value
      let attempts = approvals().count
      await desk.submitOutbound(for: current())
      check(approvals().count == attempts + 1 && approvals().last?["acknowledgedRedLines"] as? Bool == false, "ordinary approval skipped")
      check(current().walReceipt == nil && current().plainDraftText == "unsent" && current().status == .pending &&
            desk.errorMessage != nil && desk.superAgentToast != sessionText("macDeskSent"), "false success or lost edit \(value)")
      await desk.refresh()
    }
    desk.superAgentToast = nil
    Peer.resultOverride = proof
    Peer.beforeDecisionResponse = { agent.transport.configure(baseURL: api.baseURL, bearerToken: "other-fixture") }
    await desk.submitOutbound(for: current())
    Peer.beforeDecisionResponse = nil
    check(current().walReceipt == nil && current().plainDraftText == "unsent" &&
          desk.superAgentToast != sessionText("macDeskSent"), "receipt leaked across connections")
    agent.transport.configure(baseURL: api.baseURL, bearerToken: "fixture")
    Peer.rows[0] = item("a", "v3")
    let token = String(repeating: "a", count: 64)
    Peer.rows[0]["replyTargets"] = [["token": token, "label": "Alex", "sentAt": "2026-12-10T00:00:00Z"]]
    await desk.applyCoreSnooze(current(), choice: .hour, label: "hour")
    check(current().primary.actionVersion == "v3", "ledger conflict kept old version")
    Peer.actions = []
    await desk.applyCoreSnooze(current(), choice: .reply(token), label: "reply")
    check(Peer.actions == ["a"], "reply token applied to other members")
    desk.cancelUndo(runCancel: false)
    Peer.includeKnowledge = true
    await desk.refresh()
    navigation.open(Peer.sessionID)
    let detail = try await api.send(CoreAPI.getSession(sessionId: Peer.sessionID))
    func inRoom() -> EpisodeReply? { desk.episodeReply(for: current(), room: detail.session, text: "room edit") }
    let roomReply = inRoom()!
    let roomHead = EpisodeReply.Head(revision: detail.replyRevision!, last: detail.messages.last)
    let beforeRoom = Peer.drafts.count
    Peer.head = "newer"
    do {
      _ = try await desk.prepareEpisodeReply(roomReply, expected: roomHead) { inRoom() == roomReply }
      failures.append("prepared against an earlier message")
    } catch NativeRoomFailure.message("delivery_changed") {}
    check(Peer.drafts.count == beforeRoom, "room changed during editing")
    Peer.head = "head"
    Peer.redLines = ["commitment"]
    let roomPreview = try await desk.prepareEpisodeReply(roomReply, expected: roomHead) { inRoom() == roomReply }
    check(Peer.drafts.last?["text"] as? String == "room edit" &&
          Peer.drafts.last?["knowledgeRevisions"] as? [String] == ["policy@3"] &&
          Peer.drafts.last?["obligations"] as? [[String: String]] == [["id": "a", "actionVersion": "v3"],
            ["id": "c", "actionVersion": "v2"]], "room edit, knowledge or members missing")
    let beforeApproval = approvals().count
    do {
      _ = try await desk.decideEpisodeReply(roomPreview, approve: true, acknowledged: false) { inRoom() == roomReply }
      failures.append("red line not acknowledged")
    } catch NativeRoomFailure.message {}
    agent.transport.configure(baseURL: api.baseURL, bearerToken: "other-fixture")
    check(inRoom() == nil, "another connection can send")
    agent.transport.configure(baseURL: api.baseURL, bearerToken: "fixture")
    do {
      _ = try await desk.decideEpisodeReply(roomPreview, approve: true, acknowledged: true) { inRoom() == roomReply }
      failures.append("connection change kept earlier preview")
    } catch is CancellationError {}
    check(approvals().count == beforeApproval, "unsafe room decision")
    let reconnected = inRoom()!
    let retry = try await desk.prepareEpisodeReply(reconnected, expected: roomHead) { inRoom() == reconnected }
    Peer.resultOverride = ["state": "confirmed", "evidence": "read_back"]
    let outcome = try await desk.decideEpisodeReply(retry, approve: true, acknowledged: true) { inRoom() == reconnected }
    check(outcome.taskReceipt == nil && current().walReceipt == nil && current().status == .pending,
          "room accepted confirmation without a receipt")
    context.openEpisode(group)
    await splitSecondary("streams", [Peer.stream + "-other"], id: "c")
    desk.presentOutboundUndoToast(idempotencyKey: "auto", text: "auto")
    desk.selectedId = other
    check(desk.pendingUndo?.idempotencyKey == "auto", "selection lost server undo")
    desk.cancelUndo(runCancel: false)
    var unaddressed = item("unaddressed", "v1")
    unaddressed["streams"] = []
    unaddressed["systemOfRecord"] = "issue"
    Peer.rows = [unaddressed]
    await desk.refresh()
    desk.startApproveBuffer(for: desk.selectedEpisode!)
    check(desk.pendingUndo == nil && desk.errorMessage != nil, "scheduled without a conversation")
    let requests = Peer.drafts.compactMap { ($0["requestId"] as? String).flatMap(UUID.init(uuidString:)) }
    check(Set(requests).count == Peer.drafts.count, "invalid or repeated request id")
    check(Peer.unexpected.isEmpty, "unexpected requests \(Peer.unexpected)")
    print(String(decoding: try JSONSerialization.data(withJSONObject: failures), as: UTF8.self))
  }
}
`

const sdk = '/Library/Developer/CommandLineTools/SDKs/MacOSX26.5.sdk'
const cwd = join(import.meta.dirname, '../../clients/supamec-mac')
const bin = execFileSync('swift', ['build', '--sdk', sdk, '--show-bin-path'], { cwd, encoding: 'utf8' }).trim()
const scratch = mkdtempSync(join(tmpdir(), 'macledger-'))
const program = join(scratch, 'CheckLedger')
const resources = 'SupaMecMac_SupaMecClient.bundle'
symlinkSync(join(bin, resources), join(scratch, resources))
execFileSync('swiftc', ['-swift-version', '5', '-sdk', sdk, '-parse-as-library', '-target',
  (process.arch === 'x64' ? 'x86_64' : process.arch) + '-apple-macosx13.0',
  '-I', bin, '-I', join(bin, 'Modules'), '-', join(bin, 'libSupaMecClient.a'), '-o', program], { input: check, cwd })
const failures = JSON.parse(execFileSync(program, { encoding: 'utf8' }))
for (const reason of failures) console.error('FAIL', reason)
assert.deepEqual(failures, [])
console.log('PASS native task delivery, owner, grouped versions, undo, cancellation, red lines, receipts and 409 recovery')
