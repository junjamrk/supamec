import AppKit
import Combine
import CryptoKit
import Foundation
import SwiftUI

extension DeskStore {
  func startApproveBuffer(for ep: DeskEpisode) {
    guard !overlay.frozen, ep.status == .pending, ep.staleReason == nil else { return }
    startUndo(text: "准备登记 WAL（\(ep.person)）", isWal: true, commit: { [weak self] in
      guard let self else { return }
      await self.submitOutbound(for: ep)
    }, cancel: {})
  }

  public func dismissPendingRedLineApproval() {
    pendingRedLineApproval = nil
  }

  public func confirmPendingRedLineApproval() async {
    guard let pending = pendingRedLineApproval else { return }
    guard !overlay.frozen, overlay.staleReasons[pending.episodeId] == nil else { return }
    let approvePayload: [String: Any] = [
      "draftRevision": pending.draftRevision,
      "knowledgeRevisions": pending.knowledgeRevisions,
      "audience": pending.audience,
      "grantVersion": pending.grantVersion,
      "expectedContextRev": pending.expectedContextRev,
      "acknowledgedRedLines": true,
    ]
    guard let aBody = try? JSONSerialization.data(withJSONObject: approvePayload) else {
      let msg = "外发签发失败：无法序列化红线确认请求。"
      errorMessage = msg
      superAgentToast = msg
      return
    }
    do {
      let outcome: DeskApproveResponse = try await api.request(["api", "intents", pending.idempotencyKey, "approve"], body: aBody)
      pendingRedLineApproval = nil
      guard let proof = outcome.confirmedReceipt else {
        superAgentToast = outcome.statusMessage
        reproject()
        return
      }
      let receipt = DeskWalReceipt(
        id: proof,
        idempotencyKey: pending.idempotencyKey,
        episodeId: pending.episodeId,
        targetLabel: pending.targetLabel,
        text: pending.text,
        recordedAt: Date(),
        sendMode: pending.sendMode,
        intentId: pending.idempotencyKey
      )
      overlay.walReceipts.insert(receipt, at: 0)
      shieldOpen = true
      errorMessage = nil
      superAgentToast = "已确认红线并完成签发"
      reproject()
    } catch CoreReadError.badStatus(409) {
      pendingRedLineApproval = nil
      let msg = "Core OutboundGate 返回 409 stale_approval：该会话有新消息到达，旧草稿已被服务端拦截，请刷新后重新核对。"
      overlay.staleReasons[pending.episodeId] = msg
      errorMessage = msg
      superAgentToast = "签发被拦截（409 stale_approval）"
      reproject()
    } catch {
      let msg = "红线确认签发失败：\(error.localizedDescription)"
      errorMessage = msg
      superAgentToast = msg
    }
  }

