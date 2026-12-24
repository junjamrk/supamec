import Foundation
import SupaMecAPI
import SwiftUI
import UniformTypeIdentifiers

private struct NativeAssistantOrigin: Equatable {
  enum Source: Equatable {
    case session
    case obligation(String?)
  }

  let ref: String
  let stream: String?
  let title: String
  let source: Source

  @MainActor
  static func resolve(_ episodeID: String, context: SessionContext, owner: String) async throws -> Self {
    let desk = context.desk
    let episode = desk.episodes.first { $0.id == episodeID || $0.primary.id == episodeID }
    let ref = episode?.primary.id ?? episodeID
    if episode == nil,
       let source = context.navigation.rows.first(where: { $0.owner == owner && $0.id == episodeID }),
       let stream = source.streams?.first {
      return Self(ref: source.id, stream: stream, title: source.title, source: .session)
    }
    let response = try await context.client.send(CoreAPI.getObligation(obligationId: ref))
    guard case let .obligationDetail(detail) = response else { throw NativeAssistantIssue.taskMissing }
    let item: (id: String, owner: String, text: String, streams: [String], version: String?)
    switch detail {
    case .option1(let value):
      item = (value.id, value.owner, value.conclusion, value.streams, value.actionVersion)
    case .option2(let value):
      item = (value.id, value.owner, value.conclusion, value.streams, value.actionVersion)
    case .option3(let value):
      item = (value.id, value.owner, value.conclusion, value.streams, value.actionVersion)
    }
    guard item.id == ref, item.owner == owner else { throw NativeAssistantIssue.taskMissing }
    let linkedStreams = context.navigation.rows
      .filter { $0.owner == owner && $0.episodeIds?.contains(ref) == true }
      .flatMap { $0.streams ?? [] }
    let stream = item.streams.first(where: linkedStreams.contains)
      ?? item.streams.first
      ?? linkedStreams.first { $0 == episode?.primary.entityKey || episode?.primary.sourceNames?[$0] != nil }
    return Self(ref: item.id, stream: stream, title: episode?.title ?? item.text,
                source: .obligation(item.version))
  }
}

private struct NativeAssistantTask: Equatable {
  let prompt: String
  let cwd: String
  let origin: NativeAssistantOrigin?

  fileprivate func prefix(_ value: String, limit: Int) -> String {
    var remaining = limit
    return String(value.prefix { character in
      remaining -= character.utf16.count
      return remaining >= 0
    })
  }

  func request(owner: String) -> HarnessCreateRunRequest {
    let title = origin?.title ?? String(prompt.prefix(while: { !$0.isNewline }))
    return HarnessCreateRunRequest(owner: owner, title: prefix(title, limit: 240),
      goal: prefix(prompt, limit: 4000), originStream: origin?.stream, originRef: origin?.ref)
  }
}

/// The task list and the assistant composer both start an owner-requested run. Keep a retry tied
/// to the same task, run and request instead of creating another worker after a lost response.
@MainActor
private struct NativeAssistantLaunch {
  let task: NativeAssistantTask
  let runID: String
  let requestID = UUID().uuidString

  init(_ input: NativeAssistantTask, owner: String, client: CoreClient) async throws {
    let run = try await client.send(CoreAPI.createHarnessRun(input.request(owner: owner)), serverMessages: true).run
    guard run.owner == owner, !run.runId.isEmpty else { throw NativeAssistantIssue.unconfirmed }
    task = input
    runID = run.runId
  }

  func start(_ target: NativeAssistantTarget, client: CoreClient) async throws -> String {
    let body = HarnessAddAgentRequest(specId: target.specID, cwd: task.cwd.isEmpty ? nil : task.cwd,
      source: .ownerUi, prompt: task.prefix(task.prompt, limit: 16000), autoStart: true, requestId: requestID)
    let result = try await client.send(CoreAPI.spawnHarnessAgent(runId: runID, body),
                                       timeout: 90, serverMessages: true)
    guard let spawned = result.session ?? result.sessions.first, !spawned.sessionId.isEmpty,
          spawned.agentSpecId == target.specID, spawned.runId == runID else {
      throw NativeAssistantIssue.unconfirmed
    }
    return spawned.sessionId
  }
}

