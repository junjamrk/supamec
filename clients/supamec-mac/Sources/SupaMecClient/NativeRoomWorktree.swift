import SwiftUI
import SupaMecAPI

@MainActor
struct NativeRoomWorktree: View {
  @ObservedObject var room: NativeRoomModel
  let detail: SessionDetail

  var body: some View {
    VStack(spacing: 0) {
      ScrollView {
        LazyVStack(alignment: .leading, spacing: 16) {
          NativeRoomResults(detail: detail, navigation: room.context.navigation)
          if let board = room.board {
            if board.approvalsFailed {
              Label(sessionText("mac_room_approvalsFailed"), systemImage: "exclamationmark.triangle")
                .font(.callout).foregroundStyle(.secondary)
            }
            let active = board.runs.filter(\.active)
            let previous = board.runs.filter { !$0.active }
            let loaded = Set(board.runs.map(\.record.runId))
            let older = (detail.session.runIds ?? []).filter { !loaded.contains($0) }
            let bgReplies = board.runs.flatMap(\.executions).filter { exec in
              (exec.parentSessionId != nil || exec.kind == .helper) && !(exec.summary ?? "").isEmpty
            }
            if !bgReplies.isEmpty {
              NativeRoomHeading(title: sessionText("cockpit_bg_replies") + " (\(bgReplies.count))", symbol: "bubble.left.and.bubble.right")
              ForEach(bgReplies, id: \.sessionId) { reply in
                NativeRoomPanel(tint: .green) {
                  NativeRoomExecutionLink(execution: reply, navigation: room.context.navigation)
                }
              }
            }
            HStack {
              NativeRoomHeading(title: sessionText("tree_active_runs"), symbol: "play.circle")
              Spacer()
              Text(active.count, format: .number).font(.callout.monospacedDigit()).foregroundStyle(.secondary)
            }
            if active.isEmpty {
              Text(sessionText(previous.isEmpty && older.isEmpty ? "tree_no_runs" : "setup_empty"))
                .font(.callout).foregroundStyle(.secondary)
            }
            ForEach(active, id: \.record.runId) { run in
              NativeRoomRunView(run: run, navigation: room.context.navigation)
            }
            if !previous.isEmpty || !older.isEmpty {
              Divider()
              NativeRoomHeading(title: sessionText("tree_history"), symbol: "clock")
              ForEach(previous, id: \.record.runId) { run in
                NativeRoomRunView(run: run, navigation: room.context.navigation)
              }
              ForEach(older, id: \.self) { id in
                Button { room.loadRun(id) } label: {
                  HStack {
                    Label(sessionText("tree_previous"), systemImage: "clock.arrow.circlepath")
                    Text(verbatim: id).font(.caption.monospaced()).lineLimit(1).truncationMode(.middle)
                  }
                }
                .disabled(room.busy)
              }
            }
          } else {
            NativeRoomError(message: sessionText("mac_room_boardFailed"), retry: room.load)
          }
        }
        .frame(maxWidth: 790)
        .padding(18).frame(maxWidth: .infinity)
      }
      Divider()
      if let board = room.board {
        composer(board)
          .padding(14)
          .frame(maxWidth: .infinity, alignment: .leading)
          .background(.regularMaterial)
          .disabled(room.busy)
      }
    }
  }

