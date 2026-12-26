import SupaMecAPI
import SwiftUI

/// A code session's page (web runtime-ui.js renderSessionStage): one assistant execution, its turns and its diff.
/// Opening a code session lands here; the back control leads to the worktree room.
@MainActor
struct NativeExecutionPage: View {
  private enum Tab { case chat, diff }

  private enum DiffRead {
    case none
    case loaded(GetHarnessSessionDiffResponse, [ReviewDiffLine])
    case failed(String)
  }

  private struct Shown {
    let execution: NativeHarnessReview.Execution
    let run: SupaMecAPI.HarnessRun
    let status: ExecutionStatus
    let turns: [ExecutionTurn]
    let approval: NativeHarnessReview.Approval?
    let checkpoint: NativeHarnessReview.Checkpoint?
    let helpers: [SupaMecAPI.HarnessSession]
    let detailFailed: Bool
    var session: SupaMecAPI.HarnessSession { execution.session }
  }

  private static let clock: DateFormatter = {
    let format = DateFormatter()
    format.dateFormat = "M/d HH:mm"
    return format
  }()

  let context: SessionContext
  let sessionID: String
  private let owner: String
  private let connection: SessionConnection
  @ObservedObject private var navigation: SessionNavigation
  @ObservedObject private var desk: DeskStore

  @State private var tab = Tab.chat
  @State private var runID: String?
  @State private var review: NativeHarnessReview?
  @State private var diff = DiffRead.none
  @State private var loadError: String?
  @State private var actionError: String?
  @State private var revision = UUID()
  @State private var operation: Task<Void, Never>?
  @State private var draft = ""
  @State private var confirmingStop = false
  @FocusState private var composing: Bool

  init(context: SessionContext, owner: String, sessionID: String) {
    self.context = context
    self.owner = owner
    self.sessionID = sessionID
    connection = SessionConnection(context, owner: owner)
    navigation = context.navigation
    desk = context.desk
  }

  var body: some View {
    let shown = self.shown
    VStack(spacing: 0) {
      header(shown)
      Divider()
      if let shown {
        ScrollView {
          VStack(alignment: .leading, spacing: 14) {
            if tab == .chat { chat(shown) } else { changes(shown) }
          }
          .frame(maxWidth: 772, alignment: .leading)
          .padding(.horizontal, 20).padding(.vertical, 18)
          .frame(maxWidth: .infinity)
        }
        if tab == .chat {
          Divider()
          composer(shown.status)
        }
      } else if let loadError {
        NativeAssistantNotice(message: loadError, retry: { revision = UUID() }).padding(20)
        Spacer()
      } else {
        ProgressView(sessionText("tree_loading")).controlSize(.small).frame(maxWidth: .infinity, maxHeight: .infinity)
      }
    }
    .buttonStyle(.bordered)
    .task(id: revision) { [revision] in await load(revision) }
    .onDisappear { operation?.cancel() }
    .confirmationDialog(sessionText("executionConfirmStop"), isPresented: $confirmingStop, titleVisibility: .visible) {
      Button(sessionText("rtui_stop"), role: .destructive, action: stop)
      Button(sessionText("session_cancel"), role: .cancel) {}
    } message: {
      Text(sessionText("executionStopOneHint", ["name": assistant(shown?.session)?.title ?? shown?.session.agentSpecId ?? ""]))
    }
  }

  private var shown: Shown? {
    guard let review, let execution = review.execution, let run = review.run else { return nil }
    let status = ExecutionStatus(execution.session, approvalPending: !review.approvals.isEmpty)
    let chief = navigation.chief?.specId
    return Shown(
      execution: execution, run: run, status: status,
      turns: ExecutionTurn.turns(review.transcript ?? [], run: run, session: execution.session, status: status),
      approval: review.approvals.first, checkpoint: review.checkpoint,
      helpers: review.sessions.filter {
        $0.parentSessionId == sessionID && $0.kind != .chief && (chief == nil || $0.agentSpecId != chief)
      },
      detailFailed: review.transcript == nil)
  }

