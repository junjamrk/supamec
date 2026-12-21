import Combine
import Foundation
import SupaMecAPI

extension DeskStore {
  func reloadChiefMessages(_ input: ChiefDraft, in context: SessionContext) async {
    guard self === context.desk, input.isCurrent(context), let room = context.navigation.chief else { return }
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
    let requestID = UUID().uuidString.lowercased()
    let answerID = requestID + ":assistant"
    input.thinking = true
    input.progress = nil
    chiefOfflineError = nil
    input.local.append(DeskChiefMessage(id: requestID + ":user", own: true, at: Date(), text: text, ref: nil))
    input.local.append(DeskChiefMessage(id: answerID, own: false, at: Date(), text: "", ref: nil))
    Task {
      defer { input.thinking = false }
      guard input.isCurrent(context), !input.accessDenied else { return }
      do {
        let body = AskChiefBody(question: text, mainConversation: true, requestId: requestID, stream: .bool(true))
        let (result, meter) = try await chiefAnswer(body, input: input, answerID: answerID, in: context)
        guard input.isCurrent(context), !input.accessDenied else { return }
        guard result.requestId == requestID, result.stoppedReason == .completed,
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
      } catch {
        guard input.isCurrent(context) else { return }
        input.progress = nil
        if let index = input.local.firstIndex(where: { $0.id == answerID }) {
          let offline = error as? CoreError == .unavailable
          let message = sessionText(offline ? "macDeskCoreOffline" : "macDeskStreamError")
          chiefOfflineError = message
          input.local[index] = DeskChiefMessage(id: answerID, own: false, at: Date(), text: message,
                                                ref: nil, isOfflineError: offline)
        }
      }
      await reloadChiefMessages(input, in: context)
      guard input.isCurrent(context), !input.accessDenied else { return }
      await context.store.harness.fetchPendingApprovalsFromCore()
      guard input.isCurrent(context) else { return }
      await refreshSuperAgent()
    }
    return true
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

  private func chiefAnswer(_ body: AskChiefBody, input: ChiefDraft, answerID: String,
                           in context: SessionContext) async throws -> (ChiefAskResult, String?) {
    switch try await api.eventsOrJSON(CoreAPI.askChief(body), timeout: 120) {
    case .json(let data):
      let result = try CoreJSON.decode(ChiefAskResult.self, from: data)
      let meter = result.meter
      return (result, sessionText("macDeskMeter", [
        "cached": String(meter.cachedInputTokens), "total": String(meter.inputTokens),
        "turns": String(meter.turns), "time": String(format: "%.1fs", meter.elapsedMs / 1000),
      ]))
    case .events(let events):
      for try await event in events {
        guard input.isCurrent(context), !input.accessDenied else { throw CancellationError() }
        let chunk = try ChiefAskEvent.decode(name: event.name ?? "", data: Data(event.data.utf8))
        switch chunk {
        case .textDelta(let delta):
          if let index = input.local.firstIndex(where: { $0.id == answerID }) {
            input.local[index].text += delta.delta
          }
        case .toolCall(let tool):
          input.progress = (answerID, sessionText("macDeskTools", ["names": tool.call.name]))
        case .done(let done):
          guard let result = done.result else { throw CoreError.badResponse }
          return (result, nil)
        case .error:
          throw CoreError.badResponse
        case .undocumented("chief.proactive_turn", _):
          handleChiefSSEEvent(eventName: "chief.proactive_turn", dataString: event.data)
        default: break
        }
      }
      throw CoreError.badResponse
    }
  }
}