  func submitOutbound(for ep: DeskEpisode) async {
    let epId = ep.id
    guard !overlay.frozen, overlay.staleReasons[epId] == nil else { return }

    // Govern Core outbound strictly by Core API readiness (/api/health).
    if !coreApiReady {
      do {
        let health: DeskHealthResponse = try await api.request(["api", "health"])
        guard health.ok else {
          let msg = "外发失败：本机 Core 健康检查未通过。"
          errorMessage = msg
          superAgentToast = msg
          reproject()
          return
        }
        coreApiReady = true
        syncCoreToSuperAgent()
      } catch {
        let msg = "外发失败：本机 Core 未就绪（\(error.localizedDescription)）。"
        errorMessage = msg
        superAgentToast = msg
        reproject()
        return
      }
    }

    let text = ep.plainDraftText
    let boundRev = overlay.contextRevs[epId] ?? 1
    let grantVersion = "supamec-mac-v2"
    let meta = DeskProjection.outboundMetadata(for: ep, proposal: lastProposals[ep.primary.id])
    let draftPayload: [String: Any] = [
      "project": ep.project.isEmpty ? "default" : ep.project,
      "sourceRef": ep.primary.id,
      "target": meta.targetRef,
      "targetKind": meta.targetKind,
      "op": meta.op,
      "knowledgeRevisions": meta.knowledgeRevisions,
      "audience": meta.audience,
      "grantVersion": grantVersion,
      "provenance": meta.provenance,
      "ownerHasSentToTarget": meta.ownerHasSentToTarget,
      "ownerHasPostedInTarget": meta.ownerHasPostedInTarget,
      "actionKind": "message",
      "contextScopeKey": meta.targetRef,
      "contextRev": boundRev,
    ]

    guard let body = try? JSONSerialization.data(withJSONObject: draftPayload) else {
      let msg = "外发失败：无法序列化草稿请求。"
      errorMessage = msg
      superAgentToast = msg
      reproject()
      return
    }

    do {
      let draft: DeskDraftResponse = try await api.request(["api", "drafts"], body: body, acceptCreated: true)
      if let drift = draft.resolvedDriftWarning {
        overlay.driftWarnings[epId] = drift
      }
      guard let recordedKey = draft.intent?.idempotencyKey ?? draft.idempotencyKey, !recordedKey.isEmpty else {
        let msg = "外发失败：Core /api/drafts 未返回有效 idempotencyKey。"
        errorMessage = msg
        superAgentToast = msg
        reproject()
        return
      }

      let draftRevision = draft.intent?.draftRevision ?? 1
      let resolvedSendMode = draft.transportPlan?.effectiveSendMode ?? draft.intent?.sendMode ?? draft.sendMode ?? "default"
      let redLines = draft.redLines ?? draft.intent?.redLines ?? []
      if !redLines.isEmpty {
        pendingRedLineApproval = DeskPendingRedLineApproval(
          episodeId: epId,
          idempotencyKey: recordedKey,
          draftRevision: draftRevision,
          knowledgeRevisions: meta.knowledgeRevisions,
          audience: meta.audience,
          grantVersion: grantVersion,
          expectedContextRev: boundRev,
          targetLabel: ep.targetLabel,
          text: text,
          redLines: redLines,
          sendMode: resolvedSendMode
        )
        errorMessage = nil
        superAgentToast = "触发外发红线（\(redLines.map(\.code).joined(separator: "、"))），需本人二次确认后才能签发"
        reproject()
        return
      }

      if resolvedSendMode == "auto-60s" || resolvedSendMode == "auto_60s" || resolvedSendMode == "auto" {
        let windowSec = TimeInterval(draft.transportPlan?.undoWindowSec ?? 60)
        presentOutboundUndoToast(
          idempotencyKey: recordedKey,
          text: "Auto-60s 外发倒计时（\(ep.person)）",
          duration: windowSec
        )
        superAgentToast = "已进入 Auto-60s 撤回缓冲窗口，可见后开始计时"
        reproject()
        return
      }

      let approvePayload: [String: Any] = [
        "draftRevision": draftRevision,
        "knowledgeRevisions": meta.knowledgeRevisions,
        "audience": meta.audience,
        "grantVersion": grantVersion,
        "expectedContextRev": boundRev,
        "acknowledgedRedLines": false,
      ]
      guard let aBody = try? JSONSerialization.data(withJSONObject: approvePayload) else {
        let msg = "外发失败：无法序列化签发请求。"
        errorMessage = msg
        superAgentToast = msg
        reproject()
        return
      }

      let outcome: DeskApproveResponse = try await api.request(["api", "intents", recordedKey, "approve"], body: aBody)
      pendingRedLineApproval = nil
      guard let proof = outcome.confirmedReceipt else {
        superAgentToast = outcome.statusMessage
        reproject()
        return
      }
      let receipt = DeskWalReceipt(
        id: proof,
        idempotencyKey: recordedKey,
        episodeId: epId,
        targetLabel: ep.targetLabel,
        text: text,
        recordedAt: Date(),
        sendMode: resolvedSendMode,
        intentId: recordedKey
      )
      overlay.walReceipts.insert(receipt, at: 0)
      shieldOpen = true
      errorMessage = nil
      superAgentToast = "已通过 Core OutboundGate 签发"
      reproject()
    } catch CoreReadError.badStatus(409) {
      let msg = "Core OutboundGate 返回 409 stale_approval：该会话有新消息到达，旧草稿已被服务端拦截，请刷新后重新核对。"
      overlay.staleReasons[epId] = msg
      errorMessage = msg
      superAgentToast = "签发被拦截（409 stale_approval）"
      reproject()
    } catch {
      let msg = "外发签发失败：\(error.localizedDescription)"
      errorMessage = msg
      superAgentToast = msg
      reproject()
    }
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
    overlay.customDrafts[episodeId] = replaced
    overlay.driftWarnings.removeValue(forKey: episodeId)
    overlay.feedback[episodeId] = "已按本人确认替换为最新拍板口径（\(drift.newValue)）"
    superAgentToast = "已替换为新口径，请核对后签发"
    reproject()
  }

