import Foundation
import SupaMecAPI

struct NativeRoomAssistant: Hashable {
  let id: String
  let name: String
  let cwd: String

  @MainActor
  static func available(_ context: SessionContext, specs: [AgentSpec], probe: ProbeRuntimesResponse,
                        owner: String) -> [Self] {
    let roster = Set(context.navigation.rows.filter { $0.owner == owner && $0.kind == .assistant }.compactMap(\.specId))
    return specs.compactMap { spec in
      guard spec.owner == owner, spec.enabled == true, spec.deletedAt == nil,
            roster.contains(spec.specId), spec.specId != context.navigation.chief?.specId else { return nil }
      let runtime = probe.runtimes[spec.runtimeId]
      guard runtime?.available != false, runtime != nil || !spec.runtimeId.hasPrefix("acp:") else { return nil }
      return Self(id: spec.specId, name: spec.name, cwd: spec.defaultCwd ?? "")
    }
  }
}

struct NativeRoomBoard {
  struct Run {
    let record: SupaMecAPI.HarnessRun
    let executions: [SupaMecAPI.HarnessSession]
    let tasks: [SupaMecAPI.HarnessTask]

    var active: Bool {
      record.state == .running || record.state == .blocked ||
        executions.contains { $0.state == .running || $0.state == .waiting || $0.state == .blocked }
    }
  }

  var runs: [Run]
  let assistants: [NativeRoomAssistant]
  let probeFailed: Bool
  let approvalsFailed: Bool

  @MainActor
  static func fetch(_ context: SessionContext, tree: SessionRecord) async throws -> Self {
    let data = try await context.client.send(CoreAPI.listHarnessRuns())
    try Task.checkCancellation()
    let ids = Set(tree.runIds ?? [])
    let records = data.runs.filter { $0.owner == tree.owner && ids.contains($0.runId) }
    let approvals: [HarnessApproval]?
    do {
      approvals = try await context.client.send(CoreAPI.listHarnessApprovals()).approvals
    } catch {
      approvals = nil
    }
    try Task.checkCancellation()
    let pending = Set((approvals ?? []).filter {
      $0.owner == tree.owner && $0.status == .pending && ids.contains($0.runId)
    }.map(\.sessionId))
    let visible = data.sessions.filter { ids.contains($0.runId) }.map { execution in
      var row = execution
      if pending.contains(row.sessionId), row.state != .stopped { row.state = .blocked }
      return row
    }
    let executions = Dictionary(grouping: visible, by: \.runId)
    let tasks = Dictionary(grouping: data.sharedTasks.filter { ids.contains($0.runId) }, by: \.runId)
    let runs = records.map {
      Run(record: $0, executions: executions[$0.runId] ?? [], tasks: tasks[$0.runId] ?? [])
    }
    do {
      let probe = try await context.client.send(CoreAPI.probeRuntimes())
      try Task.checkCancellation()
      let assistants = NativeRoomAssistant.available(context, specs: data.specs, probe: probe, owner: tree.owner)
      return Self(runs: runs, assistants: assistants, probeFailed: false, approvalsFailed: approvals == nil)
    } catch {
      try Task.checkCancellation()
      return Self(runs: runs, assistants: [], probeFailed: true, approvalsFailed: approvals == nil)
    }
  }

  func canDelegate(_ tree: SessionRecord, cwd: String?) -> Bool {
    guard let foreground = tree.foregroundSpecId, let cwd else { return false }
    return runs.contains { run in
      run.record.state != .stopped && !run.record.outboxFrozen && run.executions.contains {
        $0.agentSpecId == foreground && $0.parentSessionId == nil && $0.state != .stopped &&
          ($0.worktreePath ?? $0.cwd) == cwd
      }
    }
  }
}

struct NativeRoomHandoff {
  let reference: String
  let stream: String
  let title: String
  let selected: NativeRoomAssistant
  var cwd: String
  var prompt: String
}

