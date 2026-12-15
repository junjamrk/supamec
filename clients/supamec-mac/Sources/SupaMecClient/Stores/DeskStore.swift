import AppKit
import Combine
import CryptoKit
import Foundation
import SwiftUI

@MainActor
public final class DeskStore: ObservableObject {
  let api: CoreReadClient
  weak var inbox: CoreInbox?

  @Published public var subView: DeskSubView = .queue
  @Published public var sortMode: DeskSortMode = .leverage
  @Published public var canvasAxis: DeskCanvasAxis = .project
  @Published public var selectedId: String?
  @Published public var shieldOpen = false
  @Published public var ruleTipDismissed = false
  @Published public var privacyMasked = false
  @Published public var chiefUnread = true
  @Published public var paletteOpen = false
  @Published public var walSheetOpen = false
  @Published public var paperWindowId: Int64?
  @Published public var pulseNodeId: String?

  @Published private(set) var episodes: [DeskEpisode] = []
  @Published private(set) var edges: [DeskEdge] = []
  @Published private(set) var briefings: [BriefingPage.Window] = []
  @Published private(set) var rules: [RuleSummary] = []
  @Published var knowledge: [String: DeskKnowledgeSummary] = [:]
  @Published private(set) var rawPendingCount = 0
  @Published private(set) var mergedSaved = 0
  @Published private(set) var verificationIncomplete = false
  @Published private(set) var loading = false
  @Published var errorMessage: String?
  @Published var overlay = DeskOverlay()
  @Published var pendingUndo: DeskPendingUndo?
  @Published var undoProgress: Double = 1.0
  @Published public private(set) var deskView: DeskApiResponse?
  @Published public private(set) var deskPendingMe: [DeskApiCard] = []
  @Published public private(set) var deskWaitingOther: [DeskApiCard] = []
  @Published public private(set) var deskBriefItems: [DeskApiBriefItem] = []
  @Published public private(set) var suppressedCount = 0
  @Published public var perceptionStats: PerceptionStats?
  @Published public var fadingOutIds: Set<String> = []
  @Published public private(set) var openLoops: [OpenLoopRecord] = []
  @Published public private(set) var morningNote: MorningNote?
  @Published public private(set) var proposals: [LearningProposal] = []
  @Published public private(set) var evolutionRules: [EvolutionRule] = []
  @Published public private(set) var dreamRuns: [DreamRun] = []

  /// R7: Enforces 1-conversation 1-live-card semantics across Desk active loop cards.
  public var activeOpenLoopCards: [DeskApiCard] {
    var seenKeys = Set<String>()
    var out: [DeskApiCard] = []
    for card in deskPendingMe {
      let convKey = (card.entityKey?.isEmpty == false ? card.entityKey : nil)
        ?? (card.stream?.isEmpty == false ? card.stream : nil)
        ?? card.id
      if seenKeys.insert(convKey).inserted {
        out.append(card)
      }
    }
    return out
  }
  @Published public private(set) var latestDreamBrief: DreamBriefSummary?
  @Published public private(set) var dreamDiffs: [String: String] = [:]
  @Published public private(set) var memoryPaused = false
  @Published private(set) var quickMutes: [SuperAgentMute] = []
  @Published private(set) var ownerMemory: [SuperAgentMemoryRecord] = []
  @Published private(set) var latestDigest: SuperAgentDigest?
  @Published var chiefThinking = false
  @Published public internal(set) var coreApiReady = false
  @Published public var pendingRedLineApproval: DeskPendingRedLineApproval?
  @Published public var superAgentToast: String?
  @Published public var ownerSensitivityL4: Bool = {
    if UserDefaults.standard.object(forKey: "superagent.ownerSensitivityL4") == nil { return true }
    return UserDefaults.standard.bool(forKey: "superagent.ownerSensitivityL4")
  }() {
    didSet {
      UserDefaults.standard.set(ownerSensitivityL4, forKey: "superagent.ownerSensitivityL4")
      if let sa = inbox?.loadedSuperAgent, sa.chief.ownerSensitivityL4 != ownerSensitivityL4 {
        sa.chief.ownerSensitivityL4 = ownerSensitivityL4
      }
    }
  }
  @Published public var chiefSessionId: String = UUID().uuidString.lowercased()
  @Published public var chiefOfflineError: String?
  var reportedVisibleIntentKeys: Set<String> = []

