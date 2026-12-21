import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { withDemo } from './demo-driver.mjs'

const check = String.raw`
import AppKit
import Foundation
import SupaMecAPI
@testable import SupaMecClient

typealias JSON = [String: Any]

final class Peer: URLProtocol {
  static let fixture = try! JSONSerialization.jsonObject(with: FileHandle.standardInput.readDataToEndOfFile()) as! JSON
  static let room = fixture["room"] as! JSON
  static let roomID = room["id"] as! String
  static let item = fixture["item"] as! JSON
  static var head = "a"
  static var resignOn: String?
  static var writes: [String] = []
  static let text = "Edited only for this task"
  static var draft: JSON = ["id": "draft", "state": "draft", "level": "ask", "redLines": [],
                            "version": 1, "text": text, "createdAt": 1]

  override class func canInit(with request: URLRequest) -> Bool { true }
  override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
  override func stopLoading() {}
  override func startLoading() {
    let url = request.url!
    let base = "/api/sessions/" + Self.roomID
    let owner = Self.room["owner"]!
    var status = 200
    var result: JSON
    switch (request.httpMethod, url.path) {
    case ("GET", "/api/sessions"):
      result = ["sessions": [Self.fixture["chief"]!, Self.room, Self.fixture["other"]!]]
    case ("GET", "/api/stop"):
      result = ["owner": owner, "stopped": false, "on": false, "updatedAt": 1]
    case ("GET", "/api/ledger"):
      result = ["pending_me": [Self.item], "waiting_other": [], "done_today": [], "life": []]
    case ("GET", let path) where path.hasPrefix("/api/obligations/"):
      result = Self.item
    case ("GET", base):
      let message: JSON = ["id": Self.head, "name": "Peer", "author": "peer", "isSelf": false, "at": 1,
                           "stream": (Self.room["streams"] as! [String])[0], "text": Self.head]
      result = ["session": Self.room, "messages": [message], "related": [], "results": [],
                "replyRevision": String(repeating: Self.head, count: 64)]
    case ("POST", base + "/deliveries"):
      Self.writes.append("prepare")
      result = Self.draft
    case ("POST", base + "/deliveries/draft/decision"):
      Self.writes.append("decision")
      result = Self.draft
      result["state"] = "confirmed"
      result["evidence"] = "read_back"
      result["receipt"] = "verified"
    default:
      precondition(request.httpMethod == "GET")
      status = 404
      result = [:]
    }
    if url.path == Self.resignOn {
      DispatchQueue.main.sync { NotificationCenter.default.post(name: NSApplication.willResignActiveNotification, object: nil) }
    }
    client!.urlProtocol(self, didReceive: HTTPURLResponse(url: url, statusCode: status, httpVersion: nil,
      headerFields: nil)!, cacheStoragePolicy: .notAllowed)
    client!.urlProtocol(self, didLoad: try! JSONSerialization.data(withJSONObject: result))
    client!.urlProtocolDidFinishLoading(self)
  }
}

@main struct CheckFocus {
  @MainActor static func main() async throws {
    let config = URLSessionConfiguration.ephemeral
    config.protocolClasses = [Peer.self]
    let client = try CoreClient(baseURL: URL(string: "http://127.0.0.1:1")!, token: "fixture", configuration: config)
    let agent = SuperAgentStore(rootDirectory: FileManager.default.temporaryDirectory, autoProbe: false,
      coreBaseURL: client.baseURL, bearerToken: "fixture", urlSessionConfiguration: config, demoMode: false)
    let reader = CoreInbox(client: client, superAgent: agent)
    let desk = reader.desk
    let nav = agent.navigation
    let context = SessionContext(reader: reader, navigation: nav)
    await context.refresh()
    await desk.refreshFrozenState()
    await desk.refresh()
    let id = desk.visiblePriorities[0].id
    let otherID = (Peer.fixture["other"] as! JSON)["id"] as! String
    context.openEpisode(id)
    var failures: [String] = []
    func check(_ ok: Bool, _ reason: String) { if !ok { failures.append(reason) } }

    nav.open(Peer.roomID)
    let episode = desk.selectedEpisode!
    let detail = try await client.send(CoreAPI.getSession(sessionId: Peer.roomID))
    let room = NativeRoomModel(context: context, session: detail.session)
    let original = NativeRoomDraft.task(episode, in: detail)!
    room.edit(Peer.text, source: original)
    nav.sheet = .knowledge(Peer.roomID)
    nav.sheet = nil
    check(room.draftText(NativeRoomDraft.task(episode, in: detail)!) == Peer.text, "unchanged edit lost")
    Peer.head = "b"
    let newer = try await client.send(CoreAPI.getSession(sessionId: Peer.roomID))
    let next = NativeRoomDraft.task(episode, in: newer)!
    let reply = desk.episodeReply(for: episode, room: newer.session, text: room.draftText(next))!
    check(reply.text == next.text && reply.text != Peer.text, "old edit attached to new reply revision")
    nav.open(otherID)
    nav.open(Peer.roomID)
    check(room.draftText(original) == original.text, "room switch kept unsaved edit")
    room.edit(Peer.text, source: next)
    desk.privacyMasked = true
    desk.privacyMasked = false
    check(room.draftText(next) == next.text, "mask kept unsaved edit")

    func start(priority: Bool = false) {
      desk.setCustomDraft(Peer.text, for: id)
      if priority { nav.showChief() } else { context.openEpisode(id) }
      desk.startApproveBuffer(for: desk.selectedEpisode!, priority: priority ? 0 : nil)
      precondition(desk.pendingUndo?.duration == 5 && desk.undoTask != nil, "Expected manual approval")
    }
    func leave(_ name: String, priority: Bool = false, _ action: () -> Void) {
      start(priority: priority)
      action()
      check(desk.pendingUndo == nil, name + " kept countdown")
      desk.cancelUndo(runCancel: false)
    }
    leave("room round trip") { nav.open(otherID); nav.showDesk() }
    leave("mask round trip", priority: true) { desk.privacyMasked = true; desk.privacyMasked = false }
    leave("sheet round trip") { nav.sheet = .knowledge(Peer.roomID); nav.sheet = nil }
    leave("task edit") { desk.setCustomDraft("Changed", for: id) }
    leave("window lost key", priority: true) {
      NotificationCenter.default.post(name: NSWindow.didResignKeyNotification, object: nil)
    }

    start()
    let pending = desk.undoTask!
    NotificationCenter.default.post(name: NSApplication.willResignActiveNotification, object: nil)
    await pending.value
    check(Peer.writes.isEmpty, "app lost focus but sent \(Peer.writes)")
    check(desk.selectedEpisode?.plainDraftText == Peer.text, "lost edit")
    desk.resetOverlays()
    Peer.writes = []

    let base = "/api/sessions/" + Peer.roomID
    Peer.resignOn = base + "/deliveries"
    start(priority: true)
    await desk.undoTask!.value
    check(Peer.writes == ["prepare"] && desk.currentRedLineApproval == nil, "approved after leaving during preparation")
    Peer.resignOn = nil
    Peer.writes = []

    Peer.draft["redLines"] = ["first_contact"]
    start()
    await desk.undoTask!.value
    precondition(desk.currentRedLineApproval != nil, "Expected explicit review")
    Peer.resignOn = base
    await desk.confirmPendingRedLineApproval()
    check(Peer.writes == ["prepare"] && desk.currentRedLineApproval == nil, "approved after leaving during recheck")
    Peer.resignOn = nil
    Peer.draft["redLines"] = []
    Peer.writes = []

    start(priority: true)
    let active = desk.undoTask!
    try await Task.sleep(for: .milliseconds(100))
    check(Peer.writes.isEmpty && desk.pendingUndo != nil, "grace skipped")
    await active.value
    check(Peer.writes == ["prepare", "decision"] && desk.selectedEpisode?.walReceipt?.id == "verified" &&
          desk.selectedEpisode?.status == .pending, "active approval lost or closed task")
    check(NSApp == nil, "unexpected NSApplication")
    print(String(decoding: try JSONSerialization.data(withJSONObject: failures), as: UTF8.self))
  }
}
`