struct NativeRoomDispatchAttempt {
  let requestId = UUID().uuidString
  let assistant: String
  let prompt: String
  let cwd: String
  let reference: String
  let stream: String?
  var runId: String?
}

extension NativeRoomModel {
  func loadRun(_ id: String) {
    guard session?.runIds?.contains(id) == true else { return }
    perform("mac_room_boardFailed") { [self] in
      let data = try await context.client.send(CoreAPI.getHarnessRun(runId: id))
      try checkCurrent()
      guard data.run.owner == identity.owner, data.run.runId == id,
            data.sessions.allSatisfy({ $0.runId == id }),
            data.sharedTasks.allSatisfy({ $0.runId == id }) else { throw CoreError.identityChanged }
      board?.runs.removeAll { $0.record.runId == id }
      board?.runs.append(.init(record: data.run, executions: data.sessions, tasks: data.sharedTasks))
    }
  }

  func setForeground(_ spec: String?) {
    guard let tree = session, tree.kind == .worktree, tree.remote != true,
          spec == nil || board?.assistants.contains(where: { $0.id == spec }) == true else {
      notice = NativeRoomNotice("session_unavailable")
      return
    }
    perform("mac_room_foregroundFailed") { [self] in
      try await checkSession(tree)
      interruptedAction = NativeRoomNotice("mac_room_foregroundFailed")
      var request = CoreAPI.patchSession(sessionId: tree.id, SessionPatch(foregroundSpecId: spec))
      if spec == nil {
        // SessionPatch omits nil. Core resets the override only on an explicit null.
        request.body = .value(["foregroundSpecId": SupaMecAPI.JSONValue.null])
      }
      let result = try await context.client.send(request).session
      try checkCurrent()
      guard NativeRoomIdentity(context, result) == identity, spec == nil || result.foregroundSpecId == spec
      else { throw CoreError.identityChanged }
      interruptedAction = nil
      backgroundSpec = ""
      dispatchAttempt = nil
      try await refresh()
    }
  }

  private func checkSession(_ record: SessionRecord) async throws {
    let latest = try await context.client.send(CoreAPI.getSession(sessionId: record.id))
    try checkCurrent()
    guard latest.session == record else { throw NativeRoomFailure.message("mac_room_changed") }
  }

  private func attempt(assistant: String, prompt: String, cwd: String, reference: String,
                       stream: String? = nil) -> NativeRoomDispatchAttempt {
    if let previous = dispatchAttempt, previous.assistant == assistant, previous.prompt == prompt,
       previous.cwd == cwd, previous.reference == reference, previous.stream == stream {
      return previous
    }
    let next = NativeRoomDispatchAttempt(assistant: assistant, prompt: prompt, cwd: cwd,
                                         reference: reference, stream: stream)
    dispatchAttempt = next
    return next
  }

  func dispatchTree() {
    let text = prompt.trimmingCharacters(in: .whitespacesAndNewlines)
    guard let tree = session, tree.kind == .worktree, tree.remote != true,
          let cwd = detail?.cwd, !cwd.isEmpty, let board else {
      notice = NativeRoomNotice("session_unavailable")
      return
    }
    let isBackground = !backgroundSpec.isEmpty
    let target = isBackground ? backgroundSpec : (tree.foregroundSpecId ?? "")
    guard !target.isEmpty, board.assistants.contains(where: { $0.id == target }) else {
      notice = NativeRoomNotice("session_unavailable")
      return
    }
    guard !text.isEmpty, text.utf16.count <= 16000 else {
      notice = NativeRoomNotice(text.isEmpty ? "dispatch_missing" : "mac_room_promptLimit")
      return
    }
    perform("mac_room_dispatchUnknown") { [self] in
      try await checkSession(tree)
      let ticket = attempt(assistant: target, prompt: text, cwd: cwd, reference: tree.id)
      var payload: [String: JSONValue] = [
        "prompt": .string(text),
        "requestId": .string(ticket.requestId),
        "assistantId": .string(target),
      ]
      if isBackground { payload["background"] = .bool(true) }
      interruptedAction = NativeRoomNotice("mac_room_dispatchUnknown")
      let result = try await context.client.send(
        CoreRequest<DispatchSessionResponse>(method: .post, path: ["api", "sessions", tree.id, "dispatch"], body: JSONValue.object(payload)),
        timeout: 90
      )
      try checkCurrent()
      guard !result.runId.isEmpty, !result.sessionId.isEmpty else { throw CoreError.badResponse }
      let loaded = try await context.client.send(CoreAPI.getHarnessRun(runId: result.runId))
      try checkCurrent()
      guard loaded.run.owner == tree.owner, loaded.run.runId == result.runId,
            loaded.sessions.contains(where: {
              $0.runId == result.runId && $0.sessionId == result.sessionId && $0.agentSpecId == target
            }) else { throw CoreError.identityChanged }
      prompt = ""
      dispatchAttempt = nil
      if isBackground {
        await context.refresh()
        load()
      } else {
        context.navigation.showExecution(result.sessionId)
      }
    }
  }