  private func assistant(_ session: SupaMecAPI.HarnessSession?) -> SessionRecord? {
    guard let id = session?.agentSpecId else { return nil }
    return navigation.rows.first { $0.kind == .assistant && $0.specId == id }
  }

  // MARK: Header

  private func header(_ shown: Shown?) -> some View {
    ViewThatFits(in: .horizontal) {
      // The subline truncates like the web's, so only the title decides whether the controls share its row.
      HStack(spacing: 12) {
        lead(shown).frame(minWidth: 0, idealWidth: 340, maxWidth: .infinity, alignment: .leading)
        trailing(shown)
      }
      VStack(alignment: .leading, spacing: 8) {
        lead(shown)
        HStack {
          Spacer()
          trailing(shown)
        }
      }
    }
    .padding(.horizontal, 20).padding(.vertical, 12)
  }

  private func lead(_ shown: Shown?) -> some View {
    HStack(spacing: 10) {
      back(shown)
      if let shown {
        VStack(alignment: .leading, spacing: 3) {
          HStack(spacing: 6) {
            Text(verbatim: shown.execution.title).font(Theme.font(18, .bold)).lineLimit(1)
              .accessibilityAddTraits(.isHeader)
            NativeExecutionBadge(text: shown.status.rawValue, tint: tint(shown.status))
            if shown.session.parentSessionId != nil {
              NativeExecutionBadge(text: sessionText("rtui_helper"), tint: .purple)
            }
          }
          Text(verbatim: subline(shown.session))
            .font(.system(size: 11, design: .monospaced)).foregroundStyle(Theme.muted)
            .lineLimit(1).truncationMode(.middle).textSelection(.enabled)
        }
      }
    }
  }

