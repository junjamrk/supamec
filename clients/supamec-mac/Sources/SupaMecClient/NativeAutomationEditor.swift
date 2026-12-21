import SupaMecAPI
import SwiftUI

@MainActor
struct NativeAutomationEditor: View {
  let context: SessionContext
  let specID: String
  var routine: Routine?

  @Environment(\.dismiss) private var dismiss
  @State private var submission: Task<Void, Never>?

  var body: some View {
    VStack(spacing: 0) {
      HStack {
        Label(sessionText(routine == nil ? "auto_create" : "mac_automation_edit"), systemImage: "clock.badge.checkmark")
          .font(.title3.bold())
          .accessibilityAddTraits(.isHeader)
        Spacer()
        Button(sessionText("btn_cancel")) { dismiss() }
          .keyboardShortcut(.cancelAction)
          .disabled(submission != nil)
      }
      .padding(18)
      Divider()
      NativeAutomationHost(context: context) { scope in
        NativeAutomationRead(scope: scope, failureKey: "mac_automation_agentsFailed", live: false) {
          if let routine {
            try await scope.checkVersion(of: routine)
          } else {
            let rows = try await context.client.send(CoreAPI.listRoutines(by: specID)).items
            guard rows.allSatisfy({ $0.owner == scope.owner }) else { throw CoreError.identityChanged }
          }
          return try await NativeAutomationDirectory.load(in: scope)
        } content: { directory in
          NativeAutomationForm(scope: scope, directory: directory, specID: specID, routine: routine, submission: $submission)
        }
        .id(specID)
      }
      .frame(maxWidth: .infinity, maxHeight: .infinity)
    }
    .frame(minWidth: 480, idealWidth: 560, maxWidth: 720, minHeight: 460, idealHeight: 640, maxHeight: 780)
    .background(Color(nsColor: .windowBackgroundColor))
    .interactiveDismissDisabled(submission != nil)
  }
}

@MainActor
private struct NativeAutomationForm: View {
  let scope: NativeAutomationScope
  let specs: [AgentSpec]
  @ObservedObject private var navigation: SessionNavigation
  @Binding var submission: Task<Void, Never>?
  @Environment(\.dismiss) private var dismiss
  @State private var draft: NativeAutomationDraft
  @State private var failure: String?
  @FocusState private var editingName: Bool

  private var directory: NativeAutomationDirectory { .init(sessions: navigation.rows, specs: specs) }
  private var saving: Bool { submission != nil }

  init(scope: NativeAutomationScope, directory: NativeAutomationDirectory, specID: String,
       routine: Routine?, submission: Binding<Task<Void, Never>?>) {
    self.scope = scope
    specs = directory.specs
    navigation = scope.context.navigation
    _submission = submission
    let profile = scope.context.store.memory.profile.timezone.trimmingCharacters(in: .whitespacesAndNewlines)
    let zone = TimeZone(identifier: profile)?.identifier ?? TimeZone.current.identifier
    _draft = State(initialValue: NativeAutomationDraft(row: routine, specID: specID, timeZone: zone))
  }

  var body: some View {
    VStack(spacing: 0) {
      Form {
        Section {
          TextField(sessionText("setup_name"), text: $draft.title)
            .focused($editingName)
            .accessibilityIdentifier("automation.title")
          assistantField
        }
        Section {
          scheduleFields
          VStack(alignment: .leading, spacing: 6) {
            Text(sessionText("auto_instructions"))
            TextEditor(text: $draft.instructions)
              .font(.body)
              .frame(minHeight: 80)
              .scrollContentBackground(.hidden)
              .padding(5)
              .background(.background, in: RoundedRectangle(cornerRadius: 6))
              .overlay(RoundedRectangle(cornerRadius: 6).strokeBorder(.quaternary))
              .accessibilityLabel(sessionText("auto_instructions"))
              .accessibilityIdentifier("automation.instructions")
          }
          runField
        }
        Section(sessionText("auto_destinations")) {
          Toggle(sessionText("auto_here"), isOn: $draft.inSession)
          Toggle(sessionText("auto_brief_line"), isOn: $draft.inBriefing)
          chatField
          Toggle(sessionText("auto_silent"), isOn: $draft.silent)
        }
      }
      .formStyle(.grouped)
      .disabled(saving)
      Divider()
      HStack(spacing: 12) {
        if saving {
          ProgressView().controlSize(.small)
          Text(sessionText("auto_saving"))
        } else if let failure {
          Label(failure, systemImage: "exclamationmark.triangle")
            .foregroundStyle(.red)
            .font(.callout)
            .fixedSize(horizontal: false, vertical: true)
            .textSelection(.enabled)
        }
        Spacer(minLength: 0)
        Button(sessionText("setup_save")) {
          guard !saving else { return }
          failure = nil
          submission = Task { await save() }
        }
        .buttonStyle(.borderedProminent)
        .keyboardShortcut(.defaultAction)
        .accessibilityIdentifier("automation.save")
        .disabled(saving)
      }
      .padding(16)
    }
    .onAppear { editingName = true }
    .onDisappear {
      submission?.cancel()
      submission = nil
    }
  }

