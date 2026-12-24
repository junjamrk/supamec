import AppKit
import Combine
import Foundation
import SwiftUI
import SupaMecAPI

struct EpisodeReply: Equatable, Sendable {
  enum Location: Equatable, Sendable {
    case detail
    case priority(Int)
    case conversation
  }

  let location: Location

  struct Head: Equatable, Sendable {
    let revision: String
    let last: SessionMessage?
  }

  struct Member: Equatable, Sendable {
    let obligation: PrepareDeliveryBody.ObligationValue
    let conclusion: String
    let entityKey: String?
    let project: String?

    init?(_ item: LedgerItem, owner: String, stream: String) {
      guard item.state == "pending_me", item.owner == owner, item.streams == [stream],
            !item.id.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
            let version = item.actionVersion, !version.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
        return nil
      }
      obligation = .init(id: item.id, actionVersion: version)
      conclusion = item.conclusion
      entityKey = item.entityKey
      project = item.project
    }
  }

  let connection: SessionConnection
  let visibility: UUID
  let session: SessionRecord
  let stream: String
  let episodeId: String
  let members: [Member]
  let knowledgeRevisions: [String]?
  let text: String

  var targetLabel: String { sessionText("macDeskTo", ["name": session.title]) }

  func latest(_ api: CoreClient) async throws -> Head {
    let stop = try await api.send(CoreAPI.getOutboundStop())
    guard stop.owner == session.owner, !stop.stopped, !stop.on else {
      throw NativeRoomFailure.message("conv_blocked")
    }
    let ledger = try await api.decode(CoreAPI.getLedger(), as: LedgerPage.self)
    let pending = Dictionary(grouping: ledger.pending_me, by: \.id)
    guard members.allSatisfy({ member in
      guard let matches = pending[member.obligation.id], matches.count == 1, let item = matches.first else { return false }
      return Member(item, owner: session.owner, stream: stream) == member
    }) else { throw NativeRoomFailure.message("macLedgerActionChanged") }
    let detail = try await api.send(CoreAPI.getSession(sessionId: session.id))
    guard detail.session == session, let revision = detail.replyRevision,
          !revision.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
          detail.messages.allSatisfy({ $0.stream == stream && !$0.id.isEmpty }) else {
      throw NativeRoomFailure.message("delivery_changed")
    }
    guard detail.delivery == nil else { throw NativeRoomFailure.message("delivery_changed") }
    return Head(revision: revision, last: detail.messages.last)
  }
}

extension SessionDelivery {
  var taskReceipt: String? {
    guard state == .confirmed, evidence == "read_back", let receipt,
          !receipt.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return nil }
    return receipt
  }

  var taskStatusKey: String {
    switch state {
    case .denied: return "macDeskDenied"
    case .unsupported: return "macDeskUnsupported"
    default:
      switch evidence {
      case "provider_accepted": return "macDeskAccepted"
      case "not_configured": return "macDeskUnconfigured"
      case "historical_unverified": return "macDeskPastUnverified"
      default: return state == .approved || state == .submitted ? "macDeskSubmitted" : "delivery_unknown"
      }
    }
  }
}

extension SessionRecord {
  func taskReceiptKey(for episode: DeskEpisode) -> String? {
    taskReceiptKey(owner: episode.primary.owner, members: episode.members)
  }

  func taskReceiptKey(owner taskOwner: String?, members items: [LedgerItem]) -> String? {
    let members = Set(items.map(\.id))
    guard taskOwner == owner, !members.isEmpty, let replies = obligationReplies else { return nil }
    let bound = replies.filter { members.contains($0.id) }
    guard !bound.isEmpty else { return nil }
    if Set(bound.map(\.id)) != members { return "desk_reply_partial" }
    if bound.allSatisfy({ $0.status == .confirmed }) { return "desk_reply_delivered" }
    if bound.contains(where: { $0.status == .unknown || $0.status.undocumentedValue != nil }) { return "desk_reply_unverified" }
    return "desk_reply_waiting"
  }
}