/// Mirrors the web queue's pre-check. Each launch schedules work in the harness, never a message to a recipient.
@MainActor
struct NativeDeskPrecheck: View {
  let context: SessionContext
  let pending: [DeskEpisode]
  @State private var busy = false

  var body: some View {
    if !pending.contains(where: { $0.staleReason != nil || $0.job?.status == .running }),
       let assistant = context.navigation.suggestedAssistant, let target = NativeAssistantTarget(assistant) {
      let items = Array(pending.lazy.filter { $0.job == nil && $0.status == .pending }.prefix(3))
      if items.count >= 2 {
        Button(sessionText("desk_strategy_batch", ["n": String(items.count)])) {
          guard !busy else { return }
          busy = true
          Task { await start(items, target: target) }
        }
        .buttonStyle(.borderedProminent)
        .disabled(busy || context.desk.privacyMasked || context.navigation.failed)
        .accessibilityIdentifier("queue.precheck")
      }
    }
  }

  private func start(_ items: [DeskEpisode], target: NativeAssistantTarget) async {
    defer { busy = false }
    let connection = SessionConnection(context, owner: target.owner)
    let desk = context.desk
    func validate(_ item: DeskEpisode) throws {
      try connection.check(context, destination: .desk, writing: true)
      guard desk.subView == .queue, !desk.privacyMasked,
            context.navigation.suggestedAssistant.flatMap(NativeAssistantTarget.init) == target,
            let live = desk.rankedPending.first(where: { $0.id == item.id }),
            live.job == nil, live.staleReason == nil, live.memberVersions == item.memberVersions,
            live.customDraft == item.customDraft else { throw NativeAssistantIssue.changed }
    }
    do {
      for item in items {
        try validate(item)
        // A grouped request contains evidence from every member. Do not pair a newer task with older evidence.
        let origin = try await NativeAssistantOrigin.resolve(item.id, context: context, owner: target.owner)
        for member in item.members {
          let current = member.id == origin.ref ? origin
            : try await NativeAssistantOrigin.resolve(member.id, context: context, owner: target.owner)
          guard current.ref == member.id, current.source == .obligation(member.actionVersion) else {
            throw NativeAssistantIssue.changed
          }
        }
        guard origin.ref == item.primary.id else { throw NativeAssistantIssue.changed }
        let lines = [item.title, ""] + item.wiki.map { "- " + $0.text } + ["", item.customDraft.map { "Draft:\n" + $0 } ?? ""]
        let prompt = lines.joined(separator: "\n").trimmingCharacters(in: .whitespacesAndNewlines)
        let task = NativeAssistantTask(prompt: prompt, cwd: "", origin: origin)
        try validate(item)
        let launch = try await NativeAssistantLaunch(task, owner: target.owner, client: context.client)
        try validate(item)
        _ = try await launch.start(target, client: context.client)
      }
      await desk.refresh()
    } catch {
      guard connection == SessionConnection(context, owner: target.owner) else { return }
      await desk.refresh()
      desk.errorMessage = NativeAssistantIssue.describe(error)
    }
  }
}

@MainActor
struct NativeAssistantLauncher: View {
  let context: SessionContext
  let target: NativeAssistantTarget
  let snapshot: NativeAssistantSnapshot
  let dispatch: PendingEpisodeDispatch?
  let cancel: () -> Void
  let opened: (String) -> Void
  @Binding var prompt: String
  @Binding var directory: String
  @Binding var busy: Bool

  private enum Field: Hashable { case cwd, message }

  @State private var origin: NativeAssistantOrigin?
  @State private var originError: String?
  @State private var attempt = UUID()
  @State private var errorMessage: String?
  @State private var pickingDirectory = false
  @State private var writer = false
  @State private var retry: NativeAssistantLaunch?
  @State private var sending: Task<Void, Never>?
  @FocusState private var focus: Field?