  /// The web's header icon leads back to the worktree room; on the Mac it is a back chevron beside that icon.
  private func back(_ shown: Shown?) -> some View {
    let tree = shown.flatMap { shown in
      navigation.rows.first { $0.kind == .worktree && $0.runIds?.contains(shown.run.runId) == true }
    }
    let assistant = assistant(shown?.session)
    let label = tree.map { sessionText("tree_back_tree") + " · " + $0.title }
      ?? sessionText("rtui_back", ["name": assistant?.title ?? ""])
    return Button {
      navigation.backFromExecution(runID: shown?.run.runId, specID: shown?.session.agentSpecId)
    } label: {
      HStack(spacing: 6) {
        Image(systemName: "chevron.left").font(.system(size: 13, weight: .semibold)).foregroundStyle(Theme.muted)
        if let session = shown?.session {
          CliSpriteIconView(preset: CliPreset(program: session.runtimeId), size: 22)
            .frame(width: 34, height: 34)
            .background(Theme.purple, in: RoundedRectangle(cornerRadius: 11))
        }
      }
      .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
    .help(label)
    .accessibilityLabel(label)
    .accessibilityIdentifier("execution.back")
  }

  private func subline(_ session: SupaMecAPI.HarnessSession) -> String {
    let tier = session.sandboxTier.rawValue
    let sandbox = tier.contains("rw") || tier.contains("egress") ? "workspace_write" : "read_only"
    return [session.agentSpecId ?? session.runtimeId, session.branch ?? session.cwd, sandbox, session.nativeSessionId ?? ""]
      .filter { !$0.isEmpty }.joined(separator: " · ")
  }

  private func trailing(_ shown: Shown?) -> some View {
    HStack(spacing: 8) {
      HStack(spacing: 2) {
        tabButton(.chat, sessionText("rtui_chat"), id: "execution.tab.chat")
        tabButton(.diff, sessionText("rtui_diff") + (shown.flatMap(stats).map { " (\($0))" } ?? ""), id: "execution.tab.diff")
      }
      .padding(3)
      .background(DeskColors.switchTrack, in: Capsule())
      DeskStopButton(desk: desk).buttonStyle(.plain)
      DeskPrivacyButton(desk: desk).buttonStyle(.plain)
    }
    .fixedSize()
  }

  private func tabButton(_ value: Tab, _ label: String, id: String) -> some View {
    let active = tab == value
    return Button { tab = value } label: {
      Text(verbatim: label).font(Theme.font(12, .semibold))
        .foregroundStyle(active ? Theme.ink : Theme.muted)
        .padding(.horizontal, 10).frame(height: 26)
        .background(active ? Theme.surface : Color.clear, in: Capsule())
        .shadow(color: active ? .black.opacity(0.07) : .clear, radius: 2, y: 1)
        .contentShape(Capsule())
    }
    .buttonStyle(.plain)
    .accessibilityAddTraits(active ? .isSelected : [])
    .accessibilityIdentifier(id)
  }

  /// "+14 -2", shown once the diff has lines.
  private func stats(_ shown: Shown) -> String? {
    guard case let .loaded(value, lines) = diff, !lines.isEmpty else { return nil }
    return ExecutionArtifact(value, stat: shown.session.diffStat).stats
  }

  // MARK: Body

  @ViewBuilder private func preamble(_ shown: Shown) -> some View {
    taskStrip(shown.run)
    if shown.detailFailed {
      HStack(spacing: 8) {
        Text(sessionText("tree_failed"))
        Button(sessionText("tree_retry")) { revision = UUID() }.buttonStyle(.link)
      }
      .font(Theme.font(12))
    }
    if let checkpoint = shown.checkpoint {
      NativeCheckpointCard(execution: shown.execution, checkpoint: checkpoint) {
        act(fallback: "checkpoint_failed") { try await $0.perform(.restore(shown.execution, checkpoint)) }
      }
      .id(checkpoint)
    }
    if let actionError { NativeAssistantNotice(message: actionError) }
  }

  @ViewBuilder private func taskStrip(_ run: SupaMecAPI.HarnessRun) -> some View {
    let ref = run.originRef ?? ""
    if !ref.isEmpty, let episode = desk.episodes.first(where: {
      $0.primary.owner == run.owner && ($0.id == ref || $0.primary.id == ref)
    }) {
      HStack(spacing: 10) {
        Text("\(Text(sessionText("rtui_task_prefix")))\(Text(verbatim: episode.title).fontWeight(.bold))").lineLimit(1)
        Spacer(minLength: 8)
        Button(sessionText("rtui_view_draft")) { context.openEpisode(episode.id) }
          .buttonStyle(.link)
          .accessibilityIdentifier("execution.task")
      }
      .font(Theme.font(12))
      .padding(.horizontal, 14).padding(.vertical, 10)
      .background(Theme.agent.opacity(0.05), in: RoundedRectangle(cornerRadius: 12))
      .overlay(RoundedRectangle(cornerRadius: 12).strokeBorder(Theme.agent.opacity(0.2)))
    } else {
      Text("\(Text(sessionText("rtui_unlinked_banner")).fontWeight(.bold))\(Text(sessionText("rtui_link_hint")))")
        .font(Theme.font(12))
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.horizontal, 14).padding(.vertical, 10)
        .background(DeskColors.inset, in: RoundedRectangle(cornerRadius: 12))
        .overlay(RoundedRectangle(cornerRadius: 12).strokeBorder(Theme.muted.opacity(0.5), style: StrokeStyle(lineWidth: 1, dash: [4, 3])))
    }
  }

  @ViewBuilder private func chat(_ shown: Shown) -> some View {
    preamble(shown)
    HStack(spacing: 6) {
      if shown.status.canResume {
        Button(sessionText("rtui_resume")) { resume() }
          .buttonStyle(.borderedProminent)
          .accessibilityIdentifier("execution.resume")
      }
      if !shown.status.ended {
        Button(sessionText("rtui_stop")) { confirmingStop = true }
          .disabled(shown.session.stopRequestedAt != nil)
          .accessibilityIdentifier("execution.stop")
      }
      Spacer(minLength: 8)
      if let branch = shown.session.branch {
        Text(verbatim: branch).font(.system(size: 11, design: .monospaced)).foregroundStyle(Theme.muted).lineLimit(1)
          .padding(.horizontal, 8).padding(.vertical, 3)
          .background(DeskColors.inset, in: Capsule())
      }
    }
    .controlSize(.small)
    .disabled(operation != nil)
    if !shown.helpers.isEmpty { helpers(shown) }
    ForEach(shown.turns) { turn in
      turnCard(turn, shown, last: turn.seq == shown.turns.count)
    }
  }