extension DeskStore {
  func episodeReply(for ep: DeskEpisode, room: SessionRecord? = nil, text: String? = nil,
                    priority: Int? = nil) -> EpisodeReply? {
    guard let inbox, let store = inbox.loadedSuperAgent, inbox.api === api,
          !frozen, !privacyMasked, store.navigation.sheet == nil, !fadingOutIds.contains(ep.id),
          ep.status == .pending, ep.coreBucket == .pendingMe, ep.staleReason == nil, !ep.isAnsweredUnverified,
          ep.walReceipt == nil,
          (1...100).contains(ep.members.count), ep.members.first == ep.primary,
          let owner = ep.primary.owner, let stream = ep.primary.streams?.first,
          DeskProjection.isValidRef(stream, kind: "conversation") else { return nil }
    let context = SessionContext(reader: inbox, navigation: store.navigation)
    let connection = SessionConnection(context, owner: owner)
    let location: EpisodeReply.Location
    let destination: SessionDestination
    if let priority {
      let tasks = visiblePriorities
      guard room == nil, let chief = store.navigation.chief,
            tasks.indices.contains(priority), tasks[priority].id == ep.id else { return nil }
      location = .priority(priority)
      destination = .session(chief.id)
    } else if let room {
      location = .conversation
      destination = .session(room.id)
    } else {
      location = .detail
      destination = .desk
    }
    guard (try? connection.check(context, destination: destination, writing: true)) != nil else { return nil }

    let matches = store.navigation.rows.filter {
      $0.owner == owner && [.person, .group].contains($0.kind) && $0.streams?.contains(stream) == true
    }
    guard matches.count == 1, let session = matches.first, room == nil || room == session,
          !session.id.isEmpty, session.remote != true, session.streams == [stream],
          session.canDeliver == true, session.level != .observe, session.level?.undocumentedValue == nil else { return nil }
    let ids = Set(ep.members.map(\.id))
    guard ids.count == ep.members.count, ids.isSubset(of: session.episodeIds ?? []),
          ids.isDisjoint(with: session.obligationReplies?.map(\.id) ?? []) else { return nil }
    let members = ep.members.compactMap { EpisodeReply.Member($0, owner: owner, stream: stream) }
    guard members.count == ep.members.count else { return nil }
    return EpisodeReply(location: location, connection: connection, visibility: inbox.receiptVisibility, session: session,
                        stream: stream, episodeId: ep.id, members: members,
                        knowledgeRevisions: ep.knowledge.map { ["\($0.id)@\($0.revision)"] },
                        text: (text ?? ep.plainDraftText).trimmingCharacters(in: .whitespacesAndNewlines))
  }

  func prepareEpisodeReply(_ source: EpisodeReply, expected: EpisodeReply.Head? = nil,
                           isCurrent: () -> Bool) async throws -> DeskPendingRedLineApproval {
    guard !episodeReplyBusy, isCurrent() else { throw CancellationError() }
    guard !source.text.isEmpty, source.text.utf16.count <= 4000 else {
      throw NativeRoomFailure.message(source.text.isEmpty ? "conv_empty_text" : "mac_room_replyLimit")
    }
    episodeReplyBusy = true
    defer { episodeReplyBusy = false }
    let head = try await source.latest(api)
    guard !Task.isCancelled, isCurrent(), expected == nil || expected == head else {
      throw NativeRoomFailure.message("delivery_changed")
    }
    let body = PrepareDeliveryBody(requestId: UUID().uuidString, text: source.text, replyRevision: head.revision,
                                   obligations: source.members.map(\.obligation),
                                   knowledgeRevisions: source.knowledgeRevisions)
    let draft = try await api.reply(CoreAPI.prepareDelivery(sessionId: source.session.id, body))
    guard !Task.isCancelled, isCurrent() else { throw CancellationError() }
    guard draft.state == .draft else { throw NativeRoomFailure.message(draft.taskStatusKey) }
    guard !draft.id.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty, draft.version > 0,
          draft.channel == nil, draft.messageId == nil, draft.undo == nil,
          draft.level != .observe, draft.level.undocumentedValue == nil,
          draft.text.utf8.elementsEqual(source.text.utf8) else {
      throw NativeRoomFailure.message("delivery_changed")
    }
    return DeskPendingRedLineApproval(source: source, head: head, draft: draft)
  }

