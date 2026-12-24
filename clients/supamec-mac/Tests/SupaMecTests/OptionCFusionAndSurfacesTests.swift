import AppKit
import SwiftUI
import Testing
@testable import SupaMecClient
import SupaMecAPI

private final class OptionCSurfaceMockProtocol: URLProtocol, @unchecked Sendable {
  struct Call {
    let method: String
    let path: String
  }

  private static let lock = NSLock()
  private static var callsByPort: [Int: [Call]] = [:]
  private static var handlers: [Int: (String, String) -> (Int, Any)] = [:]

  static func install(port: Int, handler: @escaping (String, String) -> (Int, Any)) {
    lock.withLock {
      callsByPort[port] = []
      handlers[port] = handler
    }
  }

  static func calls(port: Int) -> [Call] {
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
    let method = request.httpMethod ?? "GET"
    Self.lock.withLock {
      Self.callsByPort[port, default: []].append(Call(method: method, path: url.path))
    }
    let handler = Self.lock.withLock { Self.handlers[port] }
    let (status, payload) = handler?(method, url.path) ?? (404, ["error": "not found"])
    let data = (try? JSONSerialization.data(withJSONObject: payload)) ?? Data("{}".utf8)
    let resp = HTTPURLResponse(url: url, statusCode: status, httpVersion: "HTTP/1.1", headerFields: ["Content-Type": "application/json"])!
    client?.urlProtocol(self, didReceive: resp, cacheStoragePolicy: .notAllowed)
    client?.urlProtocol(self, didLoad: data)
    client?.urlProtocolDidFinishLoading(self)
  }
}

@MainActor
@Suite("Option C Ligne Claire Fusion & 5 Capability Surfaces")
struct OptionCFusionAndSurfacesTests {

  @Test("Default assistant profile uses Mec and supamec asset")
  func defaultAssistantProfileIsMec() {
    let profile = SuperProfile.initial()
    #expect(profile.assistantName == "Mec")
    #expect(profile.assistantAvatarAsset == "supamec")
    #expect(SuperProfile.assistantAssets.first?.id == "supamec")
  }