  private var task: NativeAssistantTask {
    NativeAssistantTask(prompt: prompt.trimmingCharacters(in: .whitespacesAndNewlines),
      cwd: directory.trimmingCharacters(in: .whitespacesAndNewlines), origin: origin)
  }

  /// Where Core puts the copy a writing assistant works in: beside the chosen folder (core/workspace/worktree-migration.ts).
  private var writerPlace: String {
    guard !task.cwd.isEmpty else { return sessionText("launch_writer_choose") }
    let folder = URL(fileURLWithPath: (task.cwd as NSString).expandingTildeInPath).standardizedFileURL
    let place = folder.deletingLastPathComponent().appendingPathComponent(".mec-worktrees").path
    return sessionText("launch_writer_place", ["dir": (place as NSString).abbreviatingWithTildeInPath])
  }

  /// web runtime-ui.js draft bar: it is drafting once the owner starts on the folder or the message.
  private var drafting: Bool { dispatch != nil || !prompt.isEmpty || focus != nil }

  var body: some View {
    VStack(alignment: .leading, spacing: 8) {
      HStack(spacing: 6) {
        Text(sessionText(drafting ? "rtui_drafting" : "rtui_new_session")).fontWeight(.semibold)
          .foregroundStyle(drafting ? Theme.agent : Theme.ink)
        Text(sessionText("rtui_draft_hint")).foregroundStyle(.secondary).lineLimit(1)
        Spacer(minLength: 8)
        if drafting {
          Button(sessionText("rtui_cancel_draft")) {
            prompt = ""
            errorMessage = nil
            focus = nil
            if dispatch != nil { cancel() }
          }
          .buttonStyle(.link).foregroundStyle(.secondary)
        }
      }
      .font(.caption)
      if let origin {
        Label(sessionText("rtui_linked_to", ["title": origin.title]), systemImage: "link")
          .font(.caption).lineLimit(1).foregroundStyle(.secondary)
      } else if let originError {
        NativeAssistantNotice(message: originError) { attempt = UUID() }
      } else if dispatch != nil {
        ProgressView().controlSize(.small)
      }
      HStack(spacing: 6) {
        Text(sessionText("rtui_cwd")).font(.caption).foregroundStyle(Theme.muted)
        TextField(sessionText("rtui_choose_dir"), text: $directory)
          .textFieldStyle(.plain).font(.caption.monospaced())
          .focused($focus, equals: .cwd)
          .accessibilityLabel(sessionText("rtui_cwd"))
          .accessibilityIdentifier("assistant.cwd")
        if !snapshot.directories.isEmpty {
          Menu {
            ForEach(snapshot.directories, id: \.self) { path in
              Button(path) { directory = path }
            }
          } label: {
            Image(systemName: "clock")
          }
          .menuStyle(.borderlessButton).menuIndicator(.hidden).fixedSize()
          .help(sessionText("mac_assistant_recent")).accessibilityLabel(sessionText("mac_assistant_recent"))
        }
        Button { pickingDirectory = true } label: { Image(systemName: "folder") }
          .buttonStyle(.borderless)
          .help(sessionText("docs_folder")).accessibilityLabel(sessionText("docs_folder"))
      }
      .padding(.horizontal, 9).frame(height: 26)
      .frame(maxWidth: 320)
      .background(Color(nsColor: .textBackgroundColor), in: RoundedRectangle(cornerRadius: 7))
      .overlay(RoundedRectangle(cornerRadius: 7).stroke(focus == .cwd ? Theme.agent : Theme.line))
      if writer {
        Text(writerPlace).font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
          .accessibilityIdentifier("assistant.writer.place")
      }
      HStack(spacing: 8) {
        TextField(sessionText("rtui_first_message"), text: $prompt)
          .textFieldStyle(.plain)
          .focused($focus, equals: .message)
          .onSubmit(submit)
          .padding(.horizontal, 12).frame(height: 36)
          .background(Color(nsColor: .textBackgroundColor), in: RoundedRectangle(cornerRadius: 9))
          .overlay(RoundedRectangle(cornerRadius: 9).stroke(focus == .message ? Theme.agent : Theme.line))
          .accessibilityIdentifier("assistant.message")
        if busy { ProgressView().controlSize(.small) }
        Button(sessionText("rtui_send_create"), action: submit)
          .buttonStyle(.borderedProminent).controlSize(.large)
          .keyboardShortcut(.return, modifiers: .command)
          .disabled(busy || (dispatch != nil && origin == nil))
          .accessibilityIdentifier("assistant.create")
      }
      if let errorMessage {
        Text(errorMessage).font(.caption).foregroundStyle(.red).fixedSize(horizontal: false, vertical: true)
      }
    }
    .disabled(busy)
    .frame(maxWidth: 820, alignment: .leading)
    .padding(.horizontal, 24).padding(.vertical, 12)
    .frame(maxWidth: .infinity)
    .background(drafting ? Theme.agent.opacity(0.06) : Color.clear)
    .background(.bar)
    .fileImporter(isPresented: $pickingDirectory, allowedContentTypes: [.folder]) { result in
      switch result {
      case .success(let url): directory = url.path
      case .failure(let error): errorMessage = sessionText("mac_assistant_failed", ["message": error.localizedDescription])
      }
    }
    .task(id: target.specID) {
      let spec = try? await context.client.send(CoreAPI.getHarnessSpec(specId: target.specID)).spec
      if !Task.isCancelled { writer = spec?.workspacePermission.map { $0 != "read_only" } ?? false }
    }
    .task(id: attempt) {
      guard let dispatch else { return }
      originError = nil
      do {
        let source = try await NativeAssistantOrigin.resolve(dispatch.episodeId, context: context, owner: target.owner)
        guard target.isCurrent(context) else { return }
        origin = source
        if prompt.isEmpty { prompt = sessionText("session_ask_agent", ["title": source.title]) }
        focus = .message
      } catch {
        guard target.isCurrent(context) else { return }
        originError = error as? CoreError == .missing ? sessionText("mac_assistant_taskMissing") : NativeAssistantIssue.describe(error)
      }
    }
    .onDisappear { sending?.cancel() }
  }