const sdk = '/Library/Developer/CommandLineTools/SDKs/MacOSX26.5.sdk'
const cwd = join(import.meta.dirname, '../../clients/supamec-mac')
const bin = execFileSync('swift', ['build', '--sdk', sdk, '--show-bin-path'], { cwd, encoding: 'utf8' }).trim()
const scratch = mkdtempSync(join(tmpdir(), 'deskfocus-'))
const program = join(scratch, 'CheckFocus')
const bundle = 'SupaMecMac_SupaMecClient.bundle'
symlinkSync(join(bin, bundle), join(scratch, bundle))
execFileSync('swiftc', ['-swift-version', '5', '-sdk', sdk, '-parse-as-library', '-target',
  (process.arch === 'x64' ? 'x86_64' : process.arch) + '-apple-macosx13.0',
  '-I', bin, '-I', join(bin, 'Modules'), '-', join(bin, 'libSupaMecClient.a'), '-o', program], { input: check, cwd })

const fixture = await withDemo([], async ({ api }) => {
  const { sessions } = await api('sessions')
  const { pending_me } = await api('ledger')
  const chief = sessions.find(s => s.kind === 'superagent')
  const group = sessions.find(s => s.kind === 'group' && s.episodeIds?.length)
  const item = pending_me.find(t => group.episodeIds.includes(t.id) && t.streams?.[0] === group.streams[0])
  const other = sessions.find(s => s.kind === 'person')
  assert(chief && item?.actionVersion && other)
  return { chief, item, other, room: { ...group, canDeliver: true, level: 'ask' } }
})
const failures = JSON.parse(execFileSync(program, { input: JSON.stringify(fixture), encoding: 'utf8' }))
for (const reason of failures) console.error('FAIL', reason)
assert.deepEqual(failures, [])
console.log('PASS room edit revision, manual grace, focus loss during preparation and review, pending task after confirmation')
