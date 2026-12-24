import Combine
import Foundation
import SupaMecAPI

@MainActor
private var activeChiefTurns: [ObjectIdentifier: (token: UUID, task: Task<Void, Never>)] = [:]

extension DeskStore {
  func cancelActiveChiefTurn(for input: ChiefDraft? = nil) {
    if let existing = activeChiefTurns.removeValue(forKey: ObjectIdentifier(self)) {
      existing.task.cancel()
    }
    let target = input ?? inbox?.loadedSuperAgent?.navigation.activeDraft
    if let target {
      target.thinking = false
      target.activeToolCalls = []
      target.selfCheckAttempt = 0
    }
  }

  func reloadChiefMessages(_ input: ChiefDraft, in context: SessionContext) async {
    guard self === context.desk, input.isCurrent(context), let room = context.navigation.chief else {
      cancelActiveChiefTurn(for: input)
      return
    }
    let request = UUID()
    input.historyRequest = request
    do {
      let detail = try await api.send(CoreAPI.getSession(sessionId: room.id))
      guard input.isCurrent(context), input.historyRequest == request else { return }
      let rows = detail.messages
      let ids = Set(rows.map(\.id))
      guard input.matches(context, session: detail.session), detail.session.specId == room.specId,
            ids.count == rows.count, rows.count.isMultiple(of: 2) else { throw CoreError.identityChanged }
      for i in stride(from: 0, to: rows.count, by: 2) {
        let question = rows[i], answer = rows[i + 1]
        guard question.stream == room.id, answer.stream == room.id,
              question.isSelf, question.author == room.owner, !answer.isSelf,
              answer.author == (room.specId ?? room.id),
              question.id.hasSuffix(":user"), question.id != ":user",
              answer.id == question.id.dropLast(5) + ":assistant" else { throw CoreError.identityChanged }
      }
      let history = rows.map {
        DeskChiefMessage(id: $0.id, own: $0.isSelf, at: Date(timeIntervalSince1970: Double($0.at) / 1000),
                         text: $0.text, ref: $0.reference, verificationBadge: $0.verificationBadge,
                         slowSourceLabel: $0.slowSourceLabel)
      }
      if input.local.contains(where: { ids.contains($0.id) }) {
        input.local.removeAll { ids.contains($0.id) }
        chiefOfflineError = nil
      }
      if input.history != history { input.history = history }
      input.loadFailure = nil
    } catch {
      guard input.isCurrent(context), input.historyRequest == request else { return }
      switch error as? CoreError {
      case .identityChanged, .forbidden, .chatAccess, .missing:
        cancelActiveChiefTurn(for: input)
        input.history = []
        input.local = []
        input.progress = nil
        input.text = ""
        input.loadFailure = .identityChanged
      default:
        if !input.accessDenied { input.loadFailure = .unavailable }
      }
    }
  }

