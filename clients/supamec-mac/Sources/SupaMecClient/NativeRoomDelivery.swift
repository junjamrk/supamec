import Foundation
import SupaMecAPI

enum NativeRoomRedLine: String {
  case firstContact = "first_contact"
  case commitment
  case sensitive = "sensitive_disclosure"
  case group = "large_audience"
  case everyone = "mention_all"
  case external = "external_members"
  case business = "business_write"
  case repository = "git_push_or_mr"

  var label: String {
    switch self {
    case .firstContact: return sessionText("delivery_first")
    case .commitment: return sessionText("delivery_commitment")
    case .sensitive: return sessionText("delivery_sensitive")
    case .group: return sessionText("delivery_group")
    case .everyone: return sessionText("delivery_all")
    case .external: return sessionText("delivery_external")
    case .business: return sessionText("mac_room_business")
    case .repository: return sessionText("mac_room_repository")
    }
  }
}

extension CoreClient {
  /// Prepares or decides a reply. A reply held back by another task says so instead of "something changed".
  func reply<R>(_ request: CoreRequest<R>) async throws -> R {
    do { return try await send(request, serverMessages: true) }
    catch CoreError.server(let status, _, let code) {
      throw code == "held_by_task" ? NativeRoomFailure.message("conv_held") : CoreError.badStatus(status)
    }
  }
}

/// "Asking first, because …" for a reply that waits for the owner, or nothing when the level alone explains it.
func askExplanation(_ card: SessionDelivery) -> String? {
  let reasons = (card.reasons ?? []).filter { $0.undocumentedValue == nil }.map { sessionText("ask_" + $0.rawValue) }
  guard !reasons.isEmpty else { return nil }
  return sessionText("ask_because", ["reasons": reasons.joined(separator: L10n.isEnglish ? ", " : "、")])
}

extension NativeRoomModel {
  private func decide(_ card: SessionDelivery, _ decision: DecideDeliveryBody.Decision,
                      acknowledged: Bool = false) async throws -> SessionDelivery {
    try checkCurrent()
    guard card.state == .draft, card.version > 0, !card.id.isEmpty else {
      throw NativeRoomFailure.message("delivery_changed")
    }
    let body = DecideDeliveryBody(decision: decision, version: card.version,
                                  acknowledgedRedLines: decision == .approve ? acknowledged : nil,
                                  continuousMs: decision == .visible ? visibility.continuousMs : nil)
    let result = try await context.client.reply(
      CoreAPI.decideDelivery(sessionId: identity.id, deliveryId: card.id, body))
    try checkCurrent()
    guard result.id == card.id, result.version == card.version,
          result.channel == card.channel, result.messageId == card.messageId else {
      throw CoreError.badResponse
    }
    return result
  }

  private func validateReply(_ original: SessionDelivery?, source: NativeRoomDraft?,
                             replyRevision: String) async throws {
    guard canSend, try await readOutboundState() else { throw NativeRoomFailure.message("conv_blocked") }
    let latest = try await context.client.send(CoreAPI.getSession(sessionId: identity.id))
    try checkCurrent()
    guard let session, latest.session == session, latest.delivery == original,
          latest.replyRevision == replyRevision, original?.undo == nil,
          original?.messageId == nil || original?.messageId == latest.messages.last?.id,
          source == nil || source == draft, canSend else {
      throw NativeRoomFailure.message("delivery_changed")
    }
  }

  private func taskReply(_ source: NativeRoomDraft) -> EpisodeReply? {
    guard case .episode = source.origin, source == draft, let episode, let session,
          canSend, detail?.delivery == nil, context.desk.errorMessage == nil else { return nil }
    return context.desk.episodeReply(for: episode, room: session, text: draftText(source))
  }

  /// The web's `desk_action_unavailable`: a task whose reply has no route to this conversation.
  func sendUnavailable(_ source: NativeRoomDraft) -> Bool {
    guard case .episode = source.origin else { return false }
    guard let episode, let session, source == draft else { return true }
    return context.desk.episodeReply(for: episode, room: session, text: draftText(source)) == nil
  }