  var dispatchSource: (stream: String, reference: String, title: String)? {
    guard let record = session, [.person, .group, .connection].contains(record.kind),
          record.remote != true, let streams = record.streams else { return nil }
    for ep in episodes where ep.staleReason == nil && ep.primary.owner == record.owner {
      if let stream = streams.first(where: { $0 == ep.primary.entityKey || ep.primary.sourceNames?[$0] != nil }) {
        return (stream, ep.primary.id, L10n.isEnglish ? ep.primary.conclusionEn ?? ep.primary.conclusion : ep.primary.conclusion)
      }
    }
    guard streams.count == 1, let stream = streams.first else { return nil }
    return (stream, record.id, record.title)
  }

  private func handoffAssistants() async throws -> [NativeRoomAssistant] {
    async let specs = context.client.send(CoreAPI.listHarnessSpecs())
    async let probe = context.client.send(CoreAPI.probeRuntimes())
    let available = try await NativeRoomAssistant.available(context, specs: specs.specs, probe: probe,
                                                            owner: identity.owner)
    try checkCurrent()
    return available
  }

  private func matchesSource(_ form: NativeRoomHandoff) -> Bool {
    guard let source = dispatchSource else { return false }
    return source.stream == form.stream && source.reference == form.reference
  }

  /// The assistant this conversation hands work to (web conversation-ui.js assistantFor): the session's foreground
  /// assistant, else the one a pending to-do suggests.
  var assistant: SessionRecord? {
    guard dispatchSource != nil else { return nil }
    let nav = context.navigation
    if let spec = session?.foregroundSpecId, let row = nav.assistants.first(where: { $0.specId == spec }) { return row }
    return nav.suggestedAssistant
  }

  func openHandoff() {
    guard let origin = dispatchSource, let spec = assistant?.specId else {
      notice = NativeRoomNotice("session_missing")
      return
    }
    perform("session_unavailable") { [self] in
      guard let chosen = try await handoffAssistants().first(where: { $0.id == spec }) else {
        throw NativeRoomFailure.message("session_unavailable")
      }
      handoff = NativeRoomHandoff(reference: origin.reference, stream: origin.stream, title: origin.title,
                                  selected: chosen, cwd: chosen.cwd,
                                  prompt: sessionText("session_ask_agent", ["title": origin.title]))
    }
  }