  func decideEpisodeReply(_ pending: DeskPendingRedLineApproval, approve: Bool, acknowledged: Bool,
                          isCurrent: () -> Bool) async throws -> SessionDelivery {
    guard !episodeReplyBusy, isCurrent() else { throw CancellationError() }
    episodeReplyBusy = true
    defer { episodeReplyBusy = false }
    let source = pending.source
    let draft = pending.draft
    if approve {
      guard pending.knownRedLines else { throw NativeRoomFailure.message("mac_room_unknownRisk") }
      guard draft.redLines.isEmpty || acknowledged else { throw NativeRoomFailure.message("delivery_check") }
      guard try await source.latest(api) == pending.head else { throw NativeRoomFailure.message("delivery_changed") }
    }
    guard !Task.isCancelled, isCurrent() else { throw CancellationError() }
    let body = DecideDeliveryBody(decision: approve ? .approve : .reject, version: draft.version,
                                  acknowledgedRedLines: approve && acknowledged)
    let result = try await api.reply(CoreAPI.decideDelivery(sessionId: source.session.id, deliveryId: draft.id, body))
    guard result.id == draft.id, result.version == draft.version, result.channel == nil, result.messageId == nil,
          result.text.utf8.elementsEqual(draft.text.utf8) else { throw CoreError.badResponse }
    guard let inbox, let store = inbox.loadedSuperAgent, inbox.receiptVisibility == source.visibility,
          store.navigation.chief?.owner == source.session.owner,
          store.transport.configurationID == source.connection.connection else { throw CoreError.identityChanged }
    if !approve {
      guard result.state == .denied else { throw NativeRoomFailure.message("mac_room_discardFailed") }
    } else if let proof = result.taskReceipt, !overlay.walReceipts.contains(where: { $0.idempotencyKey == draft.id }) {
      var receipt = DeskWalReceipt(id: proof, idempotencyKey: draft.id, episodeId: source.episodeId,
                                   targetLabel: source.targetLabel, text: draft.text, recordedAt: Date(),
                                   autonomy: draft.level.rawValue, intentId: draft.id)
      receipt.members = source.members.map { DeskMemberVersion($0.obligation) }
      overlay.walReceipts.insert(receipt, at: 0)
      shieldOpen = true
      reproject()
    }
    return result
  }

  var visiblePriorities: [DeskEpisode] {
    Array(rankedPending.lazy.filter { !self.fadingOutIds.contains($0.id) }.prefix(2))
  }

  private func isCurrentReply(_ source: EpisodeReply) -> Bool {
    switch source.location {
    case .detail:
      return selectedEpisode.flatMap { episodeReply(for: $0) } == source
    case .priority(let slot):
      let tasks = visiblePriorities
      return tasks.indices.contains(slot) && episodeReply(for: tasks[slot], priority: slot) == source
    case .conversation:
      return false
    }
  }

  var currentRedLineApproval: DeskPendingRedLineApproval? {
    guard let pending = pendingRedLineApproval, isCurrentReply(pending.source) else { return nil }
    return pending
  }

  private func cancelReplyOnLeave() -> AnyCancellable? {
    guard let navigation = inbox?.loadedSuperAgent?.navigation else { return nil }
    let center = NotificationCenter.default
    return center.publisher(for: NSApplication.willResignActiveNotification)
      .merge(with: center.publisher(for: NSWindow.didResignKeyNotification, object: NSApp?.keyWindow))
      .map { _ in () }
      .merge(with: navigation.$selection.removeDuplicates().dropFirst().map { _ in () },
             navigation.$sheet.filter { $0 != nil }.map { _ in () },
             $privacyMasked.filter { $0 }.map { _ in () })
      .first()
      .sink { [weak self] in self?.dismissPendingRedLineApproval() }
  }

  func startApproveBuffer(for ep: DeskEpisode, priority: Int? = nil) {
    guard !episodeReplyBusy, currentRedLineApproval == nil, pendingUndo == nil else { return }
    guard let source = episodeReply(for: ep, priority: priority), isCurrentReply(source) else {
      errorMessage = sessionText("macLedgerNoRecipient")
      return
    }
    dismissPendingRedLineApproval()
    let leave = cancelReplyOnLeave()
    startUndo(text: sessionText("macLedgerPreparing", ["name": source.session.title]), isWal: true, commit: { [weak self] in
      defer { leave?.cancel() }
      guard let self, self.isCurrentReply(source) else { return }
      await self.submitOutbound(for: ep, priority: priority)
    }, cancel: {})
  }

