import AppKit
import SwiftUI
import Testing
@testable import SupaMecClient
import SupaMecAPI

private func decodeJSON<T: Decodable>(_ type: T.Type, _ raw: String) throws -> T {
  try JSONDecoder().decode(T.self, from: Data(raw.utf8))
}

private func makeProposal(counterparty: String, project: String = "发布 A") throws -> RuleProposal {
  try decodeJSON(
    RuleProposal.self,
    """
    {
      "origin": "chat",
      "project": "\(project)",
      "conditions": [
        {
          "leaf": { "field": "counterparty", "op": "eq", "value": "u_\(counterparty)" },
          "label": "对方是「\(counterparty)」",
          "selected": true
        }
      ]
    }
    """
  )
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
          "history": [{ "state": "pending_me", "occurredAt": "2026-12-04T01:00:00Z", "reason": "小林请求核对周报。", "evidence": [{ "kind": "event", "ref": "event/1" }] }]
        },
        {
          "id": "obl_zhou_1",
          "project": "发布 A",
          "state": "pending_me",
          "conclusion": "确认排期",
          "systemOfRecord": "chat",
          "history": [{ "state": "pending_me", "occurredAt": "2026-12-04T02:00:00Z", "reason": "小周请求确认排期。", "evidence": [{ "kind": "event", "ref": "event/2" }] }]
        }
      ],
      "waiting_other": [],
      "done_today": [],
      "life": []
    }
    """
  )
  let proposals = [
    "obl_lin_1": try makeProposal(counterparty: "小林"),
    "obl_zhou_1": try makeProposal(counterparty: "小周"),
  ]
  let now = try #require(DeskProjection.parseISO("2026-12-04T10:00:00Z"))
  let result = DeskProjection.build(
    page: page, details: [:], proposals: proposals, knowledgeById: [:],
    noticeKnowledgeByObligation: [:], noticeKnowledgeByPrefix: [], overlay: DeskOverlay(), now: now
  )
  #expect(result.episodes.count == 2)
  #expect(result.episodes[0].id != result.episodes[1].id)
  #expect(result.episodes[0].id.hasPrefix("ep_grp_"))
  #expect(result.episodes[1].id.hasPrefix("ep_grp_"))
  #expect(result.mergedSaved == 0)
}

@Test func sameCounterpartyChatRequestsClusterIntoOneEpisode() throws {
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
          "history": [{ "state": "pending_me", "occurredAt": "2026-12-04T01:00:00Z", "reason": "请帮我核对周报。", "evidence": [{ "kind": "event", "ref": "event/10" }] }]
        },
        {
          "id": "obl_lin_2",
          "project": "发布 A",
          "state": "pending_me",
          "conclusion": "确认灰度清单",
          "systemOfRecord": "chat",
          "history": [{ "state": "pending_me", "occurredAt": "2026-12-04T02:00:00Z", "reason": "请再确认一下灰度清单。", "evidence": [{ "kind": "event", "ref": "event/11" }] }]
        }
      ],
      "waiting_other": [],
      "done_today": [],
      "life": []
    }
    """
  )
  let proposals = [
    "obl_lin_1": try makeProposal(counterparty: "小林"),
    "obl_lin_2": try makeProposal(counterparty: "小林"),
  ]
  let now = try #require(DeskProjection.parseISO("2026-12-04T10:00:00Z"))
  let result = DeskProjection.build(
    page: page, details: [:], proposals: proposals, knowledgeById: [:],
    noticeKnowledgeByObligation: [:], noticeKnowledgeByPrefix: [], overlay: DeskOverlay(), now: now
  )
  #expect(result.episodes.count == 1)
  #expect(result.mergedSaved == 1)
  let ep = try #require(result.episodes.first)
  #expect(ep.mergedCount == 2)
  #expect(ep.members.count == 2)
  #expect(ep.title.contains("小林"))
  #expect(ep.title.contains("2 项合并"))
  #expect(ep.wiki.allSatisfy { !$0.text.contains("。。") })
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
    page: page, details: [:], proposals: [:], knowledgeById: [:],
    noticeKnowledgeByObligation: [:], noticeKnowledgeByPrefix: [], overlay: DeskOverlay(), now: now
  )
  let ep = try #require(result.episodes.first)
  let line = try #require(ep.wiki.first)
  #expect(line.observationRef == "observation/private/3")
  #expect(line.refLabel == "observation #3")
  #expect(!line.text.contains("。。"))
  #expect(line.text.hasSuffix("。"))
}