  private func helpers(_ shown: Shown) -> some View {
    VStack(alignment: .leading, spacing: 8) {
      HStack {
        Text(sessionText("rtui_helpers")).fontWeight(.bold).foregroundStyle(.purple)
        Spacer()
        Text(sessionText("rtui_helper_count", ["n": String(shown.helpers.count)])).foregroundStyle(Theme.muted)
      }
      ForEach(shown.helpers, id: \.sessionId) { child in
        let status = ExecutionStatus(child, approvalPending: false)
        HStack(spacing: 6) {
          Circle().fill(status == .blocked ? DeskColors.warning : status == .working ? Color.purple : Theme.green)
            .frame(width: 7, height: 7).accessibilityHidden(true)
          Button(child.runId == shown.run.runId ? shown.execution.title : child.role) {
            navigation.showExecution(child.sessionId)
          }
          .buttonStyle(.link).fontWeight(.bold)
          Text(verbatim: status.rawValue).foregroundStyle(Theme.muted)
        }
      }
    }
    .font(Theme.font(12))
    .padding(14)
    .background(Color.purple.opacity(0.05), in: RoundedRectangle(cornerRadius: 13))
  }

  private func turnCard(_ turn: ExecutionTurn, _ shown: Shown, last: Bool) -> some View {
    VStack(alignment: .leading, spacing: 10) {
      HStack(spacing: 6) {
        Text(sessionText("rtui_turn", ["n": String(turn.seq)])).font(.system(size: 12, weight: .bold, design: .monospaced))
        NativeExecutionBadge(text: sessionText("rtui_approval"), tint: DeskColors.warning)
          .help(sessionText("rtui_approval_hint"))
        NativeExecutionBadge(text: turn.status.rawValue, tint: tint(turn.status))
        Spacer(minLength: 8)
        Text(verbatim: Self.clock.string(from: Date(timeIntervalSince1970: Double(turn.startedAt) / 1000)))
          .font(.system(size: 11, design: .monospaced)).foregroundStyle(Theme.muted)
      }
      Text(verbatim: turn.prompt).font(Theme.font(14, .semibold)).lineSpacing(3).textSelection(.enabled)
      HStack(spacing: 5) {
        Text(sessionText("rtui_knowledge")).foregroundStyle(Theme.muted)
        NativeExecutionBadge(text: sessionText("rtui_empty_knowledge"))
      }
      .font(Theme.font(12))
      if !turn.steps.isEmpty {
        VStack(alignment: .leading, spacing: 4) {
          ForEach(turn.steps.indices, id: \.self) { index in
            let step = turn.steps[index]
            HStack(alignment: .firstTextBaseline, spacing: 6) {
              Text(verbatim: step.ok ? "✓" : "✕").fontWeight(.bold).foregroundStyle(step.ok ? Theme.green : .red)
              Text(verbatim: step.text).textSelection(.enabled)
            }
          }
        }
        .font(Theme.font(12))
      }
      if turn.status == .running { ProgressView().progressViewStyle(.linear) }
      if last, let approval = shown.approval {
        NativeToolApprovalCard(approval: approval, turn: turn.seq, resolve: { body in
          act(fallback: "mac_settings_approvalFailed") { try await $0.perform(.resolve(approval, body)) }
        })
        .id(approval)
        .disabled(operation != nil)
      }
      if !turn.response.isEmpty {
        Text(verbatim: turn.response).font(Theme.font(13)).lineSpacing(3).textSelection(.enabled)
      }
      if last, case let .loaded(value, _) = diff { artifact(ExecutionArtifact(value, stat: shown.session.diffStat)) }
    }
    .nativeMarketCard()
  }