  public var resolvedChiefSensitivity: String {
    let l4 = inbox?.loadedSuperAgent?.chief.ownerSensitivityL4 ?? ownerSensitivityL4
    return l4 ? "l4" : "normal"
  }

  public var isDemoMode: Bool {
    inbox?.loadedSuperAgent?.demoMode ?? SuperAgentStore.isDemoLaunch()
  }
  public var activeDreamBrief: DreamBriefSummary? {
    if let latestDreamBrief { return latestDreamBrief }
    guard let item = deskBriefItems.first(where: { $0.kind == "dream" }) else { return nil }
    return DreamBriefSummary(
      dreamId: item.id,
      pagesUpdated: Self.extractPageCount(from: item.title),
      summaryText: item.title,
      status: "committed",
      diffSummary: item.reason,
      createdAt: nil
    )
  }

  private var lastPage: LedgerPage?
  private var lastDetails: [String: LedgerItem] = [:]
  var lastProposals: [String: RuleProposal] = [:]
  private var noticeKnowledgeByObl: [String: String] = [:]
  private var noticeKnowledgeByPrefix: [(prefix: String, project: String, id: String)] = []
  var undoTask: Task<Void, Never>?
  var undoCommit: (@MainActor () async -> Void)?
  var undoCancel: (@MainActor () async -> Void)?
  private var refreshGeneration = UUID()

  public var pendingCount: Int { episodes.filter { $0.status == .pending }.count }
  public var runningCount: Int { episodes.filter { $0.job?.status == .running }.count }
  public var walCount: Int { overlay.walReceipts.count }
  public var frozen: Bool { overlay.frozen }
  public var latestBriefingLabel: String? {
    guard let first = briefings.first else { return nil }
    return first.stamp(first.slot, english: false)
  }

  public func workerStatus(_ worker: DeskWorker) -> (text: String, running: Bool) {
    if let ep = episodes.first(where: { $0.job?.worker == worker }) {
      switch ep.job?.status {
      case .running: return ("只读备料中…", true)
      case .stale: return ("输入已过期 · 待重跑", false)
      case .done: return ("产出待审", false)
      default: break
      }
    }
    return ("待命", false)
  }

  init(client: CoreReadClient, inbox: CoreInbox? = nil) {
    self.api = client
    self.inbox = inbox
  }

  public func refresh() async {
    let gen = UUID()
    refreshGeneration = gen
    loading = true
    defer { if refreshGeneration == gen { loading = false } }
    do {
      let page: LedgerPage = try await api.request(["api", "ledger"])
      guard refreshGeneration == gen, !Task.isCancelled else { return }

      var details: [String: LedgerItem] = [:]
      var proposals: [String: RuleProposal] = [:]
      for item in page.items {
        if let d: LedgerItem = try? await api.request(["api", "obligations", item.id]) {
          details[item.id] = d
        }
        if ["pending_me", "waiting_other", "snoozed"].contains(item.state),
           let rp: RuleProposal = try? await api.request(["api", "obligations", item.id, "rule"]) {
          proposals[item.id] = rp
        }
      }
      let ruleList: RuleList? = try? await api.request(["api", "rules"])
      let briefPage: BriefingPage? = try? await api.request(["api", "briefings"])
      let noticePage: DeskNoticePage? = try? await api.request(["api", "notifications"])

      var oblMap: [String: String] = [:]
      var prefList: [(String, String, String)] = []
      var kIds = Set<String>()
      for row in noticePage?.items ?? [] {
        for raw in row.knowledgeRefs {
          let kid = KnowledgeReference(raw)?.id ?? raw
          kIds.insert(kid)
          if let oid = row.obligationId, !oid.isEmpty, oblMap[oid] == nil { oblMap[oid] = kid }
          if let proj = row.project { prefList.append((row.reason, proj, kid)) }
        }
      }
      var kMap: [String: DeskKnowledgeSummary] = [:]
      for kid in kIds {
        if let kw = try? await api.knowledge(kid, revision: nil),
           kw.valueKind == "duration_ms", let ms = Double(kw.version.value), ms > 0 {
          let hrs = (ms / 3_600_000 * 10).rounded() / 10
          kMap[kid] = DeskKnowledgeSummary(id: kw.version.id, version: kw.version, revision: kw.version.revision, project: kw.version.project, hours: hrs, canEdit: kw.canEdit, excerpt: kw.excerpt)
        }
      }
      guard refreshGeneration == gen, !Task.isCancelled else { return }
      lastPage = page
      lastDetails = details
      lastProposals = proposals
      noticeKnowledgeByObl = oblMap
      noticeKnowledgeByPrefix = prefList
      knowledge = kMap
      rules = ruleList?.items ?? []
      briefings = briefPage?.windows ?? []
      rawPendingCount = page.pending_me.count
      verificationIncomplete = page.verificationIncomplete == true
      coreApiReady = true
      errorMessage = nil
      syncCoreToSuperAgent()
      reproject()
      await refreshSuperAgent()
    } catch {
      guard refreshGeneration == gen, !Task.isCancelled else { return }
      errorMessage = error.localizedDescription
    }
  }