  @ViewBuilder
  private func composer(_ board: NativeRoomBoard) -> some View {
    let tree = detail.session
    if tree.remote == true {
      Label(sessionText("mac_room_remote"), systemImage: "lock")
        .font(.callout).foregroundStyle(.secondary)
    } else if !board.assistants.isEmpty {
      let foreground = board.assistants.first(where: { $0.id == tree.foregroundSpecId })
      let options = board.assistants.filter { $0.id != foreground?.id }
      VStack(alignment: .leading, spacing: 9) {
        Picker(sessionText("session_assistant"), selection: $room.backgroundSpec) {
          if let foreground {
            Text(sessionText("mac_room_foregroundTarget", ["name": foreground.name])).tag("")
          }
          ForEach(options, id: \.id) { assistant in
            Text(sessionText("mac_room_backgroundTarget", ["name": assistant.name])).tag(assistant.id)
          }
        }
        .accessibilityIdentifier("nativeRoom.dispatchTarget")
        if !options.isEmpty {
          Text(sessionText("cockpit_bg_anytime")).font(.caption).foregroundStyle(.secondary)
        }
        HStack(alignment: .bottom, spacing: 10) {
          TextField(sessionText("session_new_task"), text: $room.prompt, axis: .vertical)
            .lineLimit(1...6)
            .textFieldStyle(.plain)
            .padding(.vertical, 5)
            .accessibilityIdentifier("nativeRoom.taskPrompt")
          Button(sessionText("dispatch_go"), action: room.dispatchTree)
            .buttonStyle(.borderedProminent)
            .keyboardShortcut(.return, modifiers: .command)
            .disabled(room.prompt.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ||
                      (room.backgroundSpec.isEmpty && foreground == nil) ||
                      (!room.backgroundSpec.isEmpty && !options.contains { $0.id == room.backgroundSpec }))
            .accessibilityIdentifier("nativeRoom.dispatch")
        }
        .padding(10)
        .background(Color(nsColor: .controlBackgroundColor), in: RoundedRectangle(cornerRadius: 12))
        .overlay(RoundedRectangle(cornerRadius: 12).strokeBorder(.secondary.opacity(0.25)))
      }
      .onAppear {
        if foreground == nil && room.backgroundSpec.isEmpty, let firstBg = options.first {
          room.backgroundSpec = firstBg.id
        }
      }
    } else {
      HStack {
        Label(sessionText(board.probeFailed ? "mac_room_probeFailed" : "mac_room_selectForeground"),
              systemImage: "person.crop.circle.badge.questionmark")
        Spacer()
        if board.probeFailed {
          Button(sessionText("tree_retry"), action: room.load)
        } else if board.assistants.isEmpty {
          Button(sessionText("mac_room_manageAssistants")) { room.context.navigation.showSettings(.assistants) }
        }
      }
    }
  }
}

@MainActor
struct NativeRoomTreeInspector: View {
  @ObservedObject var room: NativeRoomModel
  let detail: SessionDetail

  private var background: [SupaMecAPI.HarnessSession] {
    let chief = room.context.navigation.chief?.specId
    return (room.board?.runs ?? []).flatMap(\.executions).filter { value in
      guard value.state == .running || value.state == .waiting || value.state == .blocked,
            value.kind != .chief, chief == nil || value.agentSpecId != chief else { return false }
      return value.parentSessionId != nil ||
        (detail.session.foregroundSpecId != nil && value.agentSpecId != detail.session.foregroundSpecId)
    }
  }

  var body: some View {
    let tree = detail.session
    let current = room.context.navigation.rows.first { $0.kind == .assistant && $0.specId == tree.foregroundSpecId }
    VStack(alignment: .leading, spacing: 10) {
      NativeRoomHeading(title: sessionText("tree_foreground"), symbol: "person.crop.circle")
      if tree.remote == true || room.board == nil {
        Text(verbatim: current?.title ?? tree.foregroundSpecId ?? sessionText("tree_default"))
      } else {
        Menu {
          Button(sessionText("tree_default")) { room.setForeground(nil) }
          Divider()
          ForEach(room.board?.assistants ?? [], id: \.id) { assistant in
            Button { room.setForeground(assistant.id) } label: {
              if assistant.id == tree.foregroundSpecId {
                Label(assistant.name, systemImage: "checkmark")
              } else {
                Text(verbatim: assistant.name)
              }
            }
          }
        } label: {
          Text(verbatim: current?.title ?? tree.foregroundSpecId ?? sessionText("tree_default"))
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .disabled(room.busy || room.board?.probeFailed == true)
        .accessibilityLabel(sessionText("tree_foreground"))
        .accessibilityIdentifier("nativeRoom.foreground")
      }
      if let current {
        Button(sessionText("rtui_open_assistant")) { room.context.navigation.open(current.id) }
          .buttonStyle(.link)
      }
    }
    if room.board != nil {
      VStack(alignment: .leading, spacing: 10) {
        NativeRoomHeading(title: sessionText("session_background"), symbol: "square.stack.3d.up")
        let sessions = background
        if sessions.isEmpty {
          Text(sessionText("setup_empty")).foregroundStyle(.secondary)
        }
        ForEach(sessions, id: \.sessionId) { value in
          NativeRoomExecutionLink(execution: value, navigation: room.context.navigation)
        }
      }
    }
  }
}

@MainActor
private struct NativeRoomRunView: View {
  let run: NativeRoomBoard.Run
  @ObservedObject var navigation: SessionNavigation

