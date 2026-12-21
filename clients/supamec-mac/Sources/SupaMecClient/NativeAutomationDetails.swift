import SupaMecAPI
import SwiftUI

@MainActor
struct NativeAutomationDetails: View {
  let scope: NativeAutomationScope
  let initial: Routine

  private enum Action { case pause, resume, run, delete }

  @Environment(\.dismiss) private var dismiss
  @State private var editing = false
  @State private var confirmDelete = false
  @State private var operation: (action: Action, task: Task<Void, Never>)?
  @State private var failure: String?
  @State private var receipt: RunRoutineResponse?

  private var action: Action? { operation?.action }
  private var row: Routine { receipt?.routine ?? initial }
  private var summary: NativeAutomationSummary { .init(row: row, sessions: scope.sessions) }

  var body: some View {
    if editing {
      NativeAutomationEditor(context: scope.context, specID: row.agentSpecId ?? "", routine: row)
    } else {
      VStack(spacing: 0) {
        HStack {
          Text(verbatim: summary.title)
            .font(.title3.bold())
            .accessibilityAddTraits(.isHeader)
            .lineLimit(2)
          Spacer()
          Button(sessionText("btn_close")) { dismiss() }
            .accessibilityIdentifier("automation.close")
            .keyboardShortcut(.cancelAction)
            .disabled(action != nil)
        }
        .padding(18)
        Divider()
        ScrollView {
          VStack(alignment: .leading, spacing: 16) {
            info
            controls
            if let action {
              HStack {
                ProgressView().controlSize(.small)
                Text(sessionText(action == .run ? "auto_running" : "auto_saving"))
              }
            }
            if let failure {
              Label(failure, systemImage: "exclamationmark.triangle")
                .foregroundStyle(.red)
                .textSelection(.enabled)
            }
            if let receipt, receipt.result.state != .waiting { outcome(receipt) }
            Divider()
            NativeAutomationHistory(scope: scope, routineID: row.routineId)
          }
          .frame(maxWidth: .infinity, alignment: .leading)
          .padding(18)
        }
      }
      .frame(minWidth: 470, idealWidth: 560, maxWidth: 720, minHeight: 380, idealHeight: 540, maxHeight: 780)
      .background(Color(nsColor: .windowBackgroundColor))
      .interactiveDismissDisabled(action != nil)
      .alert(sessionText("auto_delete"), isPresented: $confirmDelete) {
        Button(sessionText("btn_cancel"), role: .cancel) {}
        Button(sessionText("auto_delete"), role: .destructive) { begin(.delete) }
      } message: {
        Text(sessionText("auto_delete_confirm"))
      }
      .onDisappear {
        operation?.task.cancel()
        operation = nil
      }
    }
  }

  private var info: some View {
    VStack(alignment: .leading, spacing: 10) {
      HStack {
        Label(summary.state, systemImage: row.state == .active ? "checkmark.circle" : "pause.circle")
        if row.plan?.origin == .pack {
          Text(sessionText("auto_from_pack")).foregroundStyle(.secondary)
        }
      }
      LabeledContent(sessionText("auto_who"), value: summary.by)
      LabeledContent(sessionText("auto_trigger"), value: summary.when)
      if let plan = row.plan {
        LabeledContent(sessionText("auto_run_in"), value: summary.runName)
        if !summary.instructions.isEmpty {
          Divider()
          Text(verbatim: summary.instructions).fixedSize(horizontal: false, vertical: true)
        }
        Divider()
        Label(summary.destinations, systemImage: "arrow.turn.down.right")
        if plan.silentWhenIdle {
          Label(sessionText("auto_silent"), systemImage: "bell.slash").foregroundStyle(.secondary)
        }
      } else {
        Text(sessionText("auto_no_plan")).foregroundStyle(.secondary)
      }
      if let reason = row.readingWait {
        Text(verbatim: nativeRoutineWait(reason))
          .fontWeight(.semibold)
          .accessibilityIdentifier("automation.wait." + row.routineId)
      }
      if let usage = row.averageUsage {
        Text(verbatim: nativeRoutineAverage(usage, detail: true))
          .font(.callout.monospacedDigit())
          .fixedSize(horizontal: false, vertical: true)
          .accessibilityIdentifier("automation.average." + row.routineId)
      }
      if row.readingWait != nil || row.averageUsage != nil {
        Button(sessionText("reading_open")) {
          guard scope.isCurrent, action == nil else { return }
          dismiss()
          scope.context.navigation.sheet = nil
          scope.context.navigation.showSettings(.models)
        }
        .buttonStyle(.link)
        .disabled(action != nil)
        .accessibilityIdentifier("automation.receipt." + row.routineId)
      }
    }
    .textSelection(.enabled)
    .nativeAutomationCard()
  }

