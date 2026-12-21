import SupaMecAPI
import SwiftUI

struct ExecutionRoster {
  let owner: String
  let assistants: [AgentSpec]

  static func load(_ client: CoreClient) async throws -> Self {
    async let sessions = client.send(CoreAPI.listSessions())
    async let specs = client.send(CoreAPI.listHarnessSpecs())
    async let probe = client.send(CoreAPI.probeRuntimes(), timeout: 45)
    let rows = try await sessions.sessions
    let chiefs = rows.filter { $0.kind == .superagent }
    guard chiefs.count == 1, let chief = chiefs.first, !chief.owner.isEmpty,
          rows.allSatisfy({ $0.owner == chief.owner }) else { throw CoreError.identityChanged }
    let ids = Set(rows.filter { $0.kind == .assistant }.compactMap(\.specId))
    let programs = try await NativeAssistantPrograms(probe: probe)
    let executable = Set(programs.choices.filter { id in
      if let program = programs.probe.runtimes[id] { return program.available == true }
      return programs.available(id)
    })
    let available = try await specs.specs.filter { spec in
      spec.owner == chief.owner && spec.enabled == true && spec.deletedAt == nil &&
        !spec.specId.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty &&
        !spec.name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty &&
        spec.specId != chief.specId && !spec.specId.hasPrefix("app.") && ids.contains(spec.specId) &&
        !spec.runtimeId.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && executable.contains(spec.runtimeId)
    }
    guard Set(available.map(\.specId)).count == available.count else { throw CoreError.badResponse }
    let byID = Dictionary(uniqueKeysWithValues: available.map { ($0.specId, $0) })
    let ordered = rows.compactMap { session in
      session.kind == .assistant ? session.specId.flatMap { byID[$0] } : nil
    }
    return Self(owner: chief.owner, assistants: ordered)
  }

  func confirm(_ spec: AgentSpec, client: CoreClient) async throws {
    let current = try await Self.load(client)
    guard current.owner == owner, current.assistants.contains(spec) else { throw NativeAssistantIssue.changed }
  }
}

@MainActor
struct ExecutionAssignmentSheet: View {
  let client: CoreClient
  let roster: ExecutionRoster
  let run: HarnessRun?
  let session: HarnessSession?
  let filterRuntimeId: String?
  let check: () throws -> Void
  let close: () -> Void
  let opened: (String, String) -> Void

  @State private var selection = ""
  @State private var title = ""
  @State private var directory = ""
  @State private var instructions = ""
  @State private var standby = false
  @State private var error: String?
  @State private var operation: Task<Void, Never>?
  @State private var attempt: (input: Input, runID: String, requestID: String)?

  private struct Input: Equatable {
    let spec: AgentSpec
    let title: String
    let cwd: String
    let prompt: String?
  }

  private var choices: [AgentSpec] {
    roster.assistants.filter { filterRuntimeId == nil || $0.runtimeId == filterRuntimeId }
  }

  private var selected: AgentSpec? {
    choices.first { $0.specId == selection }
  }

  private var input: Input? {
    let name = title.trimmingCharacters(in: .whitespacesAndNewlines)
    let cwd = directory.trimmingCharacters(in: .whitespacesAndNewlines)
    let prompt = instructions.trimmingCharacters(in: .whitespacesAndNewlines)
    guard let selected, !cwd.isEmpty,
          run != nil || (!name.isEmpty && name.utf16.count <= 240),
          standby || (!prompt.isEmpty && prompt.utf16.count <= 16000) else { return nil }
    return Input(spec: selected, title: name, cwd: cwd, prompt: standby ? nil : prompt)
  }