  @Test("Surfaces 1 & 2: PerceptionStats decodes camelCase and snake_case backward-compatibly")
  func perceptionStatsDecoding() throws {
    let snakeJson = #"""
    {
      "pending_me": [],
      "waiting_other": [],
      "brief": [],
      "suppressed_count": 11,
      "perception_stats": {
        "phatic_collapsed_count": 14,
        "state_label": "心流保护中",
        "release_boundary": "待 git commit 后释放"
      }
    }
    """#
    let decodedSnake = try JSONDecoder().decode(DeskApiResponse.self, from: Data(snakeJson.utf8))
    #expect(decodedSnake.perceptionStats?.phaticCollapsedCount == 14)
    #expect(decodedSnake.perceptionStats?.stateLabel == "心流保护中")
    #expect(decodedSnake.perceptionStats?.releaseBoundary == "待 git commit 后释放")

    let legacyJson = #"""
    {
      "pending_me": [],
      "waiting_other": [],
      "brief": [],
      "suppressed_count": 2
    }
    """#
    let decodedLegacy = try JSONDecoder().decode(DeskApiResponse.self, from: Data(legacyJson.utf8))
    #expect(decodedLegacy.perceptionStats == nil)
    #expect(decodedLegacy.suppressed_count == 2)
  }

  @Test("Surface 3: Verification badge & cancelled_oob SSE smooth fade-out removes card")
  func verificationBadgeAndCancelledOobSSE() async throws {
    let port = 59101
    OptionCSurfaceMockProtocol.install(port: port) { _, path in
      if path == "/api/desk" {
        return (200, [
          "pending_me": [[
            "id": "obl-oob-1",
            "title": "确认发版窗口",
            "project": "supamec",
            "category": "chat",
            "priority": "P1",
            "disposition": "ledger",
            "state": "pending_me",
            "freshness": "VERIFIED",
            "itemCount": 1,
            "items": [],
            "entityKey": "conv-oob-1",
            "verification_badge": "Verifier 已独立核验 ✓",
            "slow_source_label": "慢源超时已收敛"
          ]],
          "waiting_other": [],
          "brief": [],
          "suppressed_count": 4,
          "perceptionStats": [
            "phaticCollapsedCount": 8,
            "stateLabel": "心流保护中"
          ]
        ])
      }
      if path == "/api/proposals" {
        return (200, [
          "proposals": [],
          "evolution_rules": [[
            "id": "evo-1",
            "title": "群内先结论后展开",
            "summary": "在工作群发消息保持两行内先给结论",
            "status": "probation",
            "scope_key": "group:eng",
            "adoption_count": 3,
            "positive_rate": 0.85
          ]]
        ])
      }
      return (200, ["ok": true, "items": []])
    }

    let context = try SessionFixtures.context(port: port, using: OptionCSurfaceMockProtocol.self)
    let inbox = context.reader
    await inbox.desk.refreshSuperAgent()

    #expect(inbox.desk.deskPendingMe.count == 1)
    #expect(inbox.desk.deskPendingMe.first?.verificationBadge == "Verifier 已独立核验 ✓")
    #expect(inbox.desk.deskPendingMe.first?.slowSourceLabel == "慢源超时已收敛")
    #expect(inbox.desk.perceptionStats?.phaticCollapsedCount == 8)
    #expect(inbox.desk.evolutionRules.count == 1)

    let voice = inbox.superAgent.voice
    // Wire SSE callback via syncCoreToSuperAgent & fire cancelled_oob
    inbox.desk.syncCoreToSuperAgent()
    await voice.handleCoreSSEEvent(
      eventName: "cancelled_oob",
      eventId: "ev-1",
      dataString: #"{"id":"obl-oob-1","reason":"owner_replied_in_native_app"}"#
    )
    #expect(inbox.desk.deskPendingMe.isEmpty)
  }

  @Test("Surface 4: Outbound Drift Guard never silently mutates user draft and applies replacement only on explicit action")
  func outboundDriftGuardExplicitReplacement() async throws {
    let port = 59102
    let config = URLSessionConfiguration.ephemeral
    config.protocolClasses = [OptionCSurfaceMockProtocol.self]

    OptionCSurfaceMockProtocol.install(port: port) { _, path in
      if path == "/api/ledger" {
        return (200, [
          "pending_me": [[
            "id": "obl-drift-1",
            "title": "同步周五发版口径",
            "conclusion": "同步周五发版口径",
            "project": "supamec",
            "state": "pending_me",
            "systemOfRecord": "chat",
            "history": [],
            "offeredReplies": []
          ]],
          "waiting_other": [],
          "done_today": [],
          "life": []
        ])
      }
      if path == "/api/obligations/obl-drift-1" {
        return (200, [
          "id": "obl-drift-1",
          "title": "同步周五发版口径",
          "conclusion": "同步周五发版口径",
          "project": "supamec",
          "state": "pending_me",
          "systemOfRecord": "chat",
          "history": [],
          "offeredReplies": []
        ])
      }
      return (200, ["ok": true, "items": [], "windows": []])
    }

    let draftResp = try JSONDecoder().decode(DeskDraftResponse.self, from: Data(#"""
    {
      "idempotencyKey": "idk-drift",
      "drift_warning": {
        "old_value": "周四发版",
        "new_value": "周五 18:00 灰度发版",
        "new_source_ref": "lark:msg-901",
        "decided_at": "11:20",
        "topic_key": "release-window"
      }
    }
    """#.utf8))
    #expect(draftResp.resolvedDriftWarning?.oldValue == "周四发版")
    #expect(draftResp.resolvedDriftWarning?.newValue == "周五 18:00 灰度发版")

    let client = try CoreClient(baseURL: URL(string: "http://127.0.0.1:\(port)")!, token: "tok-test", configuration: config)
    let desk = DeskStore(client: client, inbox: nil)
    await desk.refresh()

    guard let ep = desk.episodes.first else {
      Issue.record("Expected episode to be projected")
      return
    }
    desk.setCustomDraft("老板确认周四发版，大家提前冻结代码。", for: ep.id)
    desk.setDriftWarning(draftResp.resolvedDriftWarning, for: ep.id)

    // Draft MUST NOT be silently mutated
    #expect(desk.episodes.first?.plainDraftText == "老板确认周四发版，大家提前冻结代码。")
    #expect(desk.episodes.first?.driftWarning?.newValue == "周五 18:00 灰度发版")

    // Explicit click on [一键换新口径] updates draft and clears warning
    desk.applyDriftReplacement(for: ep.id)
    #expect(desk.episodes.first?.plainDraftText == "老板确认周五 18:00 灰度发版，大家提前冻结代码。")
    #expect(desk.episodes.first?.driftWarning == nil)
  }

  @Test("The owner marks a task done and takes back a wrong one the way it was closed")
  func ownerClosesAndReopens() async throws {
    let port = 59109
    let config = URLSessionConfiguration.ephemeral
    config.protocolClasses = [OptionCSurfaceMockProtocol.self]
    func row(_ id: String, _ state: String, _ extra: [String: Any] = [:]) -> [String: Any] {
      ["id": id, "conclusion": id, "state": state, "systemOfRecord": "chat", "direction": "owe_other", "actionVersion": "v1",
       "history": [["state": state, "occurredAt": "2026-12-24T09:00:00Z", "reason": "发你了"]]].merging(extra) { $1 }
    }
    let rows = ["open": row("open", "pending_me"),
                "said": row("said", "done", ["progress": ["kind": "done", "event": "ref:m/1", "quote": "发你了"], "resolution": ["kind": "reply", "ref": "ref:m/1"]]),
                "hand": row("hand", "done", ["resolution": ["kind": "manual", "ref": "hand"]]),
                "source": row("source", "done", ["resolution": ["kind": "source", "ref": "x"]])]
    OptionCSurfaceMockProtocol.install(port: port) { _, path in
      if path == "/api/ledger" {
        return (200, ["pending_me": [rows["open"]!], "waiting_other": [], "life": [], "done_today": [rows["said"]!, rows["hand"]!, rows["source"]!]])
      }
      if path == "/api/obligations/said/actions" { return (200, rows["said"]!) }
      return (200, ["ok": true, "items": [], "windows": []])
    }
    let desk = DeskStore(client: try CoreClient(baseURL: URL(string: "http://127.0.0.1:\(port)")!, token: "tok-test", configuration: config), inbox: nil)
    await desk.refresh()
    #expect(desk.coreChanges == 1)
    await desk.refreshLedgerIfNeeded()
    #expect(desk.coreChanges == 2, "an open canvas reloads even when the tasks themselves are the same")
    let episodes = Dictionary(uniqueKeysWithValues: desk.episodes.map { ($0.primary.id, $0) })
    #expect(episodes["source"]?.primary.reopening == nil)
    #expect(episodes["said"]?.timeline.first?.actor == sessionText("conv_you"))
    await desk.markDone(try #require(episodes["open"]))
    await desk.reopen(try #require(episodes["said"]))
    await desk.reopen(try #require(episodes["hand"]))
    #expect(desk.errorMessage == nil)
    let posts = OptionCSurfaceMockProtocol.calls(port: port).filter { $0.method == "POST" }.map(\.path)
    #expect(posts == ["/api/matters/open/resolve", "/api/obligations/said/actions", "/api/matters/hand/reopen"])
  }

  @Test("Surface 5: EvolutionRule lock / blacklist / undo lifecycle calls Core endpoints")
  func evolutionRuleActions() async throws {
    let port = 59103
    let config = URLSessionConfiguration.ephemeral
    config.protocolClasses = [OptionCSurfaceMockProtocol.self]

    OptionCSurfaceMockProtocol.install(port: port) { method, path in
      if method == "GET" && path == "/api/proposals" {
        return (200, [
          "proposals": [],
          "evolutionRules": [[
            "id": "evo-9",
            "title": "代码评审附带边界断言",
            "summary": "Codex 预审 MR 时检查 timeout 边界",
            "status": "probation",
            "scopeKey": "repo:supamec",
            "adoptionCount": 4,
            "positiveRate": 0.92
          ]]
        ])
      }
      if method == "POST" && path == "/api/proposals/evolution/evo-9/lock" {
        return (200, ["ok": true, "rule": ["id": "evo-9", "title": "代码评审附带边界断言", "status": "owner_locked"]])
      }
      if method == "POST" && path == "/api/proposals/evolution/evo-9/blacklist" {
        return (200, ["ok": true, "rule": ["id": "evo-9", "title": "代码评审附带边界断言", "status": "tombstoned", "tombstonedUntil": "2026-12-20"]])
      }
      if method == "POST" && path == "/api/proposals/evolution/evo-9/undo" {
        return (200, ["ok": true, "rule": ["id": "evo-9", "title": "代码评审附带边界断言", "status": "active"]])
      }
      return (404, ["error": "not found"])
    }

    let transport = CoreConnection(
      coreBaseURL: URL(string: "http://127.0.0.1:\(port)")!,
      bearerToken: "tok-test",
      urlSessionConfiguration: config
    )
    let memory = DualBrainMemoryStore(transport: transport, demoMode: false)
    await memory.fetchProposalsFromCore()
    #expect(memory.evolutionRules.count == 1)
    #expect(memory.evolutionRules.first?.status == "probation")

    let locked = await memory.actOnEvolutionRule("evo-9", action: "lock")
    #expect(locked)
    #expect(memory.evolutionRules.first?.status == "owner_locked")

    let blacklisted = await memory.actOnEvolutionRule("evo-9", action: "blacklist")
    #expect(blacklisted)
    #expect(memory.evolutionRules.first?.status == "tombstoned")
    #expect(memory.evolutionRules.first?.tombstonedUntil == "2026-12-20")

    let undone = await memory.actOnEvolutionRule("evo-9", action: "undo")
    #expect(undone)
    #expect(memory.evolutionRules.first?.status == "active")
  }

  @Test("Surface 3: DeskSurfaceBadgeFormatter maps backend verificationBadge & slowSourceLabel cleanly")
  func surface3BadgeFormatting() {
    #expect(DeskSurfaceBadgeFormatter.verificationLabel("verifier_independent") == "[Verifier 已独立核验 ✓]")
    #expect(DeskSurfaceBadgeFormatter.verificationLabel("slow_tail_converged") == "[慢源超时已收敛]")
    #expect(DeskSurfaceBadgeFormatter.verificationLabel("verified") == "[已核验 ✓]")
    #expect(DeskSurfaceBadgeFormatter.verificationLabel("unverified") == "[待核验]")
    #expect(DeskSurfaceBadgeFormatter.verificationLabel(nil) == nil)
    #expect(DeskSurfaceBadgeFormatter.slowSourceBadge("github") == "[慢源超时已收敛: github]")
    #expect(DeskSurfaceBadgeFormatter.slowSourceBadge("慢源超时已收敛: calendar") == "[慢源超时已收敛: calendar]")
    #expect(DeskSurfaceBadgeFormatter.slowSourceBadge("[慢源超时已收敛: jira]") == "[慢源超时已收敛: jira]")
  }
}
