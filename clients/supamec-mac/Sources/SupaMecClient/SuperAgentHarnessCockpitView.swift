import SupaMecAPI
import SwiftUI

public struct HarnessStateBadge: View {
  private let label: String
  private let fgColor: Color

  public init(state: HarnessRunState) {
    switch state {
    case .running: label = sessionText("rtui_running")
    case .waiting: label = sessionText("rtui_idle")
    case .blocked: label = sessionText("rtui_blocked")
    case .stopped: label = sessionText("executionStopped")
    }
    self.fgColor = Self.color(for: state)
  }

  public init(sessionState: HarnessSessionState) {
    switch sessionState {
    case .queued: label = sessionText("executionQueued")
    case .running: label = sessionText("rtui_running")
    case .waiting: label = sessionText("rtui_idle")
    case .blocked: label = sessionText("rtui_blocked")
    case .completed: label = sessionText("rtui_done")
    case .failed: label = sessionText("rtui_failed")
    case .killed, .stopped: label = sessionText("executionStopped")
    }
    self.fgColor = Self.color(for: sessionState)
  }

  public static func color(for state: HarnessRunState) -> Color {
    switch state {
    case .running: return Theme.agent
    case .waiting: return Theme.green
    case .blocked: return Color(rgb: 0x9a5b13)
    case .stopped: return Color(rgb: 0xc0352b)
    }
  }

  public static func color(for state: HarnessSessionState) -> Color {
    switch state {
    case .queued: return Color(rgb: 0x3b5f8a)
    case .running: return Theme.agent
    case .waiting, .completed: return Theme.green
    case .blocked: return Color(rgb: 0x9a5b13)
    case .failed, .killed, .stopped: return Color(rgb: 0xc0352b)
    }
  }

  public var body: some View {
    NativeMarketPill(text: label, color: fgColor)
  }
}

private struct ExecutionAssignment: Identifiable {
  let id = UUID()
  let client: CoreClient
  let roster: ExecutionRoster
  let run: HarnessRun?
  let session: HarnessSession?
  let check: () throws -> Void
}

/// The task list of the legacy chat window's agents panel. An execution opens on the code page.
@MainActor
public struct SuperAgentHarnessCockpitView: View {
  @ObservedObject private var store: SuperAgentStore
  @ObservedObject private var harness: HarnessCockpitStore
  @ObservedObject private var desk: DeskStore
  private let filterRuntimeId: String?

  @State private var roster: ExecutionRoster?
  @State private var rosterError: String?
  @State private var loaded = false
  @State private var revision = UUID()
  @State private var assignment: ExecutionAssignment?

  public init(store: SuperAgentStore, desk: DeskStore, filterRuntimeId: String? = nil) {
    self.store = store
    self.harness = store.harness
    self.desk = desk
    self.filterRuntimeId = filterRuntimeId
  }

  private func sessions(in run: HarnessRun) -> [HarnessSession] {
    harness.harnessSessions.filter {
      $0.runId == run.runId && !$0.sessionId.isEmpty && (filterRuntimeId == nil || $0.runtimeId == filterRuntimeId)
    }
  }

  private func refresh() { revision = UUID() }

  public var body: some View {
    VStack(alignment: .leading, spacing: 12) {
      if !loaded {
        ProgressView(sessionText("tree_loading"))
      } else if let client = store.transport.client, !desk.privacyMasked {
        taskList(client)
        if let rosterError { NativeAssistantNotice(message: rosterError, retry: refresh) }
      } else if !desk.privacyMasked {
        NativeAssistantNotice(message: sessionText("session_connection_error", ["msg": ""]), retry: refresh)
      }
    }
    .frame(maxWidth: .infinity, alignment: .leading)
    .buttonStyle(.bordered)
    .sheet(item: $assignment) { target in
      ExecutionAssignmentSheet(client: target.client, roster: target.roster, run: target.run, session: target.session,
        filterRuntimeId: filterRuntimeId, check: target.check, close: { assignment = nil },
        opened: { _, sessionID in
          assignment = nil
          store.navigation.showExecution(sessionID)
        })
    }
    .task(id: revision) { await load() }
  }

  private func taskList(_ client: CoreClient) -> some View {
    let runs = harness.harnessRuns.filter { run in
      (roster == nil || run.owner == roster?.owner) && (filterRuntimeId == nil || !sessions(in: run).isEmpty)
    }
    return VStack(alignment: .leading, spacing: 12) {
      HStack {
        Text(sessionText("mac_assistant_activity")).font(.headline)
        Spacer()
        Button(sessionText("computer_refresh"), action: refresh)
        Button(sessionText("session_new_task")) { assign(client, to: nil) }
          .buttonStyle(.borderedProminent).disabled(roster == nil)
      }
      if runs.isEmpty { Text(sessionText("mac_assistant_noActivity")).foregroundStyle(.secondary) }
      ForEach(runs) { run in
        VStack(alignment: .leading, spacing: 8) {
          HStack {
            Text(verbatim: run.title).font(.headline)
            HarnessStateBadge(state: run.state)
          }
          let items = sessions(in: run)
          if items.isEmpty && run.state != .stopped && !run.outboxFrozen {
            Button(sessionText("session_add")) { assign(client, to: run) }
              .disabled(roster?.owner != run.owner)
          }
          ForEach(items) { item in
            Button { store.navigation.showExecution(item.sessionId) } label: {
              HStack {
                Text(verbatim: assistantName(item, roster: roster))
                HarnessStateBadge(sessionState: item.state)
                Text(item.worktreePath ?? item.cwd).foregroundStyle(.secondary).lineLimit(1)
                Spacer()
                Image(systemName: "chevron.right")
              }.contentShape(Rectangle())
            }.buttonStyle(.plain)
          }
        }.nativeMarketCard()
      }
    }
  }

  private func assign(_ client: CoreClient, to run: HarnessRun?) {
    guard let roster else { return }
    let configuration = store.transport.configurationID
    assignment = ExecutionAssignment(client: client, roster: roster, run: run, session: nil) {
      try Task.checkCancellation()
      guard store.transport.configurationID == configuration, !desk.privacyMasked else {
        throw CoreError.identityChanged
      }
    }
  }

  private func load() async {
    rosterError = nil
    guard let client = store.transport.client else {
      loaded = true
      return
    }
    let configuration = store.transport.configurationID
    await harness.refreshHarnessState()
    guard !Task.isCancelled, configuration == store.transport.configurationID else { return }
    loaded = true
    do {
      let directory = try await ExecutionRoster.load(client)
      guard !Task.isCancelled, configuration == store.transport.configurationID else { return }
      roster = directory
    } catch {
      guard !Task.isCancelled else { return }
      roster = nil
      rosterError = sessionText("mac_room_probeFailed")
    }
  }
}

@MainActor
private func assistantName(_ session: HarnessSession, roster: ExecutionRoster?) -> String {
  if let id = session.agentSpecId, let spec = roster?.assistants.first(where: { $0.specId == id }) { return spec.name }
  let key = session.parentSessionId == nil && session.depth == 0 ? "mac_settings_assistant" : "rtui_helper"
  return sessionText(key) + " · " + session.sessionId.suffix(6)
}