  public func dismissPendingRedLineApproval() {
    outboundGeneration = UUID()
    rewriteGeneration = nil
    rewriteError = nil
    if pendingRedLineApproval != nil { pendingRedLineApproval = nil }
    if let undo = pendingUndo, undo.isWal && undo.idempotencyKey == nil {
      cancelUndo(runCancel: false)
    }
  }

  public func confirmPendingRedLineApproval() async {
    guard let pending = currentRedLineApproval, !episodeReplyBusy else { return }
    let leave = cancelReplyOnLeave()
    defer { leave?.cancel() }
    pendingRedLineApproval = nil
    await decideOutbound(pending, approve: true)
  }

  func rejectPendingRedLineApproval() async {
    guard let pending = currentRedLineApproval, !episodeReplyBusy else { return }
    pendingRedLineApproval = nil
    await decideOutbound(pending, approve: false)
  }

  private func outboundError(_ error: Error, source: EpisodeReply, approving: Bool = false) {
    guard isCurrentReply(source) else { return }
    let message: String
    if error as? CoreError == .badStatus(409) {
      message = sessionText("macLedgerConflict409")
      overlay.staleReasons[source.episodeId] = message
    } else if case NativeRoomFailure.message(let key) = error {
      message = sessionText(key)
    } else if approving {
      message = sessionText("delivery_unknown") + " " + error.localizedDescription
      overlay.staleReasons[source.episodeId] = message
    } else {
      message = sessionText("macLedgerSendFailed", ["error": error.localizedDescription])
    }
    errorMessage = message
    superAgentToast = message
    reproject()
  }

  private func decideOutbound(_ pending: DeskPendingRedLineApproval, approve: Bool) async {
    let generation = outboundGeneration
    do {
      let result = try await decideEpisodeReply(pending, approve: approve, acknowledged: !pending.draft.redLines.isEmpty) {
        generation == self.outboundGeneration && self.isCurrentReply(pending.source)
      }
      guard generation == outboundGeneration else { return }
      guard approve else {
        superAgentToast = sessionText("mac_room_dismissed")
        return
      }
      if result.taskReceipt != nil {
        errorMessage = nil
        superAgentToast = sessionText("macDeskSent")
      } else {
        let message = sessionText(result.taskStatusKey)
        errorMessage = message
        superAgentToast = message
        if result.state != .denied && result.state != .unsupported {
          overlay.staleReasons[pending.episodeId] = message
          reproject()
        }
      }
    } catch {
      guard generation == outboundGeneration else { return }
      outboundError(error, source: pending.source, approving: approve)
    }
  }

  func submitOutbound(for ep: DeskEpisode, priority: Int? = nil) async {
    guard !episodeReplyBusy, currentRedLineApproval == nil,
          let source = episodeReply(for: ep, priority: priority), isCurrentReply(source) else { return }
    dismissPendingRedLineApproval()
    let generation = outboundGeneration
    do {
      let pending = try await prepareEpisodeReply(source) {
        generation == self.outboundGeneration && self.isCurrentReply(source)
      }
      guard generation == outboundGeneration, isCurrentReply(source) else { return }
      if pending.draft.redLines.isEmpty {
        await decideOutbound(pending, approve: true)
      } else {
        pendingRedLineApproval = pending
        errorMessage = nil
        superAgentToast = sessionText("delivery_check")
      }
    } catch {
      guard generation == outboundGeneration else { return }
      outboundError(error, source: source)
    }
  }

  public func setDriftWarning(_ warning: OutboundDriftWarning?, for episodeId: String) {
    if let warning {
      overlay.driftWarnings[episodeId] = warning
    } else {
      overlay.driftWarnings.removeValue(forKey: episodeId)
    }
    reproject()
  }