  public func setDriftWarning(_ warning: OutboundDriftWarning?, for episodeId: String) {
    if let warning {
      overlay.driftWarnings[episodeId] = warning
    } else {
      overlay.driftWarnings.removeValue(forKey: episodeId)
    }
    reproject()
  }

  func reopenWal(for episodeId: String) {
    overlay.walReceipts.removeAll { $0.episodeId == episodeId }
    reproject()
  }

  func toggleReadIssue(_ slot: Int64) {
    if overlay.readIssues.contains(slot) { overlay.readIssues.remove(slot) }
    else { overlay.readIssues.insert(slot) }
    objectWillChange.send()
  }

  func deferToEvening(_ ep: DeskEpisode) async {
    if !overlay.deferredToEvening.contains(ep.title) { overlay.deferredToEvening.append(ep.title) }
    await applyCoreSnooze(ep, choice: .tomorrow, label: "收进晚报并推迟至明早")
  }

  func applyCoreSnooze(_ ep: DeskEpisode, choice: LedgerChoice, label: String) async {
    do {
      for m in ep.members where m.actionVersion != nil && ["pending_me", "waiting_other"].contains(m.state) {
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
    } catch {
      errorMessage = "推迟失败：\(error.localizedDescription)"
    }
  }

  func applyCoreAction(_ ep: DeskEpisode, choice: LedgerChoice) async {
    do {
      for m in ep.members where m.actionVersion != nil {
        let body = try choice.payload(version: m.actionVersion!)
        let _: LedgerItem = try await api.request(["api", "obligations", m.id, "actions"], body: body)
      }
      await refresh()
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
      } catch CoreReadError.missing {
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
  public func sendFunnelFeedback(candidateId: String, action: String) async -> Bool {
    let cleanId = candidateId.trimmingCharacters(in: .whitespacesAndNewlines)
    let cleanAction = action.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !cleanId.isEmpty, !cleanAction.isEmpty else { return false }
    guard let body = try? JSONSerialization.data(withJSONObject: ["action": cleanAction]) else { return false }
    do {
      _ = try await api.requestData(["api", "funnel", cleanId, "feedback"], method: "POST", body: body)
      superAgentToast = "已记录漏斗反馈（\(cleanAction)）"
      await refreshSuperAgent()
      return true
    } catch {
      errorMessage = "漏斗反馈失败：\(error.localizedDescription)"
      superAgentToast = errorMessage
      return false
    }
  }

  @discardableResult
  public func sendDeskFeedback(
    action: String,
    ref: String? = nil,
    scopeKey: String? = nil,
    dwellMs: Int? = nil,
    ruleId: String? = nil
  ) async -> Bool {
    var payload: [String: Any] = ["action": action]
    if let ref, !ref.isEmpty { payload["ref"] = ref }
    if let scopeKey, !scopeKey.isEmpty { payload["scopeKey"] = scopeKey }
    if let dwellMs { payload["dwellMs"] = max(0, dwellMs) }
    if let ruleId, !ruleId.isEmpty { payload["ruleId"] = ruleId }
    guard let body = try? JSONSerialization.data(withJSONObject: payload) else { return false }
    do {
      _ = try await api.requestData(["api", "desk", "feedback"], method: "POST", body: body)
      return true
    } catch {
      return false
    }
  }

  func rewriteDraftViaChief(episode: DeskEpisode, instruction: String) async {
    let cleanInstr = instruction.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !cleanInstr.isEmpty else { return }
    guard await ensureCoreApiReady() else {
      errorMessage = "Core API 离线：无法调用幕僚改稿，请检查本机 Core 服务。"
      superAgentToast = errorMessage
      return
    }
    let prompt = """
    请按以下要求改写我发给「\(episode.person)」的回复草稿，仅输出改写后的纯文本正文（不要解释）：
    要求：\(cleanInstr)
    原文：
    \(episode.plainDraftText)
    """
    let payload: [String: Any] = [
      "question": prompt,
      "sensitivity": resolvedChiefSensitivity,
      "requestId": UUID().uuidString.lowercased(),
      "sessionId": chiefSessionId,
      "maxTurns": 4,
      "timeoutMs": 30_000,
    ]
    guard let reqBody = try? JSONSerialization.data(withJSONObject: payload) else { return }
    do {
      let res: SuperAgentChiefAnswer = try await api.request(["api", "chief", "ask"], body: reqBody, timeout: 45)
      let rewritten = res.answer.trimmingCharacters(in: .whitespacesAndNewlines)
      guard !rewritten.isEmpty else {
        superAgentToast = "幕僚未返回改写正文"
        return
      }
      setCustomDraft(rewritten, for: episode.id, feedback: "已按「\(cleanInstr)」由 Core 幕僚改稿（已上报偏好学习信号）")
      let signalBody = try? JSONSerialization.data(withJSONObject: [
        "kind": "draft_rewrite",
        "episodeId": episode.id,
        "instruction": cleanInstr,
      ])
      if let signalBody {
        _ = try? await api.requestData(["api", "learnings"], method: "POST", body: signalBody)
      }
    } catch {
      errorMessage = "幕僚改稿失败（Core 不可达或出错）：\(error.localizedDescription)"
      superAgentToast = errorMessage
    }
  }


  public func resetOverlays() {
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
    let cleanName = eventName.trimmingCharacters(in: .whitespacesAndNewlines)
    guard let rawData = dataString.data(using: .utf8),
          let obj = try? JSONSerialization.jsonObject(with: rawData) as? [String: Any] else {
      return
    }
    let payload = (obj["payload"] as? [String: Any]) ?? obj
    let effectiveEvent = (obj["event"] as? String) ?? (obj["type"] as? String) ?? cleanName
    guard effectiveEvent == "chief.proactive_turn" else { return }

    let text = ((payload["text"] as? String)
      ?? (payload["message"] as? String)
      ?? (payload["answer"] as? String)
      ?? (payload["summary"] as? String)
      ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
    guard !text.isEmpty else { return }

    let ref = (payload["ref"] as? String)
      ?? (payload["episodeId"] as? String)
      ?? (payload["episode_id"] as? String)
      ?? (payload["stream"] as? String)
      ?? "chief.proactive_turn"
    let msgId = (payload["turnId"] as? String)
      ?? (payload["turn_id"] as? String)
      ?? (obj["id"] as? String)
      ?? "cpt_\(UUID().uuidString.prefix(8).lowercased())"

    if !overlay.chiefMessages.contains(where: { $0.id == msgId }) {
      overlay.chiefMessages.append(DeskChiefMessage(
        id: msgId,
        own: false,
        at: Date(),
        text: text,
        ref: ref
      ))
      chiefUnread = true
      superAgentToast = "Chief 主动提醒：\(String(text.prefix(40)))"
      objectWillChange.send()
    }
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
