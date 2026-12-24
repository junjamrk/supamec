import Combine
import Foundation
import SwiftUI
import SupaMecAPI

enum OutboundPause: Equatable {
  case initial, active, paused, changing, unconfirmed

  var blocked: Bool { self != .active }
}

@MainActor
public final class DeskStore: ObservableObject {
  private(set) var api: CoreClient
  weak var inbox: CoreInbox?

  @Published public var subView: DeskSubView = .canvas
  @Published public var sortMode: DeskSortMode = .leverage
  @Published public var canvasAxis: DeskCanvasAxis = .project
  @Published public var selectedId: String? {
    didSet {
      if oldValue != selectedId { dismissPendingRedLineApproval() }
    }
  }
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
  @Published public private(set) var deskPendingMe: [DeskApiCard] = []
  @Published public private(set) var deskWaitingOther: [DeskApiCard] = []
  @Published public private(set) var deskBriefItems: [DeskApiBriefItem] = []
  @Published public private(set) var suppressedCount = 0
  @Published public var perceptionStats: PerceptionStats?
  @Published public var fadingOutIds: Set<String> = []
  @Published public private(set) var morningNote: MorningNote?
  @Published public private(set) var proposals: [LearningProposal] = []
  @Published public private(set) var evolutionRules: [EvolutionRule] = []
  @Published public private(set) var dreamRuns: [DreamRun] = []

  @Published public private(set) var latestDreamBrief: DreamBriefSummary?
  @Published public private(set) var dreamDiffs: [String: String] = [:]
  @Published public private(set) var memoryPaused = false
  @Published public internal(set) var coreApiReady = false
  @Published public var pendingRedLineApproval: DeskPendingRedLineApproval?
  @Published var episodeReplyBusy = false
  var outboundGeneration = UUID()
  @Published var rewriteGeneration: UUID?
  @Published var rewriteError: String?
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
  @Published public var chiefOfflineError: String?
  var reportedVisibleIntentKeys: Set<String> = []