  /// web runtime-ui.js submitDraft: a folder first, then a message.
  private func submit() {
    guard !busy, dispatch == nil || origin != nil else { return }
    let input = task
    if input.cwd.isEmpty {
      errorMessage = sessionText("rtui_need_dir")
      focus = .cwd
    } else if input.prompt.isEmpty {
      errorMessage = sessionText("rtui_need_message")
      focus = .message
    } else if input.prompt.utf16.count > 16000 {
      errorMessage = sessionText("mac_assistant_tooLong", ["n": "16000"])
    } else {
      busy = true
      sending = Task { await launch(input) }
    }
  }

  private func launch(_ input: NativeAssistantTask) async {
    defer { busy = false }
    errorMessage = nil
    guard target.isCurrent(context) else { return }
    do {
      if let dispatch {
        let current = try await NativeAssistantOrigin.resolve(dispatch.episodeId, context: context, owner: target.owner)
        guard current == input.origin else { throw NativeAssistantIssue.taskMissing }
      }
      guard target.isCurrent(context) else { return }
      let launch: NativeAssistantLaunch
      if let retry, retry.task == input {
        launch = retry
      } else {
        launch = try await NativeAssistantLaunch(input, owner: target.owner, client: context.client)
        guard target.isCurrent(context) else { return }
        retry = launch
      }
      let sessionID = try await launch.start(target, client: context.client)
      guard target.isCurrent(context) else { return }
      retry = nil
      prompt = ""
      sending = nil
      await context.refresh()
      guard target.isCurrent(context) else { return }
      opened(sessionID)
    } catch {
      guard target.isCurrent(context) else { return }
      errorMessage = NativeAssistantIssue.describe(error)
    }
  }
}