@Test func symmetricChatApprovalSolidEdgesAndAiCandidateEdge() throws {
  let aprFirst = try decodeJSON(
    LedgerPage.self,
    """
    {
      "pending_me": [
        {
          "id": "apr_801",
          "project": "发布 A",
          "state": "pending_me",
          "conclusion": "APR_801 · 待我审批",
          "systemOfRecord": "lark-approval",
          "history": [{ "state": "pending_me", "occurredAt": "2026-12-04T01:00:00Z", "reason": "待审批", "evidence": [{ "kind": "observation", "ref": "observation/private/8" }] }]
        },
        {
          "id": "chat_lin",
          "project": "发布 A",
          "state": "pending_me",
          "conclusion": "核对发布说明",
          "systemOfRecord": "chat",
          "history": [{ "state": "pending_me", "occurredAt": "2026-12-04T02:00:00Z", "reason": "请确认发布说明" }]
        },
        {
          "id": "mr_17",
          "project": "发布 A",
          "state": "pending_me",
          "conclusion": "demo/work!17 · 待我评审",
          "systemOfRecord": "codebase-mr",
          "history": [{ "state": "pending_me", "occurredAt": "2026-12-04T00:30:00Z", "reason": "待评审" }]
        }
      ],
      "waiting_other": [],
      "done_today": [],
      "life": []
    }
    """
  )
  let proposals = ["chat_lin": try makeProposal(counterparty: "小林")]
  let now = try #require(DeskProjection.parseISO("2026-12-04T10:00:00Z"))
  let result = DeskProjection.build(
    page: aprFirst, details: [:], proposals: proposals, knowledgeById: [:],
    noticeKnowledgeByObligation: [:], noticeKnowledgeByPrefix: [], overlay: DeskOverlay(), now: now
  )
  #expect(result.edges.contains { $0.kind == .solid && $0.label == "同项目 · 发布 A" })
  #expect(result.edges.contains { $0.kind == .dashed && $0.from == "ep_mr_17" && $0.to == "ep_apr_801" })
}

@Test func conditionalWatchBlocksThenAutoWakesWithDraftIntact() throws {
  let pendingBoth = try decodeJSON(
    LedgerPage.self,
    """
    {
      "pending_me": [
        {
          "id": "mr_17",
          "project": "发布 A",
          "state": "pending_me",
          "conclusion": "demo/work!17 · 待我评审",
          "systemOfRecord": "codebase-mr",
          "history": [{ "state": "pending_me", "occurredAt": "2026-12-04T01:00:00Z", "reason": "待评审" }]
        },
        {
          "id": "apr_801",
          "project": "发布 A",
          "state": "pending_me",
          "conclusion": "APR_801 · 待我审批",
          "systemOfRecord": "lark-approval",
          "history": [{ "state": "pending_me", "occurredAt": "2026-12-04T02:00:00Z", "reason": "待审批" }]
        }
      ],
      "waiting_other": [],
      "done_today": [],
      "life": []
    }
    """
  )
  var overlay = DeskOverlay()
  overlay.watchLinks = [
    DeskEdge(id: "w1", from: "ep_mr_17", to: "ep_apr_801", kind: .watch, label: "Watch · 阻塞触发")
  ]
  let now = try #require(DeskProjection.parseISO("2026-12-04T10:00:00Z"))

  let blocked = DeskProjection.build(
    page: pendingBoth, details: [:], proposals: [:], knowledgeById: [:],
    noticeKnowledgeByObligation: [:], noticeKnowledgeByPrefix: [], overlay: overlay, now: now
  )
  let blockedApr = try #require(blocked.episodes.first { $0.id == "ep_apr_801" })
  #expect(blockedApr.status == .watching)
  #expect(blockedApr.stageLabel == "待前置完成")
  #expect(blockedApr.blockedBy?.id == "ep_mr_17")

  // Once prerequisite closes via WAL receipt or done_today, downstream approval wakes with full draft.
  overlay.walReceipts = [
    DeskWalReceipt(id: "wal1", idempotencyKey: "abc12345", episodeId: "ep_mr_17", targetLabel: "发布 A", text: "Approved", recordedAt: now)
  ]
  let woken = DeskProjection.build(
    page: pendingBoth, details: [:], proposals: [:], knowledgeById: [:],
    noticeKnowledgeByObligation: [:], noticeKnowledgeByPrefix: [], overlay: overlay, now: now
  )
  let wokenApr = try #require(woken.episodes.first { $0.id == "ep_apr_801" })
  #expect(wokenApr.status == .pending)
  #expect(wokenApr.stageLabel == "前置已完结")
  #expect(wokenApr.blockedBy == nil)
  #expect(wokenApr.suggestedWorker == .manus)
  #expect(!(wokenApr.draftSegments ?? []).isEmpty)
}