  var body: some View {
    NativeRoomPanel(tint: run.active ? .accentColor : .secondary) {
      HStack(alignment: .firstTextBaseline) {
        Text(verbatim: run.record.title).font(.headline)
        Spacer()
        NativeRoomStamp(at: run.record.updatedAt)
      }
      if !run.record.goal.isEmpty && run.record.goal != run.record.title {
        Text(verbatim: run.record.goal).textSelection(.enabled).font(.callout)
      }
      if let reason = run.record.blockedReason {
        Label(reason, systemImage: "exclamationmark.triangle").foregroundStyle(.secondary)
      }
      ForEach(run.tasks, id: \.taskId) { task in
        VStack(alignment: .leading, spacing: 3) {
          HStack(alignment: .firstTextBaseline) {
            Image(systemName: task.status == .done ? "checkmark.circle.fill" : "circle")
              .foregroundStyle(task.status == .done ? Color.green : Color.secondary)
              .accessibilityHidden(true)
            Text(verbatim: task.title)
            Spacer(minLength: 2)
            Text(verbatim: status(task.status)).font(.caption).foregroundStyle(.secondary)
          }
          if let summary = task.resultSummary, !summary.isEmpty {
            Text(verbatim: summary).textSelection(.enabled).font(.callout).foregroundStyle(.secondary)
          }
        }
        .accessibilityElement(children: .combine)
      }
      if !run.executions.isEmpty {
        Divider()
        ForEach(run.executions, id: \.sessionId) { execution in
          NativeRoomExecutionLink(execution: execution, navigation: navigation)
        }
      }
    }
  }

  private func status(_ value: SupaMecAPI.HarnessTask.Status) -> String {
    switch value {
    case .open: return sessionText("mac_room_taskOpen")
    case .claimed: return sessionText("mac_room_claimed")
    case .readyForVerification: return sessionText("mac_room_toVerify")
    case .done: return sessionText("rtui_done")
    case .blocked: return sessionText("rtui_blocked")
    case .cancelled: return sessionText("mac_room_cancelled")
    case .undocumented: return sessionText("mac_room_statusUnknown")
    }
  }
}

@MainActor
private struct NativeRoomExecutionLink: View {
  let execution: SupaMecAPI.HarnessSession
  @ObservedObject var navigation: SessionNavigation

  private var status: (String, String, Color) {
    switch execution.state {
    case .running: return (sessionText("rtui_running"), "play.circle.fill", .accentColor)
    case .waiting: return (sessionText("rtui_idle"), "pause.circle", .secondary)
    case .blocked: return (sessionText("rtui_blocked"), "exclamationmark.circle", .orange)
    case .stopped:
      if let exit = execution.exitCode, exit != 0 { return (sessionText("rtui_failed"), "xmark.circle", .red) }
      return (sessionText("rtui_done"), "checkmark.circle", .green)
    case .undocumented: return (sessionText("mac_room_statusUnknown"), "questionmark.circle", .secondary)
    }
  }

  var body: some View {
    let name = execution.agentSpecId.flatMap { id in navigation.rows.first { $0.specId == id }?.title }
    let (label, icon, tint) = status
    Button { navigation.showExecution(execution.sessionId) } label: {
      VStack(alignment: .leading, spacing: 4) {
        HStack(alignment: .firstTextBaseline, spacing: 6) {
          Image(systemName: icon).foregroundStyle(tint).accessibilityHidden(true)
          Text(verbatim: name ?? execution.runtimeId).fontWeight(.medium)
          Spacer(minLength: 2)
          Text(verbatim: label).font(.caption).foregroundStyle(.secondary)
          Image(systemName: "chevron.right").font(.caption).foregroundStyle(.secondary)
        }
        if let summary = execution.summary ?? execution.blockedReason, !summary.isEmpty {
          Text(verbatim: summary).font(.callout).foregroundStyle(.secondary).lineLimit(2)
        }
      }
      .contentShape(Rectangle())
      .multilineTextAlignment(.leading)
    }
    .buttonStyle(.plain)
    .accessibilityHint(sessionText("session_open"))
  }
}