  private func artifact(_ value: ExecutionArtifact) -> some View {
    HStack(spacing: 8) {
      Text(verbatim: value.title).font(Theme.font(12, .bold)).lineLimit(1)
      Text(verbatim: value.stats).font(.system(size: 10, weight: .semibold, design: .monospaced)).foregroundStyle(Theme.green)
      Text(verbatim: "sha256:" + value.sha).font(.system(size: 10, design: .monospaced)).foregroundStyle(Theme.muted)
        .padding(.horizontal, 6).padding(.vertical, 1)
        .background(Theme.ink.opacity(0.06), in: RoundedRectangle(cornerRadius: 5))
    }
    .padding(.horizontal, 10).padding(.vertical, 6)
    .background(DeskColors.inset, in: RoundedRectangle(cornerRadius: 9))
    .overlay(RoundedRectangle(cornerRadius: 9).strokeBorder(Theme.line))
  }

  @ViewBuilder private func changes(_ shown: Shown) -> some View {
    preamble(shown)
    switch diff {
    case .none:
      DiffReviewView(lines: [], notes: [], stats: nil, comment: { _, _ in }, send: { _ in })
    case .failed(let message):
      NativeAssistantNotice(message: message, retry: { revision = UUID() })
    case let .loaded(value, lines):
      DiffReviewView(lines: lines, notes: value.notes, stats: stats(shown),
                     comment: { line, text in comment(on: line, text, in: value) },
                     send: { note in
                       tab = .chat
                       steer(sessionText("rtui_apply_comment", ["line": String(note.startLine)]) + note.body)
                     })
        .disabled(operation != nil)
    }
  }

  private func composer(_ status: ExecutionStatus) -> some View {
    let text = draft.trimmingCharacters(in: .whitespacesAndNewlines)
    let sendEnabled = !status.ended && !text.isEmpty && operation == nil
    return HStack(spacing: 10) {
      TextField(sessionText(status.ended ? "rtui_ended" : "rtui_steer"), text: $draft)
        .textFieldStyle(.plain)
        .font(Theme.font(13.5))
        .focused($composing)
        .onSubmit { if !status.ended { steer(text) } }
        .disabled(status.ended)
        .accessibilityIdentifier("execution.input")
      Button {
        steer(text)
      } label: {
        Image(systemName: "arrow.up")
          .font(.system(size: 13, weight: .bold))
          .foregroundStyle(sendEnabled ? Theme.surface : .white)
          .frame(width: 30, height: 30)
          .background(sendEnabled ? Theme.ink : Theme.muted.opacity(0.35), in: Circle())
      }
      .buttonStyle(.plain)
      .disabled(!sendEnabled)
      .help(sessionText("session_send"))
      .accessibilityLabel(sessionText("session_send"))
      .accessibilityIdentifier("execution.send")
    }
    .padding(.leading, 16).padding(.trailing, 9).padding(.vertical, 8)
    .background(Theme.surface, in: Capsule())
    .overlay(Capsule().strokeBorder(composing ? Theme.agent : Theme.line, lineWidth: composing ? 1.4 : 1))
    .shadow(color: .black.opacity(0.04), radius: 7, y: 2)
    .frame(maxWidth: 772)
    .padding(.horizontal, 20).padding(.vertical, 12)
    .frame(maxWidth: .infinity)
  }

  private func tint(_ status: ExecutionStatus) -> Color {
    switch status {
    case .blocked: return DeskColors.warning
    case .working: return .purple
    case .done: return Theme.green
    case .idle, .failed: return .secondary
    }
  }

  private func tint(_ status: ExecutionTurn.Status) -> Color {
    switch status {
    case .blocked: return DeskColors.warning
    case .running: return .purple
    case .completed: return Theme.green
    case .failed: return .secondary
    }
  }

  // MARK: Reads

  private func load(_ version: UUID) async {
    do {
      while version == revision && operation == nil {
        let run = try await resolveRun()
        let next = try await NativeHarnessScope(context: context, connection: connection,
                                                target: .execution(runID: run, sessionID: sessionID)).load()
        var read = DiffRead.none
        if next.execution?.session.worktreePath != nil {
          do {
            let value = try await context.client.send(CoreAPI.getHarnessSessionDiff(sessionId: sessionID))
            guard value.sessionId == sessionID, value.runId == run else { throw CoreError.badResponse }
            read = .loaded(value, ReviewDiffLine.parse(value.unifiedDiff))
          } catch {
            try Task.checkCancellation()
            read = .failed(NativeAssistantIssue.describe(error))
          }
        }
        guard version == revision, operation == nil, !Task.isCancelled else { return }
        review = next
        diff = read
        loadError = nil
        guard let session = next.execution?.session else { return }
        context.store.harness.updateReviewedSession(session)
        guard session.state == .running || session.hasLiveExec == true || !next.approvals.isEmpty ||
          next.checkpoint?.phase == .capturing || next.checkpoint?.phase == .reverting else { return }
        try await Task.sleep(for: .seconds(3))
      }
    } catch {
      guard version == revision, operation == nil, !Task.isCancelled else { return }
      loadError = NativeAssistantIssue.describe(error)
    }
  }