  public func ensureCoreApiReady() async -> Bool {
    if coreApiReady {
      syncCoreToSuperAgent()
      return true
    }
    guard let health: DeskHealthResponse = try? await api.request(["api", "health"]), health.ok else {
      return false
    }
    coreApiReady = true
    syncCoreToSuperAgent()
    return true
  }

  public func syncCoreToSuperAgent() {
    guard let sa = inbox?.loadedSuperAgent else { return }
    if !sa.isCoreAPIConfigured,
       let url = URL(string: api.baseURLString) {
      sa.configureCoreAPI(baseURL: url, bearerToken: api.authToken)
    }
    sa.memory.syncFromDeskSnapshot(
      dreamRuns: dreamRuns,
      dreamDiffs: dreamDiffs,
      proposals: proposals,
      morningNote: morningNote,
      evolutionRules: evolutionRules
    )
    if sa.voice.onCancelledOobSSE == nil {
      sa.voice.onCancelledOobSSE = { [weak self] dataStr in
        await self?.handleCancelledOobSSE(dataString: dataStr)
      }
    }
  }

  public func refreshSuperAgent() async {
    async let deskReq: DeskApiResponse? = try? api.request(["api", "desk"], query: [URLQueryItem(name: "includePerception", value: "1")])
    async let mutesReq: SuperAgentMuteList? = try? api.request(["api", "mutes"])
    async let memReq: SuperAgentMemoryList? = try? api.request(["api", "memory"])
    async let memStatusReq: SuperAgentMemoryStatusResponse? = try? api.request(["api", "memory", "status"])
    async let digestReq: SuperAgentDigest? = try? api.request(["api", "digest", "latest"])
    async let openLoopsReq: OpenLoopListResponse? = try? api.request(["api", "open-loops"])
    async let proposalsReq: ProposalsListResponse? = {
      if let direct: ProposalsListResponse = try? await api.request(["api", "proposals"]) {
        return direct
      }
      return try? await api.request(["api", "learnings"])
    }()

    let fetchedDesk = await deskReq
    if let fetchedDesk {
      deskView = fetchedDesk
      deskPendingMe = fetchedDesk.pending_me.filter { $0.cancelledOob != true }
      deskWaitingOther = fetchedDesk.waiting_other.filter { $0.cancelledOob != true }
      deskBriefItems = fetchedDesk.brief
      suppressedCount = fetchedDesk.suppressed_count
      if let stats = fetchedDesk.perceptionStats {
        perceptionStats = stats
      }
    }
    quickMutes = (await mutesReq)?.items ?? []
    ownerMemory = (await memReq)?.items ?? []
    if let memStatus = await memStatusReq {
      if let paused = memStatus.paused { memoryPaused = paused }
      let runs = memStatus.resolvedDreamRuns
      if !runs.isEmpty { dreamRuns = runs }
    }
    let digest = await digestReq
    latestDigest = digest
    if let note = digest?.resolvedMorningNote {
      morningNote = note
    }
    if let fetchedLoops = await openLoopsReq {
      openLoops = fetchedLoops.resolvedItems
    }
    let fetchedProposals = await proposalsReq
    if let items = fetchedProposals?.resolvedItems, !items.isEmpty {
      proposals = items
    } else if let briefingProposals = digest?.resolvedProposals, !briefingProposals.isEmpty {
      proposals = briefingProposals
    }
    if let evo = fetchedProposals?.resolvedEvolutionRules, !evo.isEmpty {
      evolutionRules = evo
    }
    rebuildLatestDreamBrief()
    applyDeskWaitingMetadataToEpisodes()
    syncCoreToSuperAgent()
  }