  func dispatchConversation(_ form: NativeRoomHandoff) {
    let text = form.prompt.trimmingCharacters(in: .whitespacesAndNewlines)
    let cwd = form.cwd.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !text.isEmpty, text.utf16.count <= 16000 else {
      notice = NativeRoomNotice(text.isEmpty ? "dispatch_missing" : "mac_room_promptLimit")
      return
    }
    guard let record = session, matchesSource(form) else {
      notice = NativeRoomNotice("mac_room_changed")
      return
    }
    perform("mac_room_dispatchUnknown") { [self] in
      let available = try await handoffAssistants()
      try await checkSession(record)
      guard available.contains(where: { $0.id == form.selected.id }), matchesSource(form) else {
        throw NativeRoomFailure.message("mac_room_changed")
      }
      var ticket = attempt(assistant: form.selected.id, prompt: text, cwd: cwd,
                           reference: form.reference, stream: form.stream)
      interruptedAction = NativeRoomNotice("mac_room_dispatchUnknown")
      if ticket.runId == nil {
        let body = HarnessCreateRunRequest(title: String(record.title.prefix(120)), goal: String(text.prefix(2000)),
                                           originStream: form.stream, originRef: form.reference)
        let run = try await context.client.send(CoreAPI.createHarnessRun(body)).run
        try checkCurrent()
        guard run.owner == record.owner, run.originRef == form.reference, run.originStream == form.stream,
              !run.runId.isEmpty else { throw CoreError.identityChanged }
        ticket.runId = run.runId
        dispatchAttempt = ticket
      }
      guard let run = ticket.runId, matchesSource(form) else { throw NativeRoomFailure.message("mac_room_changed") }
      let body = HarnessAddAgentRequest(specId: form.selected.id, cwd: cwd.isEmpty ? nil : cwd,
                                        source: .ownerUi, prompt: text, autoStart: true, requestId: ticket.requestId)
      let result = try await context.client.send(CoreAPI.spawnHarnessAgent(runId: run, body), timeout: 90)
      try checkCurrent()
      guard let agent = result.session ?? result.sessions.first, !agent.sessionId.isEmpty,
            agent.runId == run, agent.agentSpecId == form.selected.id else { throw CoreError.identityChanged }
      handoff = nil
      dispatchAttempt = nil
      context.navigation.showExecution(agent.sessionId)
    }
  }

  /// `asking` is a chip's fixed question ("总结我错过了什么"); without it the composer's text is asked.
  func askChief(revise source: NativeRoomDraft? = nil, softer: Bool = false, asking preset: String? = nil) {
    guard let record = session else { return }
    let instruction = (softer ? sessionText("conv_softer") : preset ?? (source == nil ? question : self.instruction))
      .trimmingCharacters(in: .whitespacesAndNewlines)
    let text: String
    if let source {
      text = sessionText("mac_room_rewrite", ["instruction": instruction, "draft": draftText(source)])
    } else {
      text = record.title + "\n" + instruction
    }
    guard !instruction.isEmpty, text.utf16.count <= 4000 else {
      notice = NativeRoomNotice(instruction.isEmpty ? "conv_empty_text" : "mac_room_replyLimit")
      return
    }
    perform("mac_room_askUnavailable") { [self] in
      try identity.connection.check(context, destination: .session(record.id), writing: true)
      let id = UUID().uuidString
      let stream = record.streams?.count == 1 ? record.streams?.first.map(AskChiefBody.Stream.string) : nil
      let body = AskChiefBody(question: text, sensitivity: context.desk.resolvedChiefSensitivity == "l4" ? .l4 : .normal,
                              requestId: id, stream: stream)
      let response: ChiefAskResult
      do {
        response = try await context.client.send(CoreAPI.askChief(body), timeout: 120)
      } catch CoreError.forbidden {
        throw NativeRoomFailure.message("mac_room_askForbidden")
      }
      try checkCurrent()
      try identity.connection.check(context, destination: .session(record.id), writing: true)
      let result = response.answer.trimmingCharacters(in: .whitespacesAndNewlines)
      guard response.requestId == id, !result.isEmpty,
            response.stoppedReason == .completed, response.blockedReason == nil else { throw CoreError.badResponse }
      if let source {
        guard draft == source else { throw NativeRoomFailure.message("delivery_changed") }
        edit(result, source: source)
        notice = NativeRoomNotice("mac_room_revised", warning: false)
      } else {
        answer = PrivateReply(question: instruction, text: result)
      }
      if source == nil { if preset == nil { question = "" } }
      else if !softer { self.instruction = "" }
    }
  }
}