  /// Surface 4: Explicit one-click replacement when user clicks `[一键换新口径]`.
  /// Never silently mutates the user's draft text without explicit action.
  public func applyDriftReplacement(for episodeId: String) {
    guard let ep = episodes.first(where: { $0.id == episodeId }),
          let drift = overlay.driftWarnings[episodeId] ?? ep.driftWarning else {
      return
    }
    let current = ep.plainDraftText
    let replaced: String
    if !drift.oldValue.isEmpty, current.contains(drift.oldValue) {
      replaced = current.replacingOccurrences(of: drift.oldValue, with: drift.newValue)
    } else if current.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
      replaced = drift.newValue
    } else {
      replaced = "\(current)\n\n[按最新拍板口径更新：\(drift.newValue)]"
    }
    setCustomDraft(replaced, for: episodeId)
    overlay.driftWarnings.removeValue(forKey: episodeId)
    overlay.feedback[episodeId] = "已按本人确认替换为最新拍板口径（\(drift.newValue)）"
    superAgentToast = "已替换为新口径，请核对后签发"
    reproject()
  }

  func applyCoreSnooze(_ ep: DeskEpisode, choice: LedgerChoice, label: String) async {
    do {
      let members: [LedgerItem]
      if case .reply(let token) = choice {
        guard ep.primary.offeredReplies.contains(where: { $0.token == token }) else { return }
        members = [ep.primary]
      } else {
        members = ep.members
      }
      for m in members where m.actionVersion != nil && ["pending_me", "waiting_other"].contains(m.state) {
        let body = try choice.payload(version: m.actionVersion!)
        let _: LedgerItem = try await api.request(["api", "obligations", m.id, "actions"], body: body)
      }
      shieldOpen = true
      await refresh()
      let primaryId = ep.primary.id
      let short = ep.title.components(separatedBy: "·").last?.trimmingCharacters(in: .whitespaces) ?? ep.title
      startUndo(text: "Core 已\(label)：\(short)", isWal: false, commit: {}, cancel: { [weak self] in
        guard let self, let fresh = self.episodes.first(where: { $0.primary.id == primaryId }) else { return }
        await self.applyCoreAction(fresh, choice: .undo)
      })
    } catch CoreError.badStatus(409) {
      await refresh()
      errorMessage = sessionText("macLedgerActionChanged")
    } catch {
      errorMessage = "推迟失败：\(error.localizedDescription)"
    }
  }

  /// The owner says it is finished, whatever the source says. `reopen` takes it back.
  func markDone(_ ep: DeskEpisode) async {
    await change(ep) { [api] item in
      guard item.state != "done" else { return }
      _ = try await api.requestData(["api", "matters", item.id, "resolve"], method: "POST", body: Data("{}".utf8))
    }
  }

  func reopen(_ ep: DeskEpisode) async {
    await change(ep) { [api] item in
      switch item.reopening {
      case .progress(let event):
        guard let version = item.actionVersion else { throw CoreError.badStatus(409) }
        let body = try LedgerChoice.undoProgress(event: event).payload(version: version)
        let _: LedgerItem = try await api.request(["api", "obligations", item.id, "actions"], body: body)
      case .owner:
        _ = try await api.requestData(["api", "matters", item.id, "reopen"], method: "POST", body: Data("{}".utf8))
      case nil: return
      }
    }
  }

  private func change(_ ep: DeskEpisode, _ send: (LedgerItem) async throws -> Void) async {
    do {
      for item in ep.members { try await send(item) }
      await refresh()
    } catch CoreError.badStatus(409) {
      await refresh()
      errorMessage = sessionText("macLedgerActionChanged")
    } catch {
      await refresh()
      errorMessage = sessionText("desk_done_failed")
    }
  }

  func applyCoreAction(_ ep: DeskEpisode, choice: LedgerChoice) async {
    do {
      for m in ep.members where m.actionVersion != nil {
        let body = try choice.payload(version: m.actionVersion!)
        let _: LedgerItem = try await api.request(["api", "obligations", m.id, "actions"], body: body)
      }
      await refresh()
    } catch CoreError.badStatus(409) {
      await refresh()
      errorMessage = sessionText("macLedgerActionChanged")
    } catch {
      errorMessage = "操作失败：\(error.localizedDescription)"
    }
  }

  func reviseKnowledge(_ summary: DeskKnowledgeSummary, hours: Int, episodeId: String?) async {
    do {
      let receipt = try await api.correct(summary.version, value: String(hours * 3_600_000), requestId: UUID())
      if let episodeId {
        overlay.customDrafts.removeValue(forKey: episodeId)
        overlay.feedback[episodeId] = "真实 Core 知识已修订：\(summary.id) 更新为 \(hours) 小时（v\(receipt.version.revision)），影响关注 \(receipt.impact.watches.count) 条。"
      }
      await refresh()
      await inbox?.refresh()
    } catch {
      errorMessage = "知识修订失败：\(error.localizedDescription)"
    }
  }

  public func reportOutboundVisible(idempotencyKey: String) async {
    let cleanKey = idempotencyKey.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !cleanKey.isEmpty, reportedVisibleIntentKeys.insert(cleanKey).inserted else { return }
    let nowMs = Int64(Date().timeIntervalSince1970 * 1000)
    let payloadData = (try? JSONSerialization.data(withJSONObject: [
      "visible_at": nowMs,
      "visibleAt": nowMs,
    ])) ?? Data("{}".utf8)
    do {
      do {
        _ = try await api.requestData(
          ["api", "outbound", cleanKey, "visible"],
          method: "POST",
          body: payloadData
        )
      } catch CoreError.missing {
        _ = try await api.requestData(
          ["api", "intents", cleanKey, "visible"],
          method: "POST",
          body: payloadData
        )
      }
    } catch {
      reportedVisibleIntentKeys.remove(cleanKey)
    }
  }

  func reportOutboundVisibleIfNeeded(_ undo: DeskPendingUndo) {
    guard let key = undo.idempotencyKey, !key.isEmpty else { return }
    Task { @MainActor [weak self] in
      await self?.reportOutboundVisible(idempotencyKey: key)
    }
  }

  @discardableResult
  func rewriteDraftViaChief(episode: DeskEpisode, instruction: String) -> Bool {
    let instruction = instruction.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !instruction.isEmpty, let inbox, let store = inbox.loadedSuperAgent,
          let owner = episode.primary.owner, episode.members.allSatisfy({ $0.owner == owner }) else { return false }
    let context = SessionContext(reader: inbox, navigation: store.navigation)
    let connection = SessionConnection(context, owner: owner)
    let visibility = inbox.receiptVisibility
    let generation = outboundGeneration
    let prompt = draftPrompt(instruction, draft: episode.plainDraftText, about: episode.title)
    guard prompt.utf16.count <= 4000 else {
      rewriteError = sessionText("mac_room_replyLimit")
      return false
    }
    func current() -> Bool {
      guard !privacyMasked, store.navigation.sheet == nil, generation == outboundGeneration,
            inbox.receiptVisibility == visibility, let selected = selectedEpisode,
            selected.id == episode.id, selected.status == .pending, selected.primary.owner == owner,
            selected.memberVersions == episode.memberVersions, selected.plainDraftText == episode.plainDraftText,
            (try? connection.check(context, destination: .desk, writing: true)) != nil else { return false }
      return true
    }
    guard current(), !episodeReplyBusy, pendingRedLineApproval == nil, pendingUndo == nil,
          rewriteGeneration == nil else { return false }
    rewriteError = nil
    rewriteGeneration = generation
    Task {
      defer { if rewriteGeneration == generation { rewriteGeneration = nil } }
      guard current() else { return }
      let id = UUID().uuidString.lowercased()
      let body = AskChiefBody(question: prompt, sensitivity: resolvedChiefSensitivity == "l4" ? .l4 : .normal,
                              requestId: id, maxTurns: 4, timeoutMs: 30_000)
      do {
        let result = try await api.send(CoreAPI.askChief(body), timeout: 45)
        guard current() else { return }
        let answer = result.answer.trimmingCharacters(in: .whitespacesAndNewlines)
        guard result.requestId == id, result.stoppedReason == .completed,
              result.blockedReason == nil, !answer.isEmpty else { throw CoreError.badResponse }
        setCustomDraft(answer, for: episode.id, feedback: sessionText("mac_room_revised"))
      } catch {
        guard current() else { return }
        rewriteError = sessionText("mac_room_askUnavailable")
      }
    }
    return true
  }


  public func resetOverlays() {
    dismissPendingRedLineApproval()
    cancelUndo(runCancel: false)
    overlay = DeskOverlay()
    ruleTipDismissed = false
    reproject()
  }

  public func jumpToCanvas(episodeId: String) {
    subView = .canvas
    pulseNodeId = episodeId
    Task { @MainActor [weak self] in
      try? await Task.sleep(nanoseconds: 2_200_000_000)
      if self?.pulseNodeId == episodeId { self?.pulseNodeId = nil }
    }
  }

  func cancelUndo(runCancel: Bool) {
    undoTask?.cancel()
    undoTask = nil
    let cancelFn = undoCancel
    undoCommit = nil
    undoCancel = nil
    pendingUndo = nil
    undoProgress = 1.0
    if runCancel, let cancelFn { Task { @MainActor in await cancelFn() } }
  }

  @discardableResult
  public func cancelOutboundIntent(idempotencyKey: String, reason: String = "owner_undo") async -> Bool {
    let cleanKey = idempotencyKey.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !cleanKey.isEmpty else { return false }
    let payloadData = (try? JSONSerialization.data(withJSONObject: ["reason": reason])) ?? Data("{}".utf8)
    do {
      let (data, _) = try await api.requestData(
        ["api", "intents", cleanKey, "cancel"],
        method: "POST",
        body: payloadData
      )
      if let decoded = try? JSONDecoder().decode(DeskCancelIntentResponse.self, from: data) {
        let state = (decoded.state ?? decoded.intent?.state ?? "").lowercased()
        if !state.isEmpty && !["rejected", "cancelled", "canceled", "abandoned"].contains(state) {
          let msg = "撤回响应状态异常：\(state)"
          errorMessage = msg
          superAgentToast = msg
          return false
        }
      }
      errorMessage = nil
      superAgentToast = "已撤回外发意图"
      reproject()
      return true
    } catch {
      let msg = "撤回外发意图失败：\(error.localizedDescription)"
      errorMessage = msg
      superAgentToast = msg
      return false
    }
  }

  public func handleChiefSSEEvent(eventName: String, dataString: String) {
    inbox?.loadedSuperAgent?.chief.handleProactiveTurnSSE(eventName: eventName, dataString: dataString)
  }

  public func presentOutboundUndoToast(
    idempotencyKey: String,
    text: String,
    duration: TimeInterval = 60,
    onCancel: (@MainActor () async -> Void)? = nil
  ) {
    startUndo(
      text: text,
      isWal: true,
      duration: duration,
      idempotencyKey: idempotencyKey,
      commit: {},
      cancel: {
        if let onCancel {
          await onCancel()
        } else {
          _ = await self.cancelOutboundIntent(idempotencyKey: idempotencyKey)
        }
      }
    )
  }

  func startUndo(
    text: String,
    isWal: Bool,
    duration: TimeInterval = 5,
    idempotencyKey: String? = nil,
    commit: @escaping @MainActor () async -> Void,
    cancel: @escaping @MainActor () async -> Void
  ) {
    cancelUndo(runCancel: false)
    let id = UUID()
    let start = Date()
    pendingUndo = DeskPendingUndo(id: id, text: text, startedAt: start, duration: duration, isWal: isWal, idempotencyKey: idempotencyKey)
    undoProgress = 1.0
    undoCommit = commit
    undoCancel = cancel
    undoTask = Task { @MainActor [weak self] in
      while !Task.isCancelled {
        guard let self, self.pendingUndo?.id == id else { return }
        let elapsed = Date().timeIntervalSince(start)
        let left = max(0, duration - elapsed)
        self.undoProgress = left / duration
        if left <= 0 {
          let fn = self.undoCommit
          self.undoCommit = nil
          self.undoCancel = nil
          self.pendingUndo = nil
          self.undoTask = nil
          if let fn { await fn() }
          return
        }
        try? await Task.sleep(nanoseconds: 80_000_000)
      }
    }
  }
}