  @discardableResult
  public func keepMorningNote() async -> Bool {
    guard let note = morningNote else { return false }
    let targetId = note.dreamId ?? note.id
    do {
      if !targetId.isEmpty {
        let body = try JSONSerialization.data(withJSONObject: ["action": "keep", "noteId": note.id])
        do {
          _ = try await api.requestData(["api", "memory", "dream", targetId, "keep"], method: "POST", body: body)
        } catch CoreReadError.missing {
          _ = try await api.requestData(["api", "proposals", "dream", targetId, "keep"], method: "POST", body: body)
        }
      }
      morningNote?.status = "kept"
      superAgentToast = "已保留今日晨间笔记"
      return true
    } catch {
      errorMessage = "保留晨间笔记失败：\(error.localizedDescription)"
      superAgentToast = errorMessage
      return false
    }
  }

  @discardableResult
  public func undoMorningNote() async -> Bool {
    guard let note = morningNote else { return false }
    let dreamId = (note.dreamId?.isEmpty == false ? note.dreamId : nil)
      ?? activeDreamBrief?.dreamId
      ?? dreamRuns.first?.dreamId
    if let dreamId, !dreamId.isEmpty {
      await revertDreamRun(dreamId: dreamId)
    }
    morningNote?.status = "reverted"
    superAgentToast = "已撤销晨间 Dream 更新"
    return true
  }

  @discardableResult
  public func actOnProposal(id proposalId: String, action: String) async -> Bool {
    let cleanId = proposalId.trimmingCharacters(in: .whitespacesAndNewlines)
    let cleanAction = action.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    guard !cleanId.isEmpty, ["confirm", "reject", "dismiss"].contains(cleanAction) else { return false }
    do {
      let body = try JSONSerialization.data(withJSONObject: [:])
      _ = try await api.requestData(["api", "proposals", cleanId, cleanAction], method: "POST", body: body)
      proposals.removeAll { $0.id == cleanId }
      inbox?.loadedSuperAgent?.memory.proposals.removeAll { $0.id == cleanId }
      superAgentToast = cleanAction == "confirm" ? "已确认策略建议" : "已忽略建议"
      return true
    } catch {
      errorMessage = "处理建议失败：\(error.localizedDescription)"
      superAgentToast = errorMessage
      return false
    }
  }

  @discardableResult
  public func performOpenLoopAction(loopId: String, action: String, until: String? = nil) async -> Bool {
    let cleanId = loopId.trimmingCharacters(in: .whitespacesAndNewlines)
    let cleanAction = action.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    guard !cleanId.isEmpty, ["done", "snooze", "ignore", "reopen"].contains(cleanAction) else { return false }
    var payload: [String: Any] = ["action": cleanAction]
    if let until, !until.isEmpty { payload["until"] = until }
    guard let body = try? JSONSerialization.data(withJSONObject: payload) else { return false }
    do {
      _ = try await api.requestData(["api", "open-loops", cleanId, "action"], method: "POST", body: body)
      await refreshSuperAgent()
      superAgentToast = "已更新跟进卡片状态"
      return true
    } catch {
      errorMessage = "更新卡片失败：\(error.localizedDescription)"
      return false
    }
  }

  static func extractPageCount(from text: String) -> Int {
    let digits = text.components(separatedBy: CharacterSet.decimalDigits.inverted).joined()
    if let parsed = Int(digits), parsed > 0 { return parsed }
    return 1
  }