  public var resolvedChiefSensitivity: String {
    let l4 = inbox?.loadedSuperAgent?.chief.ownerSensitivityL4 ?? ownerSensitivityL4
    return l4 ? "l4" : "normal"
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
  private var clues: [ClueSummary] = []
  private var noticeKnowledgeByObl: [String: String] = [:]
  private var projectedEnglish = L10n.isEnglish
  private var projectionInputs: AnyCancellable?
  private var languageChanges: AnyCancellable?
  var undoTask: Task<Void, Never>?
  var undoCommit: (@MainActor () async -> Void)?
  var undoCancel: (@MainActor () async -> Void)?
  private var refreshGeneration = UUID()
  private var deskGeneration = UUID()
  private var cancelledEpisodeIds: Set<String> = []

  public var pendingCount: Int { episodes.filter { $0.status == .pending }.count }
  public var runningCount: Int { episodes.filter { $0.job?.status == .running }.count }
  public var walCount: Int { overlay.walReceipts.count }
  @Published private(set) var pause: OutboundPause = .initial
  private var pauseRequest = UUID()
  public var frozen: Bool { pause.blocked }

  init(client: CoreClient, inbox: CoreInbox? = nil) {
    self.api = client
    self.inbox = inbox
    // Projected labels are resolved in one language; a switch while the app runs projects them again.
    languageChanges = NotificationCenter.default.publisher(for: UserDefaults.didChangeNotification)
      .receive(on: RunLoop.main)
      .sink { [weak self] _ in
        guard let self, self.projectedEnglish != L10n.isEnglish else { return }
        self.reproject()
      }
  }

  /// The web marks a task ready from its harness runs and draws it with its session's avatar, so the desk projects
  /// again whenever the runs or the session list change.
  private func observeProjectionInputs() {
    guard projectionInputs == nil, let store = inbox?.loadedSuperAgent else { return }
    projectionInputs = store.harness.$harnessRuns.map { _ in () }
      .merge(with: store.harness.$harnessSessions.map { _ in () }, store.navigation.$rows.map { _ in () })
      .dropFirst(3)
      .debounce(for: .milliseconds(80), scheduler: RunLoop.main)
      .sink { [weak self] in self?.reproject() }
  }

  func refreshLedgerIfNeeded() async {
    guard !privacyMasked, !Task.isCancelled else { return }
    let generation = refreshGeneration
    do {
      let next: LedgerPage = try await api.request(["api", "ledger"])
      guard generation == refreshGeneration, !Task.isCancelled, !privacyMasked else { return }
      if let previous = lastPage, previous.sameTasks(as: next), errorMessage == nil { return }
      await loadLedger(next)
    } catch {
      guard generation == refreshGeneration, !Task.isCancelled, !privacyMasked else { return }
      errorMessage = error.localizedDescription
    }
  }

  public func refresh() async { await loadLedger(nil) }

  private func loadLedger(_ snapshot: LedgerPage?) async {
    let gen = UUID()
    let conflicts = overlay.staleReasons.keys
    refreshGeneration = gen
    loading = true
    defer { if refreshGeneration == gen { loading = false } }
    do {
      let page: LedgerPage
      if let snapshot { page = snapshot }
      else { page = try await api.request(["api", "ledger"]) }
      guard refreshGeneration == gen, !Task.isCancelled else { return }

      async let clueList = try? api.send(CoreAPI.listClues(limit: 100))
      let ruleList: RuleList? = try? await api.request(["api", "rules"])
      let noticePage: DeskNoticePage? = try? await api.request(["api", "notifications"])

      var oblMap: [String: String] = [:]
      var kIds = Set<String>()
      for row in noticePage?.items ?? [] {
        guard let raw = row.knowledgeRefs.first else { continue }
        let kid = KnowledgeReference(raw)?.id ?? raw
        kIds.insert(kid)
        if let oid = row.obligationId, !oid.isEmpty, oblMap[oid] == nil { oblMap[oid] = kid }
      }
      var kMap: [String: DeskKnowledgeSummary] = [:]
      for kid in kIds {
        if let kw = try? await api.knowledge(kid, revision: nil),
           kw.valueKind == "duration_ms", let ms = Double(kw.version.value), ms > 0 {
          let hrs = (ms / 3_600_000 * 10).rounded() / 10
          kMap[kid] = DeskKnowledgeSummary(id: kw.version.id, version: kw.version, revision: kw.version.revision, project: kw.version.project, hours: hrs, canEdit: kw.canEdit, excerpt: kw.excerpt)
        }
      }
      let snapshot = await clueList
      guard refreshGeneration == gen, !Task.isCancelled else { return }
      clues = snapshot?.clues ?? []
      lastPage = page
      for id in conflicts { overlay.staleReasons[id] = nil }
      cancelledEpisodeIds.removeAll()
      noticeKnowledgeByObl = oblMap
      knowledge = kMap
      rules = ruleList?.items ?? []
      rawPendingCount = page.pending_me.count
      verificationIncomplete = page.verificationIncomplete == true
      coreApiReady = true
      errorMessage = nil
      syncCoreToSuperAgent()
      if let harness = inbox?.loadedSuperAgent?.harness {
        await harness.refreshHarnessState()
        guard refreshGeneration == gen, !Task.isCancelled else { return }
      }
      observeProjectionInputs()
      reproject()
      await refreshSuperAgent()
    } catch {
      guard refreshGeneration == gen, !Task.isCancelled else { return }
      errorMessage = error.localizedDescription
    }
  }

  func updateClient(_ next: CoreClient) {
    guard next.baseURL != api.baseURL || next.token != api.token else { return }
    cancelActiveChiefTurn()
    inbox?.loadedSuperAgent?.navigation.chiefFocus = nil
    api = next
    coreApiReady = false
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
    if !sa.isCoreAPIConfigured {
      sa.configureCoreAPI(baseURL: api.baseURL, bearerToken: api.token)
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
    let gen = UUID()
    deskGeneration = gen
    async let deskReq: DeskApiResponse? = try? api.request(["api", "desk"], query: [URLQueryItem(name: "includePerception", value: "1")])
    async let memStatusReq: SuperAgentMemoryStatusResponse? = try? api.request(["api", "memory", "status"])
    async let digestReq: SuperAgentDigest? = try? api.request(["api", "digest", "latest"])
    async let proposalsReq: ProposalsListResponse? = try? api.request(["api", "proposals"])

    let fetchedDesk = await deskReq
    guard gen == deskGeneration, !Task.isCancelled else { return }
    if let fetchedDesk {
      deskPendingMe = fetchedDesk.pending_me.filter { $0.cancelledOob != true }
      deskWaitingOther = fetchedDesk.waiting_other.filter { $0.cancelledOob != true }
      deskBriefItems = fetchedDesk.brief
      suppressedCount = fetchedDesk.suppressed_count
      if let stats = fetchedDesk.perceptionStats {
        perceptionStats = stats
      }
    }
    if let memStatus = await memStatusReq {
      if let paused = memStatus.paused { memoryPaused = paused }
      let runs = memStatus.resolvedDreamRuns
      if !runs.isEmpty { dreamRuns = runs }
    }
    let digest = await digestReq
    if let note = digest?.resolvedMorningNote {
      morningNote = note
    }
    if let fetchedProposals = await proposalsReq {
      proposals = fetchedProposals.items
      evolutionRules = fetchedProposals.evolutionRules
    }
    rebuildLatestDreamBrief()
    syncCoreToSuperAgent()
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
        summaryText: sessionText("macDeskUpdatedPages", ["n": String(active.pagesUpdated)]),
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
          summaryText: sessionText("macDeskRevertedRun", ["id": matching.dreamId]),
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
        ? sessionText("macDeskRevertedRun", ["id": latest.dreamId])
        : sessionText("macDeskUpdatedPages", ["n": String(latest.pagesUpdated)])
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
      } catch CoreError.missing {
        res = try await api.request(["api", "memory", "dream", cleanId, "diff"])
      }
      let diff = res.resolvedDiff
      dreamDiffs[cleanId] = diff
      syncCoreToSuperAgent()
      return diff
    } catch {
      errorMessage = sessionText("macDeskDiffError", ["error": error.localizedDescription])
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
      } catch CoreError.missing {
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
      superAgentToast = sessionText("macDeskChangesUndone")
      await refreshSuperAgent()
      return true
    } catch {
      errorMessage = sessionText("macDeskRevertError", ["error": error.localizedDescription])
      return false
    }
  }