  func prepare(_ content: String, source: NativeRoomDraft? = nil, suggestion: SessionDelivery? = nil) {
    let text = content.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !text.isEmpty, text.utf16.count <= 4000 else {
      notice = NativeRoomNotice(text.isEmpty ? "conv_empty_text" : "mac_room_replyLimit")
      return
    }
    let original = detail?.delivery
    guard let detail, let revision = detail.replyRevision, review == nil, handoff == nil,
          suggestion == nil || suggestion == original,
          source != nil || suggestion != nil || original == nil else {
      notice = NativeRoomNotice("delivery_changed")
      return
    }
    if let source, case .episode = source.origin {
      guard let reply = taskReply(source), reply.text.utf8.elementsEqual(text.utf8) else {
        notice = NativeRoomNotice("conv_blocked")
        return
      }
      let head = EpisodeReply.Head(revision: revision, last: detail.messages.last)
      perform("mac_room_prepareFailed") { [self] in
        let approval = try await context.desk.prepareEpisodeReply(reply, expected: head) {
          current && taskReply(source) == reply
        }
        try checkCurrent()
        review = NativeRoomReview(draft: approval.draft, original: nil, source: source,
                                  replyRevision: revision, episodeApproval: approval)
      }
      return
    }
    perform("mac_room_prepareFailed") { [self] in
      try await validateReply(original, source: source, replyRevision: revision)
      let prepared: SessionDelivery
      if let original, original.text == text {
        prepared = original
      } else {
        let body = PrepareDeliveryBody(requestId: UUID().uuidString, text: text, replyRevision: revision)
        prepared = try await context.client.reply(CoreAPI.prepareDelivery(sessionId: identity.id, body))
        try checkCurrent()
        guard prepared.id != original?.id, prepared.channel == nil, prepared.messageId == nil else {
          throw CoreError.badResponse
        }
      }
      guard prepared.state == .draft, prepared.version > 0, !prepared.id.isEmpty,
            prepared.undo == nil, prepared.level != .observe, prepared.level.undocumentedValue == nil,
            !prepared.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
        throw NativeRoomFailure.message("delivery_changed")
      }
      review = NativeRoomReview(draft: prepared, original: original, source: source, replyRevision: revision)
    }
  }

  func cancelReview(_ item: NativeRoomReview) {
    guard review == item, current, !busy else { return }
    review = nil
    if item.prepared {
      perform("mac_room_discardFailed") { [self] in
        if let pending = item.episodeApproval, let source = item.source {
          _ = try await context.desk.decideEpisodeReply(pending, approve: false, acknowledged: false) {
            current && taskReply(source) == pending.source
          }
          return
        }
        let result = try await decide(item.draft, .reject)
        guard result.state == .denied else { throw NativeRoomFailure.message("delivery_changed") }
      }
    }
  }

  func approve(_ item: NativeRoomReview, acknowledged: Bool) {
    guard review == item, item.draft.redLines.isEmpty || acknowledged,
          item.draft.redLines.allSatisfy({ NativeRoomRedLine(rawValue: $0) != nil }) else {
      notice = NativeRoomNotice("delivery_check")
      return
    }
    perform("delivery_unknown") { [self] in
      do {
        if let source = item.source, case .episode = source.origin {
          guard let pending = item.episodeApproval, pending.draft == item.draft,
                taskReply(source) == pending.source else { throw NativeRoomFailure.message("delivery_changed") }
          interruptedAction = NativeRoomNotice("delivery_unknown")
          let result = try await context.desk.decideEpisodeReply(pending, approve: true, acknowledged: acknowledged) {
            current && review == item && taskReply(source) == pending.source
          }
          try checkCurrent()
          guard result.taskReceipt != nil else { throw NativeRoomFailure.message(result.taskStatusKey) }
        } else {
          try await validateReply(item.original, source: item.source, replyRevision: item.replyRevision)
          guard review == item else { throw NativeRoomFailure.message("delivery_changed") }
          interruptedAction = NativeRoomNotice("delivery_unknown")
          let result = try await decide(item.draft, .approve, acknowledged: acknowledged)
          guard result.state == .confirmed, result.evidence == "read_back" else {
            throw NativeRoomFailure.message(result.state == .denied ? "conv_blocked" : "delivery_unknown")
          }
        }
        interruptedAction = nil
        review = nil
        resetEditor()
        reply = ""
        notice = NativeRoomNotice("mac_room_delivered", warning: false)
      } catch {
        try checkCurrent()
        review = nil
        if case NativeRoomFailure.message(let key) = error {
          notice = NativeRoomNotice(key)
        } else if error as? CoreError == .badStatus(409) {
          notice = NativeRoomNotice("delivery_changed")
        } else {
          notice = NativeRoomNotice("delivery_unknown")
        }
      }
      interruptedAction = nil
      try await refresh()
    }
  }

  func dismiss(_ card: SessionDelivery, pause: Bool = false, askFirst: Bool = false) {
    guard detail?.delivery == card, review == nil, !pause || card.channel == .suggest else {
      notice = NativeRoomNotice("delivery_changed")
      return
    }
    perform("mac_room_discardFailed") { [self] in
      interruptedAction = NativeRoomNotice("mac_room_discardFailed")
      let result = try await decide(card, pause ? .pauseSuggestions : .reject)
      guard result.state == .denied else { throw NativeRoomFailure.message("delivery_changed") }
      resetEditor()
      updateCard(result)
      interruptedAction = nil
      notice = NativeRoomNotice(pause ? "mac_room_suggestionsPaused" : "mac_room_dismissed", warning: false)
      if askFirst {
        do {
          interruptedAction = NativeRoomNotice("mac_room_askFailed")
          let change = CoreAPI.patchSession(sessionId: identity.id, SessionPatch(level: .ask))
          let updated = try await context.client.send(change).session
          try checkCurrent()
          guard NativeRoomIdentity(context, updated) == identity, updated.level == .ask else {
            throw CoreError.identityChanged
          }
          notice = NativeRoomNotice("mac_room_askFirst", warning: false)
        } catch {
          try checkCurrent()
          notice = NativeRoomNotice("mac_room_askFailed")
        }
      }
      interruptedAction = nil
      try await refresh()
    }
  }

  func pauseUndo() {
    visibility.deferPulse()
    guard pulse != nil || !undoPaused else { return }
    pulse?.cancel()
    pulse = nil
    undoPaused = true
  }

  private func visibleForUndo(_ card: SessionDelivery) -> Bool {
    guard current, !busy, review == nil, handoff == nil, canSend, session?.muted == false,
          detail?.delivery == card, card.channel == .needs, card.level == .autoUndo,
          card.state == .draft, card.redLines.isEmpty, let undo = card.undo,
          undo.phase == .waiting || undo.phase == .counting,
          undo.remainingMs > 0, undo.visibleMs >= 0,
          let message = detail?.messages.last, !message.isSelf,
          message.id == card.messageId else { return false }
    return visibility.undoVisible(for: card)
  }

  func tickUndo() {
    guard let card = detail?.delivery, visibleForUndo(card) else {
      pauseUndo()
      return
    }
    guard visibility.pulseDue(), pulse == nil else { return }
    pulse = Task {
      defer { if !Task.isCancelled { pulse = nil } }
      do {
        guard visibleForUndo(card) else { pauseUndo(); return }
        guard try await readOutboundState() else { blockOutbound("conv_blocked"); return }
        guard visibleForUndo(card) else { pauseUndo(); return }
        let next = try await decide(card, .visible)
        guard visibleForUndo(card) else { pauseUndo(); return }
        if next.state != .draft || next.undo?.phase == .closed {
          perform("tree_failed") { [self] in
            if next.state == .confirmed && next.evidence == "read_back" {
              notice = NativeRoomNotice("mac_room_delivered", warning: false)
            } else {
              notice = NativeRoomNotice(next.state == .denied ? "conv_blocked" : "delivery_unknown")
            }
            updateCard(next)
            try await refresh()
          }
          return
        }
        guard let undo = next.undo, next.level == .autoUndo, next.text == card.text, next.redLines.isEmpty,
              undo.phase.undocumentedValue == nil, undo.remainingMs >= 0, undo.visibleMs >= 0 else {
          throw CoreError.badResponse
        }
        updateCard(next)
        undoPaused = undo.phase != .counting
      } catch {
        guard !Task.isCancelled, current else { return }
        if let core = error as? CoreError, !core.temporary {
          blockOutbound("delivery_changed")
        } else {
          // 自动发送仍按真实时间走，一次上报失败不等于计时暂停，不能这么说。
          pauseUndo()
        }
      }
    }
  }
}