  var body: some View {
    NativeMarketSheet(title: sessionText(run == nil ? "session_new_task" : "executionAddHelper"),
                      busy: operation != nil, close: close) {
      if let run {
        Label(run.title, systemImage: "checklist").font(.headline).lineLimit(2)
      } else {
        TextField(sessionText("executionTaskTitle"), text: $title)
        if title.trimmingCharacters(in: .whitespacesAndNewlines).utf16.count > 240 { Text(sessionText("mac_assistant_tooLong", ["n": "240"])).foregroundStyle(.red) }
      }
      if choices.isEmpty {
        Text(sessionText("session_help")).foregroundStyle(.secondary)
      } else {
        VStack(alignment: .leading, spacing: 5) {
          Text(sessionText("session_assistant")).font(.subheadline.weight(.semibold))
          ForEach(choices, id: \.specId) { spec in
            let chosen = selection == spec.specId
            let model = spec.model.isEmpty ? sessionText("setup_default_model") : spec.model
            Button {
              selection = spec.specId
              error = nil
              if session == nil { directory = spec.defaultCwd ?? "" }
            } label: {
              HStack {
                Image(systemName: chosen ? "checkmark.circle.fill" : "circle")
                  .foregroundStyle(chosen ? Color.accentColor : Color.secondary)
                Text(verbatim: spec.name).fontWeight(.medium)
                Spacer(minLength: 8)
                Text(verbatim: NativeAssistantPrograms.label(spec.runtimeId) + " · " + model)
                  .font(.caption).foregroundStyle(.secondary)
                  .multilineTextAlignment(.trailing)
              }
              .padding(.horizontal, 10).padding(.vertical, 7)
              .background(chosen ? Color.accentColor.opacity(0.10) : Color.clear, in: RoundedRectangle(cornerRadius: 7))
              .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityIdentifier("execution.assistant." + spec.specId)
            .accessibilityAddTraits(chosen ? .isSelected : [])
          }
        }
        LabeledContent(sessionText("dispatch_cwd")) {
          TextField(sessionText("rtui_choose_dir"), text: $directory)
            .accessibilityLabel(sessionText("dispatch_cwd"))
        }
        Toggle(sessionText("executionStandby"), isOn: $standby)
        if !standby {
          TextField(sessionText("dispatch_prompt"), text: $instructions, axis: .vertical)
            .lineLimit(3...7)
          if instructions.trimmingCharacters(in: .whitespacesAndNewlines).utf16.count > 16000 {
            Text(sessionText("mac_room_promptLimit")).foregroundStyle(.red)
          }
        }
      }
      if let error { NativeAssistantNotice(message: error) }
    } footer: {
      Button(sessionText("session_cancel"), action: close)
      Button(sessionText(standby ? "executionAddStandby" : "dispatch_go")) {
        guard operation == nil, let input else { return }
        operation = Task { await submit(input) }
      }
      .buttonStyle(.borderedProminent)
      .disabled(input == nil)
      .accessibilityIdentifier("execution.dispatch")
    }
    .onAppear { directory = session?.worktreePath ?? session?.cwd ?? "" }
    .onDisappear { operation?.cancel() }
  }

  private func submit(_ input: Input) async {
    defer { operation = nil }
    error = nil
    do {
      try check()
      try await roster.confirm(input.spec, client: client)
      try check()
      let runID: String
      let requestID: String
      if let attempt, attempt.input == input {
        (runID, requestID) = (attempt.runID, attempt.requestID)
      } else {
        if let run {
          runID = run.runId
        } else {
          let body = HarnessCreateRunRequest(owner: roster.owner, title: input.title,
            goal: input.prompt.flatMap { $0.utf16.count <= 4000 ? $0 : nil })
          let created = try await client.send(CoreAPI.createHarnessRun(body)).run
          try check()
          guard !created.runId.isEmpty, created.owner == roster.owner else { throw CoreError.badResponse }
          runID = created.runId
        }
        requestID = UUID().uuidString
        attempt = (input, runID, requestID)
      }
      let latest = try await client.send(CoreAPI.getHarnessRun(runId: runID))
      try check()
      guard latest.run.runId == runID, latest.run.owner == roster.owner,
            latest.run.state.undocumentedValue == nil, latest.run.state != .stopped, !latest.run.outboxFrozen
      else { throw CoreError.identityChanged }
      if let run {
        guard run.createdAt == latest.run.createdAt else { throw CoreError.identityChanged }
      }
      if let session {
        guard session.runId == runID, latest.sessions.contains(where: {
          $0.runId == runID && $0.sessionId == session.sessionId && $0.agentSpecId == session.agentSpecId &&
            $0.createdAt == session.createdAt && $0.runtimeId == session.runtimeId &&
            ($0.worktreePath ?? $0.cwd) == (session.worktreePath ?? session.cwd)
        }) else { throw CoreError.identityChanged }
      }
      let helper = session != nil
      let body = HarnessAddAgentRequest(specId: input.spec.specId, role: helper ? "helper" : nil,
        cwd: input.cwd, source: .ownerUi, prompt: input.prompt, autoStart: input.prompt != nil,
        postResultToBoard: helper ? true : nil, requestId: requestID)
      let result = try await client.send(CoreAPI.spawnHarnessAgent(runId: runID, body),
                                         timeout: 90, serverMessages: true)
      try check()
      guard result.sessions.count == 1, let added = result.session, result.sessions.first == added,
            !added.sessionId.isEmpty, added.runId == runID, added.agentSpecId == input.spec.specId,
            added.runtimeId == input.spec.runtimeId, !helper || added.kind == .helper else {
        throw NativeAssistantIssue.unconfirmed
      }
      opened(runID, added.sessionId)
    } catch {
      if !Task.isCancelled { self.error = NativeAssistantIssue.describe(error) }
    }
  }
}