  private func rebuildLatestDreamBrief() {
    if let active = dreamRuns.first(where: { $0.status == "committed" }) {
      latestDreamBrief = DreamBriefSummary(
        dreamId: active.dreamId,
        pagesUpdated: active.pagesUpdated,
        summaryText: "昨晚自动更新了 \(active.pagesUpdated) 页，查看 diff / 一键撤销 (git revert)",
        status: active.status,
        diffSummary: active.diffSummary,
        createdAt: active.createdAt
      )
      return
    }
    if let item = deskBriefItems.first(where: { $0.kind == "dream" }) {
      if let matching = dreamRuns.first(where: { $0.dreamId == item.id }),
         matching.status == "manual_reverted" || matching.status == "auto_reverted" {
        latestDreamBrief = DreamBriefSummary(
          dreamId: matching.dreamId,
          pagesUpdated: matching.pagesUpdated,
          summaryText: "已撤销自动更新（\(matching.dreamId)）",
          status: matching.status,
          diffSummary: matching.diffSummary,
          createdAt: matching.createdAt
        )
        return
      }
      latestDreamBrief = DreamBriefSummary(
        dreamId: item.id,
        pagesUpdated: Self.extractPageCount(from: item.title),
        summaryText: item.title,
        status: "committed",
        diffSummary: item.reason,
        createdAt: nil
      )
      return
    }
    if let latest = dreamRuns.first {
      let text = (latest.status == "manual_reverted" || latest.status == "auto_reverted")
        ? "已撤销自动更新（\(latest.dreamId)）"
        : "昨晚自动更新了 \(latest.pagesUpdated) 页，查看 diff / 一键撤销 (git revert)"
      latestDreamBrief = DreamBriefSummary(
        dreamId: latest.dreamId,
        pagesUpdated: latest.pagesUpdated,
        summaryText: text,
        status: latest.status,
        diffSummary: latest.diffSummary,
        createdAt: latest.createdAt
      )
      return
    }
    latestDreamBrief = nil
  }

  @discardableResult
  public func fetchDreamDiff(dreamId: String) async -> String? {
    let cleanId = dreamId.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !cleanId.isEmpty else { return nil }
    do {
      let res: DeskDreamDiffResponse
      do {
        res = try await api.request(["api", "kb", "dream", cleanId, "diff"])
      } catch CoreReadError.missing {
        res = try await api.request(["api", "memory", "dream", cleanId, "diff"])
      }
      let diff = res.resolvedDiff
      dreamDiffs[cleanId] = diff
      syncCoreToSuperAgent()
      return diff
    } catch {
      errorMessage = "读取 Dream diff 失败：\(error.localizedDescription)"
      return nil
    }
  }

  @discardableResult
  public func revertDreamRun(dreamId: String) async -> Bool {
    let cleanId = dreamId.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !cleanId.isEmpty else { return false }
    do {
      let res: DeskDreamRevertResponse
      do {
        res = try await api.request(
          ["api", "kb", "dream", cleanId, "revert"],
          body: Data("{}".utf8)
        )
      } catch CoreReadError.missing {
        res = try await api.request(
          ["api", "memory", "dream", cleanId, "revert"],
          body: Data("{}".utf8)
        )
      }
      if let updated = res.resolvedDreamRun {
        if let idx = dreamRuns.firstIndex(where: { $0.dreamId == updated.dreamId }) {
          dreamRuns[idx] = updated
        } else {
          dreamRuns.insert(updated, at: 0)
        }
      } else if let idx = dreamRuns.firstIndex(where: { $0.dreamId == cleanId }) {
        dreamRuns[idx].status = "manual_reverted"
        dreamRuns[idx].revertedAt = Int64(Date().timeIntervalSince1970 * 1000)
      } else {
        dreamRuns.insert(
          DreamRun(
            dreamId: cleanId,
            status: "manual_reverted",
            pagesUpdated: activeDreamBrief?.pagesUpdated ?? 1,
            diffSummary: activeDreamBrief?.diffSummary ?? "",
            revertedAt: Int64(Date().timeIntervalSince1970 * 1000)
          ),
          at: 0
        )
      }
      deskBriefItems.removeAll { $0.kind == "dream" && $0.id == cleanId }
      rebuildLatestDreamBrief()
      syncCoreToSuperAgent()
      superAgentToast = "已一键撤销本次知识更新 (git revert)"
      await refreshSuperAgent()
      return true
    } catch {
      errorMessage = "撤销知识更新失败：\(error.localizedDescription)"
      return false
    }
  }

  func undoQuickMute(id: String) async {
    do {
      let _: SuperAgentGenericAck = try await api.request(["api", "mutes", id, "undo"], body: Data("{}".utf8))
      superAgentToast = "已撤销快捷静音"
      await refreshSuperAgent()
    } catch {
      errorMessage = "撤销静音失败：\(error.localizedDescription)"
    }
  }