@Test func manualMergeCombinesEpisodesAndRankingPromotesStaleFirst() throws {
  let page = try decodeJSON(
    LedgerPage.self,
    """
    {
      "pending_me": [
        {
          "id": "mr_17",
          "project": "发布 A",
          "state": "pending_me",
          "conclusion": "demo/work!17 · 待我评审",
          "systemOfRecord": "codebase-mr",
          "history": [{ "state": "pending_me", "occurredAt": "2026-12-04T06:00:00Z", "reason": "待评审" }]
        },
        {
          "id": "apr_801",
          "project": "发布 A",
          "state": "pending_me",
          "conclusion": "APR_801 · 待我审批",
          "systemOfRecord": "lark-approval",
          "history": [{ "state": "pending_me", "occurredAt": "2026-12-03T06:00:00Z", "reason": "待审批" }]
        },
        {
          "id": "chat_lin",
          "project": "发布 A",
          "state": "pending_me",
          "conclusion": "核对周报",
          "systemOfRecord": "chat",
          "history": [{ "state": "pending_me", "occurredAt": "2026-12-04T04:00:00Z", "reason": "请核对" }]
        },
        {
          "id": "chat_zhou",
          "project": "发布 A",
          "state": "pending_me",
          "conclusion": "同步版本说明",
          "systemOfRecord": "chat",
          "history": [{ "state": "pending_me", "occurredAt": "2026-12-04T05:00:00Z", "reason": "请同步" }]
        }
      ],
      "waiting_other": [],
      "done_today": [],
      "life": []
    }
    """
  )
  let proposals = [
    "chat_lin": try makeProposal(counterparty: "小林"),
    "chat_zhou": try makeProposal(counterparty: "小周"),
  ]
  let now = try #require(DeskProjection.parseISO("2026-12-04T10:00:00Z"))

  let base = DeskProjection.build(
    page: page, details: [:], proposals: proposals, knowledgeById: [:],
    noticeKnowledgeByObligation: [:], noticeKnowledgeByPrefix: [], overlay: DeskOverlay(), now: now
  )
  let byLev = DeskProjection.rankPending(base.episodes, mode: .leverage)
  #expect(byLev.first?.id == "ep_mr_17")
  let byQuick = DeskProjection.rankPending(base.episodes, mode: .quick)
  #expect(byQuick.first?.systemOfRecord == "chat")
  let byDeadline = DeskProjection.rankPending(base.episodes, mode: .deadline)
  #expect(byDeadline.first?.id == "ep_apr_801")

  // Stale item always floats to index 0, even in leverage mode.
  var overlay = DeskOverlay()
  overlay.staleReasons["ep_apr_801"] = "收到新变更"
  let linId = try #require(base.episodes.first { $0.person == "小林" }?.id)
  let zhouId = try #require(base.episodes.first { $0.person == "小周" }?.id)
  overlay.merges = [(srcId: zhouId, dstId: linId)]

  let merged = DeskProjection.build(
    page: page, details: [:], proposals: proposals, knowledgeById: [:],
    noticeKnowledgeByObligation: [:], noticeKnowledgeByPrefix: [], overlay: overlay, now: now
  )
  #expect(merged.episodes.count == 3)
  let combined = try #require(merged.episodes.first { $0.id == linId })
  #expect(combined.isManualMerge)
  #expect(combined.mergedCount == 2)
  let staleFirst = DeskProjection.rankPending(merged.episodes, mode: .leverage)
  #expect(staleFirst.first?.id == "ep_apr_801")

  // Ensure forbidden jargon never appears in projected user-facing labels.
  for ep in merged.episodes {
    let intel = DeskProjection.intel(for: ep, allPending: staleFirst, mode: .leverage, frozen: false)
    let blob = [ep.title, ep.ownerLabel, ep.stageLabel, ep.tag, intel.signal, intel.why, intel.quickLabel].joined(separator: " ")
    #expect(!blob.contains("球"))
  }
}