  private func resolveRun() async throws -> String {
    if let runID { return runID }
    let data = try await context.client.send(CoreAPI.listHarnessRuns())
    try connection.check(context, destination: .execution(sessionID), writing: false)
    guard let session = data.sessions.first(where: { $0.sessionId == sessionID }),
          data.runs.contains(where: { $0.runId == session.runId && $0.owner == owner }) else { throw CoreError.missing }
    runID = session.runId
    return session.runId
  }

  // MARK: Writes

  /// Runs one owner action; a receipt key shows as a toast, as the web's micro toast does.
  private func act(fallback: String? = nil, _ work: @escaping (NativeHarnessScope) async throws -> String?) {
    guard operation == nil, let runID else { return }
    let scope = NativeHarnessScope(context: context, connection: connection,
                                   target: .execution(runID: runID, sessionID: sessionID))
    actionError = nil
    operation = Task {
      do {
        try scope.check(writing: true)
        if let key = try await work(scope) { context.store.showToast(sessionText(key)) }
      } catch {
        guard !Task.isCancelled else { return }
        actionError = fallback.map { sessionText(NativeHarnessScope.problem(error, fallback: $0)) }
          ?? NativeAssistantIssue.describe(error)
      }
      guard !Task.isCancelled else { return }
      operation = nil
      revision = UUID()
    }
  }

  private func resume() {
    act { _ in
      let result = try await context.client.send(CoreAPI.resumeHarnessSession(sessionId: sessionID),
                                                 timeout: 90, serverMessages: true)
      guard result.ok, result.session.sessionId == sessionID else { throw NativeAssistantIssue.unconfirmed }
      return "rtui_resumed"
    }
  }

  private func stop() {
    act { _ in
      let body = HarnessKillSessionRequest(reason: "owner_ui_kill", cascadeChildren: false)
      let result = try await context.client.send(CoreAPI.killHarnessSession(sessionId: sessionID, body))
      guard result.ok, result.stoppedSessions.contains(where: { $0.sessionId == sessionID }) else {
        throw NativeAssistantIssue.unconfirmed
      }
      return "rtui_stopped"
    }
  }

  private func steer(_ text: String) {
    guard !text.isEmpty else { return }
    act { _ in
      let result = try await context.client.send(
        CoreAPI.steerHarnessSession(sessionId: sessionID, .init(message: text, action: .steer)),
        timeout: 90, serverMessages: true)
      guard result.ok, result.session.sessionId == sessionID else { throw NativeAssistantIssue.unconfirmed }
      if draft.trimmingCharacters(in: .whitespacesAndNewlines) == text { draft = "" }
      return nil
    }
  }

  private func comment(on line: ReviewDiffLine, _ text: String, in value: GetHarnessSessionDiffResponse) {
    guard let anchor = line.anchor else { return }
    // Core files a note under a path; a diff without file rows has one only when it changes one file.
    let file = line.file ?? (value.files.count == 1 ? value.files[0].path : nil)
    act { _ in
      let request = HarnessDiffNoteCreateRequest(filePath: file, startLine: anchor, endLine: anchor, body: text,
                                                 diffIdentity: value.diffIdentity)
      let note = try await context.client.send(CoreAPI.createHarnessDiffNote(sessionId: sessionID, request)).note
      guard note.sessionId == sessionID, note.startLine == anchor, !note.noteId.isEmpty else {
        throw NativeAssistantIssue.unconfirmed
      }
      return nil
    }
  }
}