  private var controls: some View {
    HStack(spacing: 10) {
      if row.plan?.origin == .owner || row.plan?.origin == .builtin {
        Button(sessionText("setup_edit")) { editing = true }
      }
      if row.state == .active {
        Button(sessionText("auto_pause")) { begin(.pause) }
      } else if row.state == .paused || row.state == .parked {
        Button(sessionText("auto_resume")) { begin(.resume) }
      }
      if row.plan?.origin == .owner {
        Button(role: .destructive) { confirmDelete = true } label: {
          Label(sessionText("auto_delete"), systemImage: "trash")
        }
        .labelStyle(.iconOnly)
        .help(sessionText("auto_delete"))
      }
      Spacer()
      if row.plan != nil {
        Button { begin(.run) } label: { Label(sessionText("auto_run"), systemImage: "play.fill") }
          .accessibilityIdentifier("automation.run." + row.routineId)
          .buttonStyle(.borderedProminent)
      }
    }
    .disabled(action != nil)
  }

  private func begin(_ next: Action) {
    guard action == nil else { return }
    failure = nil
    if next == .run { receipt = nil }
    operation = (next, Task { await perform(next) })
  }

  private func perform(_ action: Action) async {
    let client = scope.context.client
    let id = row.routineId
    do {
      try await scope.checkVersion(of: row)
      switch action {
      case .run:
        let result = try await client.send(CoreAPI.runRoutine(routineId: id, [:]), timeout: 300, serverMessages: true)
        try scope.check()
        guard result.routine.owner == scope.owner, result.routine.routineId == id,
              result.routine.agentSpecId == row.agentSpecId,
              result.result.state == .idle || result.result.state == .completed ||
              (result.result.state == .waiting && result.routine.readingWait?.isEmpty == false) else {
          throw NativeAutomationError("auto_run_unconfirmed")
        }
        receipt = result
      case .pause, .resume:
        let patch = RoutinePatchRequest(state: action == .pause ? .paused : .active)
        let result = try await client.send(CoreAPI.updateRoutine(routineId: id, patch), serverMessages: true).routine
        try scope.check()
        guard result.owner == scope.owner, result.routineId == id, result.state.rawValue == patch.state?.rawValue else {
          throw NativeAutomationError("auto_unconfirmed")
        }
      case .delete:
        guard row.plan?.origin == .owner else { throw NativeAutomationError("auto_unavailable") }
        let result = try await client.send(CoreAPI.deleteRoutine(routineId: id), serverMessages: true)
        try scope.check()
        guard result.deleted, result.routineId == id else { throw NativeAutomationError("auto_unconfirmed") }
      }
      scope.invalidate()
      operation = nil
      if action != .run { dismiss() }
    } catch {
      guard !Task.isCancelled, scope.isCurrent else { return }
      failure = NativeAutomationError.message(error, fallback: action == .run ? "auto_run_unconfirmed" : "auto_unconfirmed")
      scope.invalidate()
      operation = nil
    }
  }

  private func outcome(_ response: RunRoutineResponse) -> some View {
    VStack(alignment: .leading, spacing: 8) {
      if response.result.state == .idle {
        Label(sessionText("auto_idle"), systemImage: "moon")
      } else {
        Label(sessionText("rtui_done"), systemImage: "checkmark.circle.fill")
          .font(.headline)
        Text(verbatim: response.result.result.isEmpty ? sessionText("auto_completed") : response.result.result)
          .textSelection(.enabled)
          .fixedSize(horizontal: false, vertical: true)
        if response.routine.plan?.resultsTo.session == true || summary.builtin == "briefing" {
          NativeAutomationRead(scope: scope, failureKey: "auto_results_failed", live: false) {
            let results = try await scope.context.client.send(CoreAPI.listAutomationResults()).items
            try scope.check()
            let matches = results.filter {
              $0.routineId == response.routine.routineId && $0.agentSpecId == response.routine.agentSpecId &&
              $0.session && $0.at >= response.triggeredAt && $0.text == response.result.result
            }
            if let id = matches.last?.sessionId, scope.session(id) == nil { await scope.context.refresh() }
            return matches
          } content: { rows in
            if let reply = rows.last {
              if scope.session(reply.sessionId) != nil {
                Button(sessionText("session_open")) {
                  guard scope.isCurrent, scope.session(reply.sessionId) != nil else {
                    failure = sessionText("mac_automation_missingSession")
                    return
                  }
                  dismiss()
                  scope.context.navigation.sheet = nil
                  if reply.kind == .learning {
                    scope.context.navigation.showBrain(.learning)
                  } else {
                    scope.context.navigation.open(reply.sessionId)
                  }
                }
                .disabled(action != nil)
              } else {
                Text(sessionText("mac_automation_missingSession")).foregroundStyle(.secondary)
              }
            } else if response.routine.plan?.resultsTo.session == true {
              Text(sessionText("auto_results_failed")).foregroundStyle(.secondary)
            }
          }
          .id(response.triggeredAt)
        }
      }
    }
    .nativeAutomationCard()
  }
}
