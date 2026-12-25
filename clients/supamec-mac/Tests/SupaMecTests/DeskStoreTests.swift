import Foundation
import Testing
@testable import SupaMecClient
import SupaMecAPI

private func decodeJSON<T: Decodable>(_ type: T.Type, _ raw: String) throws -> T {
  try JSONDecoder().decode(T.self, from: Data(raw.utf8))
}

@Test func chineseSamePrefixCounterpartiesProduceDistinctEpisodeIds() throws {
  let page = try decodeJSON(
    LedgerPage.self,
    """
    {
      "pending_me": [
        {
          "id": "obl_lin_1",
          "project": "发布 A",
          "state": "pending_me",
          "conclusion": "核对周报",
          "systemOfRecord": "chat",
          "streams": ["ref:feishu/t1/conversation/oc_rel_a"],
          "counterparty": { "ref": "ref:feishu/t1/participant/ou_lin", "name": "小林" },
          "history": [{ "state": "pending_me", "occurredAt": "2026-12-04T01:00:00Z", "reason": "小林请求核对周报。", "evidence": [{ "kind": "event", "ref": "event/1" }] }]
        },
        {
          "id": "obl_zhou_1",
          "project": "发布 A",
          "state": "pending_me",
          "conclusion": "确认排期",
          "systemOfRecord": "chat",
          "streams": ["ref:feishu/t1/conversation/oc_rel_a"],
          "counterparty": { "ref": "ref:feishu/t1/participant/ou_zhou", "name": "小周" },
          "history": [{ "state": "pending_me", "occurredAt": "2026-12-04T02:00:00Z", "reason": "小周请求确认排期。", "evidence": [{ "kind": "event", "ref": "event/2" }] }]
        }
      ],
      "waiting_other": [],
      "done_today": [],
      "life": []
    }
    """
  )
  let now = try #require(DeskProjection.parseISO("2026-12-04T10:00:00Z"))
  let result = DeskProjection.build(
    page: page, knowledgeById: [:], noticeKnowledgeByObligation: [:], overlay: DeskOverlay(),
    runs: [], harnessSessions: [], rooms: [], now: now
  )
  try #require(result.episodes.count == 2)
  #expect(result.episodes[0].id != result.episodes[1].id)
  #expect(result.episodes.map(\.person) == ["小林", "小周"])
  #expect(result.mergedSaved == 0)
}

@Test func latestEvidenceReverseSearchSurvivesSnoozeUndoWithoutDoublePeriods() throws {
  let page = try decodeJSON(
    LedgerPage.self,
    """
    {
      "pending_me": [
        {
          "id": "obl_mr_17",
          "project": "发布 A",
          "state": "pending_me",
          "conclusion": "demo/work!17 · 待我评审",
          "systemOfRecord": "codebase-mr",
          "history": [
            {
              "state": "pending_me",
              "occurredAt": "2026-12-03T10:00:00Z",
              "reason": "代码待评审。",
              "evidence": [{ "kind": "observation", "ref": "observation/private/3" }]
            },
            {
              "state": "snoozed",
              "occurredAt": "2026-12-04T01:00:00Z",
              "reason": "本人推迟了 1 小时。"
            },
            {
              "state": "pending_me",
              "occurredAt": "2026-12-04T01:05:00Z",
              "reason": "本人恢复了这项提醒。。"
            }
          ]
        }
      ],
      "waiting_other": [],
      "done_today": [],
      "life": []
    }
    """
  )
  let now = try #require(DeskProjection.parseISO("2026-12-04T10:00:00Z"))
  let result = DeskProjection.build(
    page: page, knowledgeById: [:], noticeKnowledgeByObligation: [:], overlay: DeskOverlay(),
    runs: [], harnessSessions: [], rooms: [], now: now
  )
  let ep = try #require(result.episodes.first)
  let line = try #require(ep.wiki.first)
  #expect(line.observationRef == "observation/private/3")
  #expect(line.refLabel == sessionText("macDeskEvidenceNumber", ["n": "3"]))
  #expect(!line.text.contains("。。"))
  #expect(line.text.contains("本人恢复了这项提醒"))
}

@MainActor
@Test("Outbound Drift Guard never silently mutates user draft and applies replacement only on explicit action")
func outboundDriftGuardExplicitReplacement() async throws {
  let port = 59102
  let config = URLSessionConfiguration.ephemeral
  config.protocolClasses = [MockCore.self]

  MockCore.install(port: port) { _, path, _, _ in
    if path == "/api/ledger" {
      return MockCore.json(200, [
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
      return MockCore.json(200, [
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
    return MockCore.json(200, ["ok": true, "items": [], "windows": []])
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

@MainActor
@Test("The owner marks a task done and takes back a wrong one the way it was closed")
func ownerClosesAndReopens() async throws {
  let port = 59109
  let config = URLSessionConfiguration.ephemeral
  config.protocolClasses = [MockCore.self]
  func row(_ id: String, _ state: String, _ extra: [String: Any] = [:]) -> [String: Any] {
    ["id": id, "conclusion": id, "state": state, "systemOfRecord": "chat", "direction": "owe_other", "actionVersion": "v1",
     "history": [["state": state, "occurredAt": "2026-12-24T09:00:00Z", "reason": "发你了"]]].merging(extra) { $1 }
  }
  let rows = ["open": row("open", "pending_me"),
              "said": row("said", "done", ["progress": ["kind": "done", "event": "ref:m/1", "quote": "发你了"], "resolution": ["kind": "reply", "ref": "ref:m/1"]]),
              "hand": row("hand", "done", ["resolution": ["kind": "manual", "ref": "hand"]]),
              "source": row("source", "done", ["resolution": ["kind": "source", "ref": "x"]])]
  MockCore.install(port: port) { _, path, _, _ in
    if path == "/api/ledger" {
      return MockCore.json(200, ["pending_me": [rows["open"]!], "waiting_other": [], "life": [], "done_today": [rows["said"]!, rows["hand"]!, rows["source"]!]])
    }
    if path == "/api/obligations/said/actions" { return MockCore.json(200, rows["said"]!) }
    return MockCore.json(200, ["ok": true, "items": [], "windows": []])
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
  let posts = MockCore.calls(port: port).filter { $0.method == "POST" }.map(\.path)
  #expect(posts == ["/api/matters/open/resolve", "/api/obligations/said/actions", "/api/matters/hand/reopen"])
}