  func writeOwnerMemory(section: String, key: String, value: String, project: String = "global") async {
    let payload: [String: String] = ["section": section, "project": project, "key": key, "value": value, "sourceRef": "owner:supamec-mac"]
    guard let body = try? JSONSerialization.data(withJSONObject: payload) else { return }
    do {
      let _: SuperAgentGenericAck = try await api.request(["api", "memory"], body: body)
      superAgentToast = "已记住「\(key)」（可随时撤销）"
      await refreshSuperAgent()
    } catch {
      errorMessage = "写入记忆失败：\(error.localizedDescription)"
    }
  }

  func undoOwnerMemory(id: String) async {
    do {
      let _: SuperAgentGenericAck = try await api.request(["api", "memory", id, "undo"], body: Data("{}".utf8))
      superAgentToast = "已撤销该条记忆"
      await refreshSuperAgent()
    } catch {
      errorMessage = "撤销记忆失败：\(error.localizedDescription)"
    }
  }

  func reproject() {
    guard let page = lastPage else { return }
    let built = DeskProjection.build(
      page: page,
      details: lastDetails,
      proposals: lastProposals,
      knowledgeById: knowledge,
      noticeKnowledgeByObligation: noticeKnowledgeByObl,
      noticeKnowledgeByPrefix: noticeKnowledgeByPrefix,
      overlay: overlay
    )
    episodes = built.episodes
    edges = built.edges
    mergedSaved = built.mergedSaved
    applyDeskWaitingMetadataToEpisodes()
    if selectedId == nil || !episodes.contains(where: { $0.id == selectedId }) {
      let ranked = DeskProjection.rankPending(episodes.filter { $0.status == .pending }, mode: sortMode)
      selectedId = ranked.first?.id ?? episodes.first?.id
    }
  }

  @discardableResult
  public func actOnEvolutionRule(id ruleId: String, action: String) async -> Bool {
    let cleanId = ruleId.trimmingCharacters(in: .whitespacesAndNewlines)
    let cleanAction = action.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    guard !cleanId.isEmpty, ["lock", "blacklist", "undo"].contains(cleanAction) else { return false }
    do {
      let body = try JSONSerialization.data(withJSONObject: [:])
      let (data, _) = try await api.requestData(["api", "proposals", "evolution", cleanId, cleanAction], method: "POST", body: body)
      if let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
         let raw = obj["rule"],
         let rData = try? JSONSerialization.data(withJSONObject: raw),
         let updated = try? JSONDecoder().decode(EvolutionRule.self, from: rData),
         let idx = evolutionRules.firstIndex(where: { $0.id == cleanId }) {
        evolutionRules[idx] = updated
      } else if let idx = evolutionRules.firstIndex(where: { $0.id == cleanId }) {
        switch cleanAction {
        case "lock": evolutionRules[idx].status = "owner_locked"
        case "blacklist": evolutionRules[idx].status = "tombstoned"
        default: evolutionRules[idx].status = "active"; evolutionRules[idx].tombstonedUntil = nil
        }
      }
      syncCoreToSuperAgent()
      superAgentToast = cleanAction == "lock" ? "已锁定该进化规则" : (cleanAction == "blacklist" ? "已拉黑该规则" : "已撤销规则变更")
      return true
    } catch {
      errorMessage = "更新进化规则失败：\(error.localizedDescription)"
      superAgentToast = errorMessage
      return false
    }
  }