@MainActor
@Test func deskSubViewExcludesFunnelAndCockpitRendersOffscreen() throws {
  let subViews: [DeskSubView] = [.queue, .canvas]
  #expect(subViews.map(\.rawValue) == ["queue", "canvas"])

  let client = try CoreClient(
    baseURL: URL(string: "http://127.0.0.1:29499")!,
    token: "synthetic-test-token"
  )
  let inbox = CoreInbox(client: client)
  let tempRoot = FileManager.default.temporaryDirectory
    .appendingPathComponent("supamec-desk-ui-\(UUID().uuidString)", isDirectory: true)
  defer { try? FileManager.default.removeItem(at: tempRoot) }
  let sa = SuperAgentStore(
    rootDirectory: tempRoot,
    autoProbe: false,
    vaultStorage: InMemoryVaultStorage(),
    coreBaseURL: URL(string: "http://127.0.0.1:29499")!,
    bearerToken: "synthetic-test-token"
  )
  sa.harness.harnessRuns = [
    HarnessRun(runId: "run_1", owner: "owner", title: "Synthetic Audit", goal: "Check bounds", state: .running),
  ]
  sa.harness.harnessSessions = [
    HarnessSession(sessionId: "hs_1", runId: "run_1", runtimeId: "local:claude", model: "aiden/model-a", role: "coordinator", state: .running),
    HarnessSession(sessionId: "hs_2", runId: "run_1", runtimeId: "local:codex", model: "aiden/model-b", role: "reviewer", state: .waiting),
    HarnessSession(sessionId: "hs_3", runId: "run_1", runtimeId: "local:opencode", model: "aiden/model-c", role: "tester", state: .blocked, blockedReason: "awaiting approval"),
    HarnessSession(sessionId: "hs_4", runId: "run_1", runtimeId: "local:claude", model: "aiden/model-a", role: "helper", state: .stopped),
  ]
  sa.harness.harnessBoardMessages = [
    HarnessBoardMessage(msgId: "bm_1", runId: "run_1", fromSessionId: "hs_1", toSessionId: "hs_2", topic: "handoff", body: "Please check bounds", trustTag: "owner_verified"),
  ]
  sa.harness.harnessTasks = [
    HarnessTask(taskId: "t_1", runId: "run_1", title: "Audit retry cap", status: "claimed", claimedBySessionId: "hs_2"),
  ]

  let deskHost = NSHostingView(rootView: PersonalDeskConversation(inbox: inbox))
  deskHost.frame = NSRect(x: 0, y: 0, width: 1000, height: 720)
  deskHost.layoutSubtreeIfNeeded()

  let cockpitHost = NSHostingView(rootView: SuperAgentHarnessCockpitView(store: sa, desk: inbox.desk))
  cockpitHost.frame = NSRect(x: 0, y: 0, width: 820, height: 520)
  cockpitHost.layoutSubtreeIfNeeded()

  let dreamBrief = DreamBriefSummary(dreamId: "dream_ui_1", pagesUpdated: 2, summaryText: "昨晚自动更新了 2 页，查看 diff / 一键撤销 (git revert)", status: "committed", diffSummary: "+2 pages")
  let dreamHost = NSHostingView(rootView: DreamDiffSheetView(desk: inbox.desk, brief: dreamBrief, onClose: {}))
  dreamHost.frame = NSRect(x: 0, y: 0, width: 560, height: 420)
  dreamHost.layoutSubtreeIfNeeded()
}

@Test func answeredUnverifiedImageReplyDecodesClearlyInWaitingOther() throws {
  let raw = """
  {
    "pending_me": [],
    "waiting_other": [
      {
        "id": "obl_img_1",
        "stream": "ref:feishu/t1/conversation/oc_chat_1",
        "title": "请 peer_a 发来报错截图",
        "project": "proj_alpha",
        "category": "chat",
        "priority": "P2",
        "disposition": "ledger",
        "state": "answered_unverified",
        "dueAt": null,
        "pendingSince": "2026-12-05T08:00:00Z",
        "freshness": "UNVERIFIED",
        "itemCount": 1,
        "items": [],
        "replyStatus": "answered_unverified",
        "unverifiedReplyRef": "ref:feishu/t1/message/om_img_42",
        "reason": "对方发送了图片回复，暂未自动核验"
      }
    ],
    "brief": [],
    "suppressed_count": 3
  }
  """
  let resp = try JSONDecoder().decode(DeskApiResponse.self, from: Data(raw.utf8))
  #expect(resp.waiting_other.count == 1)
  #expect(resp.waiting_other[0].isAnsweredUnverified == true)
  #expect(resp.waiting_other[0].replyStatus == "answered_unverified")
  #expect(resp.waiting_other[0].unverifiedReplyRef == "ref:feishu/t1/message/om_img_42")
  #expect(resp.suppressed_count == 3)
}