  func setCustomDraft(_ text: String?, for episodeId: String, feedback: String? = nil) {
    guard let index = episodes.firstIndex(where: { $0.id == episodeId }) else { return }
    if selectedId == episodeId { dismissPendingRedLineApproval() }
    overlay.customDrafts[episodeId] = text
    if feedback != nil || text == nil { overlay.feedback[episodeId] = feedback }
    episodes[index].customDraft = text
    episodes[index].feedback = overlay.feedback[episodeId]
  }

  func reproject() {
    guard let page = lastPage else { return }
    let store = inbox?.loadedSuperAgent
    projectedEnglish = L10n.isEnglish
    let built = DeskProjection.build(
      page: page,
      knowledgeById: knowledge,
      noticeKnowledgeByObligation: noticeKnowledgeByObl,
      overlay: overlay,
      runs: store?.harness.harnessRuns ?? [],
      harnessSessions: store?.harness.harnessSessions ?? [],
      rooms: store?.navigation.rows ?? [],
      clues: clues
    )
    var next = built.episodes.filter { !cancelledEpisodeIds.contains($0.id) }
    let edited = Set(overlay.customDrafts.keys).union(overlay.feedback.keys).union(overlay.driftWarnings.keys)
    for id in edited {
      let index = next.firstIndex { $0.id == id }
      if let index, let old = episodes.first(where: { $0.id == id }), old.memberVersions == next[index].memberVersions {
        continue
      }
      overlay.customDrafts[id] = nil
      overlay.feedback[id] = nil
      overlay.driftWarnings[id] = nil
      if let index {
        next[index].customDraft = nil
        next[index].feedback = nil
        next[index].driftWarning = nil
      }
    }
    episodes = next
    edges = built.edges.filter { !cancelledEpisodeIds.contains($0.from) && !cancelledEpisodeIds.contains($0.to) }
    mergedSaved = built.mergedSaved
    if selectedId == nil || !episodes.contains(where: { $0.id == selectedId }) {
      selectedId = rankedPending.first?.id ?? episodes.first?.id
    }
    if pendingRedLineApproval != nil && currentRedLineApproval == nil {
      dismissPendingRedLineApproval()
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
      superAgentToast = cleanAction == "lock" ? sessionText("macDeskRuleLocked") : (cleanAction == "blacklist" ? sessionText("macDeskRuleBlocked") : sessionText("macDeskRuleReverted"))
      return true
    } catch {
      errorMessage = sessionText("macDeskRuleError", ["error": error.localizedDescription])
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
    for key in ["clearedLoopIds", "cleared_loop_ids"] {
      if let arr = obj[key] as? [String] {
        candidateIds.append(contentsOf: arr.map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty })
      }
    }
    guard !candidateIds.isEmpty else { return }
    let matchSet = Set(candidateIds)
    let matchedCardIds = (deskPendingMe + deskWaitingOther).filter { card in
      matchSet.contains(card.id)
        || (card.stream.map { matchSet.contains($0) } ?? false)
        || (card.entityKey.map { matchSet.contains($0) } ?? false)
        || (card.effectiveIntentKey.map { matchSet.contains($0) } ?? false)
    }.map(\.id)
    let matches = matchSet.union(matchedCardIds)
    let matchedEpIds = episodes.filter { ep in
      matches.contains(ep.id) || ep.members.contains { matches.contains($0.id) }
        || !matches.isDisjoint(with: ep.streams)
        || ep.members.contains { $0.entityKey.map(matches.contains) == true }
    }.map(\.id)
    let toFade = Set(matchedCardIds).union(matchedEpIds)
    guard !toFade.isEmpty else { return }
    withAnimation(.easeOut(duration: 0.4)) {
      fadingOutIds.formUnion(toFade)
    }
    if removalDelayNs > 0 {
      try? await Task.sleep(nanoseconds: removalDelayNs)
    }
    withAnimation(.easeOut(duration: 0.15)) {
      deskPendingMe.removeAll { toFade.contains($0.id) }
      deskWaitingOther.removeAll { toFade.contains($0.id) }
      cancelledEpisodeIds.formUnion(matchedEpIds)
      episodes.removeAll { toFade.contains($0.id) }
      edges.removeAll { toFade.contains($0.from) || toFade.contains($0.to) }
      fadingOutIds.subtract(toFade)
      if let sel = selectedId, toFade.contains(sel) {
        selectedId = rankedPending.first?.id ?? episodes.first?.id
      }
    }
  }