  /// Surface 3: Handles `cancelled_oob` SSE events with `< 1s` smooth fade-out and removal.
  public func handleCancelledOobSSE(dataString: String, removalDelayNs: UInt64 = 450_000_000) async {
    guard let data = dataString.data(using: .utf8),
          let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
      return
    }
    var candidateIds: [String] = [
      obj["id"] as? String,
      obj["cardId"] as? String,
      obj["card_id"] as? String,
      obj["episodeId"] as? String,
      obj["episode_id"] as? String,
      obj["obligationId"] as? String,
      obj["obligation_id"] as? String,
      obj["entityKey"] as? String,
      obj["entity_key"] as? String,
      obj["intentKey"] as? String,
      obj["intent_key"] as? String,
      obj["stream"] as? String,
    ].compactMap { $0?.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty }
    for key in ["clearedLoopIds", "cleared_loop_ids", "cancelledProposalIds", "cancelled_proposal_ids"] {
      if let arr = obj[key] as? [String] {
        candidateIds.append(contentsOf: arr.map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty })
      }
    }
    guard !candidateIds.isEmpty else { return }
    let matchSet = Set(candidateIds)
    let matchedCardIds = deskPendingMe.filter { card in
      matchSet.contains(card.id)
        || (card.stream.map { matchSet.contains($0) } ?? false)
        || (card.entityKey.map { matchSet.contains($0) } ?? false)
        || (card.effectiveIntentKey.map { matchSet.contains($0) } ?? false)
    }.map(\.id)
    let matchedEpIds = episodes.filter { ep in
      matchSet.contains(ep.id)
        || matchSet.contains(ep.primary.id)
        || ep.members.contains(where: { matchSet.contains($0.id) })
        || (ep.primary.entityKey.map { matchSet.contains($0) } ?? false)
    }.map(\.id)
    let toFade = Set(matchedCardIds).union(matchedEpIds)
    guard !toFade.isEmpty else { return }
    withAnimation(.easeOut(duration: 0.4)) {
      fadingOutIds.formUnion(toFade)
      overlay.fadingOutIds.formUnion(toFade)
    }
    if removalDelayNs > 0 {
      try? await Task.sleep(nanoseconds: removalDelayNs)
    }
    withAnimation(.easeOut(duration: 0.15)) {
      deskPendingMe.removeAll { toFade.contains($0.id) }
      episodes.removeAll { toFade.contains($0.id) }
      fadingOutIds.subtract(toFade)
      overlay.fadingOutIds.subtract(toFade)
      if let sel = selectedId, toFade.contains(sel) {
        selectedId = rankedPending.first?.id ?? episodes.first?.id
      }
    }
  }

  private func applyDeskWaitingMetadataToEpisodes() {
    guard !episodes.isEmpty else { return }
    for idx in episodes.indices {
      let ep = episodes[idx]
      if let drift = overlay.driftWarnings[ep.id] {
        episodes[idx].driftWarning = drift
      }
      let allCards = deskPendingMe + deskWaitingOther
      let hit = allCards.first { card in
        card.id == ep.primary.id
          || ep.members.contains(where: { $0.id == card.id })
          || (card.entityKey != nil && card.entityKey == ep.primary.entityKey)
      }
      if let hit {
        episodes[idx].replyStatus = hit.replyStatus ?? (hit.isAnsweredUnverified ? "answered_unverified" : nil)
        episodes[idx].unverifiedReplyRef = hit.unverifiedReplyRef
        episodes[idx].verificationBadge = hit.verificationBadge
        episodes[idx].slowSourceLabel = hit.slowSourceLabel
        if let cardDrift = hit.driftWarning, episodes[idx].driftWarning == nil {
          episodes[idx].driftWarning = cardDrift
        }
        if hit.cancelledOob == true {
          episodes[idx].cancelledOob = true
        }
        if hit.isAnsweredUnverified {
          episodes[idx].stageLabel = "已回图·待核验"
          if !episodes[idx].subBadges.contains("图片/截图回复·待核验") {
            episodes[idx].subBadges.append("图片/截图回复·待核验")
          }
        }
      }
    }
  }

  var rankedPending: [DeskEpisode] {
    DeskProjection.rankPending(episodes.filter { $0.status == .pending }, mode: sortMode)
  }
  var watchingEpisodes: [DeskEpisode] { episodes.filter { $0.status == .watching } }
  var doneEpisodes: [DeskEpisode] { episodes.filter { $0.status == .done } }
  var selectedEpisode: DeskEpisode? { episodes.first { $0.id == selectedId } }
  var currentStrategy: DeskStrategy { DeskProjection.strategy(pending: rankedPending, mode: sortMode, mergedSaved: mergedSaved) }

  func setFrozen(_ next: Bool) {
    overlay.frozen = next
    if next { cancelUndo(runCancel: true) }
    reproject()
    Task { @MainActor [weak self] in
      guard let self else { return }
      await self.syncFrozenState(next)
    }
  }

  @discardableResult
  public func syncFrozenState(_ next: Bool) async -> Bool {
    overlay.frozen = next
    if next { cancelUndo(runCancel: true) }
    reproject()
    guard await ensureCoreApiReady(),
          let body = try? JSONSerialization.data(withJSONObject: ["stopped": next, "reason": "supamec_mac_stop"]) else {
      return false
    }
    let ack: SuperAgentGenericAck? = try? await api.request(["api", "stop"], body: body)
    return ack != nil
  }

}