  @ViewBuilder private var assistantField: some View {
    if draft.origin == .owner {
      Picker(sessionText("auto_who"), selection: $draft.specID) {
        if !directory.agents.contains(where: { $0.specId == draft.specID }) {
          Text(sessionText("auto_choose_agent")).tag(draft.specID)
        }
        ForEach(directory.agents, id: \.specId) { agent in
          Text(verbatim: agent.name).tag(agent.specId)
        }
      }
      .onChange(of: draft.specID) { spec in
        if !directory.targets(for: spec, origin: draft.origin).contains(where: { $0.id == draft.runID }) {
          draft.runID = ""
        }
      }
    } else {
      LabeledContent(sessionText("auto_who"), value: directory.agents.first { $0.specId == draft.specID }?.name ??
                     sessionText("auto_agent_missing"))
    }
  }

  @ViewBuilder private var scheduleFields: some View {
    if draft.scheduled {
      Picker(sessionText("auto_trigger"), selection: $draft.schedule.frequency) {
        ForEach(NativeAutomationSchedule.Frequency.allCases, id: \.self) { frequency in
          Text(sessionText("auto_" + frequency.rawValue)).tag(frequency)
        }
      }
      if draft.schedule.frequency == .custom {
        TextField(sessionText("auto_when"), text: $draft.schedule.custom)
          .monospaced()
        Text(sessionText("mac_automation_scheduleHelp")).font(.caption).foregroundStyle(.secondary)
      } else {
        DatePicker(sessionText("auto_clock"), selection: $draft.schedule.clock, displayedComponents: .hourAndMinute)
          .environment(\.timeZone, .gmt)
      }
      TextField(sessionText("auto_zone"), text: $draft.zone, prompt: Text(sessionText("auto_zone_default")))
        .disableAutocorrection(true)
    } else if let row = draft.original {
      LabeledContent(sessionText("auto_trigger"), value: NativeAutomationSummary(row: row, sessions: directory.sessions).when)
    }
  }

  private var runField: some View {
    let targets = directory.targets(for: draft.specID, origin: draft.origin)
    return Picker(sessionText("auto_run_in"), selection: $draft.runID) {
      Text(sessionText("auto_new_session")).tag("")
      if !draft.runID.isEmpty && !targets.contains(where: { $0.id == draft.runID }) {
        Text(sessionText("auto_target_missing")).tag(draft.runID)
      }
      ForEach(targets, id: \.id) { row in
        Text(verbatim: NativeAutomationDirectory.targetName(row)).tag(row.id)
      }
    }
  }

  @ViewBuilder private var chatField: some View {
    let block = directory.chatBlock(specID: draft.specID, routine: draft.original)
    let chats = block == nil ? directory.chats : []
    Picker(sessionText("auto_chat"), selection: $draft.chatID) {
      Text(sessionText("auto_no_chat")).tag("")
      if !draft.chatID.isEmpty && !chats.contains(where: { $0.id == draft.chatID }) {
        Text(sessionText("auto_target_missing")).tag(draft.chatID)
      }
      ForEach(chats, id: \.id) { row in
        Text(verbatim: NativeAutomationDirectory.chatName(row)).tag(row.id)
      }
    }
    .disabled(block != nil && draft.chatID.isEmpty)
    if let block {
      Text(sessionText(block)).font(.caption).foregroundStyle(.secondary)
    } else if !draft.chatID.isEmpty {
      Text(sessionText("auto_chat_notice")).font(.caption).foregroundStyle(.secondary)
    }
    if !draft.inSession && !draft.inBriefing && draft.chatID.isEmpty {
      Text(sessionText("auto_none")).font(.caption).foregroundStyle(.secondary)
    }
  }

  private func save() async {
    do {
      try scope.check()
      let action = try draft.request(in: directory)
      defer { scope.invalidate() }
      let client = scope.context.client
      let saved: Routine
      switch action {
      case .create(let request):
        saved = try await client.send(CoreAPI.createRoutine(request), serverMessages: true).routine
        guard !saved.routineId.isEmpty, saved.plan?.origin == .owner, saved.title == request.title,
              saved.kind == .cron, saved.scheduleExpr == request.scheduleExpr,
              saved.match?["timeZone"]?.stringValue == request.match?.timeZone,
              saved.plan?.instructions == request.plan.instructions,
              saved.plan?.silentWhenIdle == draft.silent,
              saved.plan?.resultsTo == .init(session: draft.inSession, briefing: draft.inBriefing,
                                            chat: draft.chatID.isEmpty ? nil : draft.chatID),
              saved.plan?.runsIn == (draft.runID.isEmpty ? .new(.init()) : .session(.init(sessionId: draft.runID))) else {
          throw NativeAutomationError("auto_unconfirmed")
        }
      case .update(let row, let patch):
        try await scope.checkVersion(of: row)
        saved = try await client.send(CoreAPI.updateRoutine(routineId: row.routineId, patch), serverMessages: true).routine
        guard saved.routineId == row.routineId, saved.plan == patch.plan, saved.title == patch.title,
              saved.kind == row.kind, saved.scheduleExpr == (patch.scheduleExpr ?? row.scheduleExpr),
              saved.match?["timeZone"]?.stringValue == (patch.match?.timeZone ?? row.match?["timeZone"]?.stringValue) else {
          throw NativeAutomationError("auto_unconfirmed")
        }
      }
      try scope.check()
      guard saved.owner == scope.owner, saved.agentSpecId == draft.specID else {
        throw NativeAutomationError("auto_unconfirmed")
      }
      submission = nil
      dismiss()
    } catch {
      guard !Task.isCancelled, scope.isCurrent else { return }
      failure = NativeAutomationError.message(error, fallback: "auto_unconfirmed")
      submission = nil
    }
  }
}