  var rankedPending: [DeskEpisode] {
    DeskProjection.rankPending(episodes.filter { $0.status == .pending }, mode: sortMode)
  }
  var watchingEpisodes: [DeskEpisode] { episodes.filter { $0.status == .watching } }
  var doneEpisodes: [DeskEpisode] { episodes.filter { $0.status == .done } }
  var selectedEpisode: DeskEpisode? { episodes.first { $0.id == selectedId } }

  func setFrozen(_ next: Bool) {
    Task { await syncFrozenState(next) }
  }

  private func applyPause(_ next: OutboundPause) {
    guard next != pause else { return }
    pause = next
    if next.blocked {
      cancelUndo(runCancel: true)
      dismissPendingRedLineApproval()
    }
  }

  private func validStop(_ state: StopState) -> Bool {
    guard !state.owner.isEmpty, state.on == state.stopped else { return false }
    let owner = inbox?.loadedSuperAgent?.navigation.chief?.owner
    return owner == nil || owner == state.owner
  }

  func refreshFrozenState() async {
    guard pause != .changing else { return }
    let request = UUID()
    pauseRequest = request
    let result = try? await api.send(CoreAPI.getOutboundStop())
    guard pauseRequest == request, !Task.isCancelled else { return }
    guard let result, validStop(result) else {
      applyPause(.unconfirmed)
      return
    }
    applyPause(result.stopped ? .paused : .active)
  }

  @discardableResult
  public func syncFrozenState(_ next: Bool) async -> Bool {
    guard pause != .changing, next || pause == .paused else { return false }
    pauseRequest = UUID()
    applyPause(.changing)
    let body = SetOutboundStopBody.option2(.init(stopped: next, reason: "supamec_mac_stop"))
    guard let result = try? await api.send(CoreAPI.setOutboundStop(body)),
          validStop(result), result.stopped == next else {
      applyPause(.unconfirmed)
      return false
    }
    coreApiReady = true
    applyPause(next ? .paused : .active)
    return true
  }
}