  func sendChiefMessage(_ text: String, input: ChiefDraft, in context: SessionContext) -> Bool {
    guard self === context.desk, !text.isEmpty, text.utf16.count <= 4000, !input.thinking, !input.accessDenied,
          !context.navigation.failed, context.navigation.current?.kind == .superagent,
          input.isCurrent(context) else { return false }
    cancelActiveChiefTurn()
    let requestID = UUID().uuidString.lowercased()
    let answerID = requestID + ":assistant"
    let turnToken = UUID()
    input.thinking = true
    input.progress = nil
    input.activeToolCalls = []
    input.heartbeatSeconds = 0
    input.selfCheckAttempt = 0
    chiefOfflineError = nil
    input.local.append(DeskChiefMessage(id: requestID + ":user", own: true, at: Date(), text: text, ref: nil))
    input.local.append(DeskChiefMessage(id: answerID, own: false, at: Date(), text: "", ref: nil))
    let activeFocus = context.navigation.chiefFocus
    let effectiveQuestion = Self.composeFocusedQuestion(text: text, focus: activeFocus)

    let heartbeatTask = Task { @MainActor in
      while !Task.isCancelled && input.thinking {
        try? await Task.sleep(for: .seconds(1))
        if !Task.isCancelled && input.thinking { input.heartbeatSeconds += 1 }
      }
    }
    let storeKey = ObjectIdentifier(self)
    let turnTask = Task { @MainActor [weak self] in
      defer {
        heartbeatTask.cancel()
        if activeChiefTurns[storeKey]?.token == turnToken {
          activeChiefTurns.removeValue(forKey: storeKey)
        }
        input.thinking = false
        input.activeToolCalls = []
        input.selfCheckAttempt = 0
      }
      guard let self, !Task.isCancelled, input.isCurrent(context), !input.accessDenied else { return }
      do {
        // `askChief.spec.body` is `.strict()` and has no `chiefFocus` key — focus is embedded in `question`.
        let askDict: [String: JSONValue] = [
          "question": .string(effectiveQuestion),
          "mainConversation": .bool(true),
          "requestId": .string(requestID),
          "stream": .bool(true),
        ]
        let (result, meter) = try await self.chiefAnswer(
          JSONValue.object(askDict), input: input, answerID: answerID, in: context
        )
        try Task.checkCancellation()
        guard input.isCurrent(context), !input.accessDenied else { return }
        let blocked = result.blockedReason?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        guard result.requestId == requestID,
              blocked.isEmpty,
              result.stoppedReason == .completed,
              !result.answer.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
          throw CoreError.badResponse
        }
        if let index = input.local.firstIndex(where: { $0.id == answerID }) {
          input.local[index] = DeskChiefMessage(
            id: answerID, own: false, at: Date(), text: result.answer, ref: result.citations.first,
            verificationBadge: result.verificationBadge?.rawValue, slowSourceLabel: result.slowSourceLabel
          )
        }
        var notes: [String] = []
        if !result.toolCalls.isEmpty {
          notes.append(sessionText("macDeskTools", ["names": result.toolCalls.map(\.name).joined(separator: " → ")]))
        }
        if let meter { notes.append(meter) }
        if !result.draftKeys.isEmpty {
          notes.append(sessionText("macDeskPendingDrafts", ["n": String(result.draftKeys.count)]))
        }
        input.progress = notes.isEmpty ? nil : (answerID, notes.joined(separator: " · "))
      } catch is CancellationError {
        return
      } catch {
        guard !Task.isCancelled, input.isCurrent(context) else { return }
        input.progress = nil
        if let index = input.local.firstIndex(where: { $0.id == answerID }) {
          let offline = error as? CoreError == .unavailable
          let message = sessionText(offline ? "macDeskCoreOffline" : "macDeskStreamError")
          self.chiefOfflineError = message
          input.local[index] = DeskChiefMessage(id: answerID, own: false, at: Date(), text: message,
                                                ref: nil, isOfflineError: offline)
        }
      }
      guard !Task.isCancelled else { return }
      await self.reloadChiefMessages(input, in: context)
      guard !Task.isCancelled, input.isCurrent(context), !input.accessDenied else { return }
      await context.store.harness.fetchPendingApprovalsFromCore()
      guard !Task.isCancelled, input.isCurrent(context) else { return }
      await self.refreshSuperAgent()
    }
    activeChiefTurns[storeKey] = (turnToken, turnTask)
    return true
  }

  private static func composeFocusedQuestion(text: String, focus: ChiefSurfaceFocusTarget?) -> String {
    guard let focus else { return text }
    let prefix = focus.promptPrefix
    let maxQuestionUnits = 4000
    guard prefix.utf16.count + text.utf16.count > maxQuestionUnits else {
      return prefix + text
    }
    let budget = max(1, maxQuestionUnits - prefix.utf16.count)
    var clipped = ""
    clipped.reserveCapacity(min(text.count, budget))
    var used = 0
    for ch in text {
      let units = String(ch).utf16.count
      if used + units > budget { break }
      clipped.append(ch)
      used += units
    }
    return prefix + clipped
  }

  /// `@assistant …` from the superagent's composer: a new task for that assistant (web data/actions.js dispatch).
  /// Returns the new execution's session id.
  func startAssistantTask(specId: String, prompt: String, in context: SessionContext) async throws -> String {
    let goal = prompt.trimmingCharacters(in: .whitespacesAndNewlines)
    guard self === context.desk, !goal.isEmpty, let owner = context.navigation.chief?.owner, !owner.isEmpty,
          context.navigation.assistants.contains(where: { $0.specId == specId }) else { throw CoreError.identityChanged }
    let title = String(goal.prefix { !$0.isNewline }.prefix(120))
    let run = try await api.send(CoreAPI.createHarnessRun(HarnessCreateRunRequest(owner: owner, title: title, goal: goal)),
                                 serverMessages: true).run
    guard run.owner == owner, !run.runId.isEmpty, context.navigation.chief?.owner == owner else { throw CoreError.identityChanged }
    let body = HarnessAddAgentRequest(specId: specId, source: .ownerUi, prompt: goal, autoStart: true,
                                      requestId: UUID().uuidString)
    let result = try await api.send(CoreAPI.spawnHarnessAgent(runId: run.runId, body), timeout: 90, serverMessages: true)
    guard let spawned = result.session ?? result.sessions.first, !spawned.sessionId.isEmpty,
          spawned.agentSpecId == specId, spawned.runId == run.runId else { throw CoreError.badResponse }
    return spawned.sessionId
  }

  private func chiefAnswer(_ body: JSONValue, input: ChiefDraft, answerID: String,
                           in context: SessionContext) async throws -> (ChiefAskResult, String?) {
    let endpoint = CoreRequest<ChiefAskResult>(method: .post, path: ["api", "chief", "ask"], body: body)
    switch try await api.eventsOrJSON(endpoint, timeout: 120) {
    case .json(let data):
      let result = try CoreJSON.decode(ChiefAskResult.self, from: data)
      return (result, Self.formatMeter(result.meter))
    case .events(let events):
      for try await event in events {
        try Task.checkCancellation()
        guard input.isCurrent(context), !input.accessDenied else { throw CancellationError() }
        let eventData = Data(event.data.utf8)
        let rawObj = try? CoreJSON.decode(JSONValue.self, from: eventData)
        let rawKind = rawObj?["type"]?.stringValue ?? event.name ?? ""

        if rawKind == "heartbeat", case .number(let ms) = rawObj?["elapsedMs"] {
          input.heartbeatSeconds = max(1, Int((ms / 1000).rounded()))
        } else if rawKind == "self_check_retry", case .number(let att) = rawObj?["attempt"] {
          input.selfCheckAttempt = Int(att)
        } else if rawKind == "tool_call" || rawKind == "tool_start" {
          let callObj = rawObj?["call"] ?? rawObj
          let cid = callObj?["callId"]?.stringValue ?? callObj?["id"]?.stringValue ?? "tc-\(input.activeToolCalls.count + 1)"
          let name = callObj?["name"]?.stringValue ?? callObj?["toolName"]?.stringValue ?? "tool"
          let rawArgs = callObj?["argumentsJson"]?.stringValue ?? callObj?["inputPreview"]?.stringValue ?? ""
          let preview = Self.compactToolPreview(rawArgs)
          if let idx = input.activeToolCalls.firstIndex(where: { $0.id == cid }) {
            input.activeToolCalls[idx].name = name
            if !preview.isEmpty { input.activeToolCalls[idx].preview = preview }
          } else {
            input.activeToolCalls.append(
              ChiefStreamingToolCard(id: cid, name: name, preview: preview, status: .running, startedAt: Date())
            )
          }
          captureLiveAppPreview(from: callObj, into: input)
          if !rawArgs.isEmpty, let parsedArgs = try? CoreJSON.decode(JSONValue.self, from: Data(rawArgs.utf8)) {
            captureLiveAppPreview(from: parsedArgs, into: input)
          }
        } else if rawKind == "tool_result" || rawKind == "tool_end" {
          let cid = rawObj?["callId"]?.stringValue ?? ""
          let name = rawObj?["name"]?.stringValue ?? rawObj?["toolName"]?.stringValue ?? "tool"
          let isFailed: Bool = {
            if case .bool(true) = rawObj?["isError"] { return true }
            if case .bool(false) = rawObj?["ok"] { return true }
            return false
          }()
          let outputRaw = rawObj?["output"]?.stringValue ?? ""
          let outPreview = Self.compactToolPreview(outputRaw)

          let matchIndex = input.activeToolCalls.firstIndex(where: { !cid.isEmpty && $0.id == cid })
            ?? input.activeToolCalls.lastIndex(where: { $0.status == .running && $0.name == name })
            ?? input.activeToolCalls.firstIndex(where: { $0.name == name })

          if let idx = matchIndex {
            input.activeToolCalls[idx].status = isFailed ? .failed : .done
            if case .number(let ms) = rawObj?["durationMs"] ?? rawObj?["elapsedMs"] {
              input.activeToolCalls[idx].durationMs = max(0, Int(ms.rounded()))
            } else {
              let elapsed = Int((Date().timeIntervalSince(input.activeToolCalls[idx].startedAt) * 1000).rounded())
              input.activeToolCalls[idx].durationMs = max(0, elapsed)
            }
            if !outPreview.isEmpty {
              let existing = input.activeToolCalls[idx].preview
              input.activeToolCalls[idx].preview = existing.isEmpty
                ? outPreview
                : Self.compactToolPreview(existing + " → " + outPreview)
            }
          } else {
            input.activeToolCalls.append(
              ChiefStreamingToolCard(
                id: cid.isEmpty ? "tc-\(input.activeToolCalls.count + 1)" : cid,
                name: name,
                preview: outPreview,
                status: isFailed ? .failed : .done,
                durationMs: 0
              )
            )
          }
          captureLiveAppPreview(from: rawObj?["result"] ?? rawObj, into: input)
          if !outputRaw.isEmpty, let parsedOut = try? CoreJSON.decode(JSONValue.self, from: Data(outputRaw.utf8)) {
            captureLiveAppPreview(from: parsedOut, into: input)
          }
        } else if rawKind == "app_preview" {
          captureLiveAppPreview(from: rawObj, into: input)
        }

        let eventName = (event.name?.isEmpty == false) ? event.name! : rawKind
        if let chunk = try? ChiefAskEvent.decode(name: eventName, data: eventData) {
          switch chunk {
          case .textDelta(let delta):
            if let index = input.local.firstIndex(where: { $0.id == answerID }) {
              input.local[index].text += delta.delta
            }
          case .toolCall(let tool):
            input.progress = (answerID, sessionText("macDeskTools", ["names": tool.call.name]))
          case .done(let done):
            guard let result = done.result else { throw CoreError.badResponse }
            return (result, Self.formatMeter(result.meter))
          case .error:
            throw CoreError.badResponse
          case .undocumented("chief.proactive_turn", _):
            handleChiefSSEEvent(eventName: "chief.proactive_turn", dataString: event.data)
          default:
            break
          }
        }
      }
      // Truncated SSE stream without terminal `done` event is always an error.
      throw CoreError.badResponse
    }
  }

  private static func formatMeter(_ meter: ChiefAskResult.Meter) -> String {
    sessionText("macDeskMeter", [
      "cached": String(meter.cachedInputTokens),
      "total": String(meter.inputTokens),
      "turns": String(meter.turns),
      "time": String(format: "%.1fs", meter.elapsedMs / 1000),
    ])
  }

  private static func compactToolPreview(_ raw: String) -> String {
    let trimmed = raw
      .replacingOccurrences(of: "\n", with: " ")
      .replacingOccurrences(of: "\r", with: " ")
      .trimmingCharacters(in: .whitespacesAndNewlines)
    guard trimmed != "{}" else { return "" }
    if trimmed.count <= 120 { return trimmed }
    return String(trimmed.prefix(117)) + "…"
  }

  private func captureLiveAppPreview(from raw: JSONValue?, into input: ChiefDraft) {
    let previewObj = raw?["appPreview"] ?? raw
    guard let appId = previewObj?["appId"]?.stringValue, !appId.isEmpty,
          previewObj?["previewHtml"] != nil || previewObj?["tabs"] != nil || raw?["appPreview"] != nil else { return }
    let title = previewObj?["title"]?.stringValue ?? previewObj?["name"]?.stringValue ?? appId
    let summary = previewObj?["summary"]?.stringValue ?? previewObj?["description"]?.stringValue ?? ""
    var tabs: [String] = []
    if case .array(let arr) = previewObj?["tabs"] {
      tabs = arr.compactMap { $0["title"]?.stringValue ?? $0["id"]?.stringValue ?? $0.stringValue }
    }
    let item = ChiefInlineAppPreviewItem(
      appId: appId, sessionId: previewObj?["sessionId"]?.stringValue, title: title, summary: summary, tabs: tabs
    )
    if let idx = input.liveAppPreviews.firstIndex(where: { $0.appId == appId }) {
      input.liveAppPreviews[idx] = item
    } else {
      input.liveAppPreviews.append(item)
    }
  }
}
