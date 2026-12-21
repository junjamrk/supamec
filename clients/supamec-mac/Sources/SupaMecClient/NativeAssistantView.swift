import SupaMecAPI
import SwiftUI

@MainActor
struct NativeAssistantView: View {
  let context: SessionContext
  let session: SessionRecord

  var body: some View {
    if let target = NativeAssistantTarget(session) {
      NativeAssistantWorkbench(context: context, session: session, target: target,
                               navigation: context.navigation, store: context.store, desk: context.desk)
        .id(target)
        .id(ObjectIdentifier(context.client))
    } else {
      NativeAssistantNotice(message: sessionText("session_unavailable")).padding()
    }
  }
}

/// One assistant's panel (web runtime-ui.js renderRuntimeStage): what waits on the owner, its sessions, what was
/// interrupted, where it runs, and the bar that starts a new session. A session opens as its own stage.
@MainActor
private struct NativeAssistantWorkbench: View {
  let context: SessionContext
  let session: SessionRecord
  let target: NativeAssistantTarget
  @ObservedObject var navigation: SessionNavigation
  @ObservedObject var store: SuperAgentStore
  @ObservedObject var desk: DeskStore

  private struct RefreshKey: Equatable {
    let revision: UUID
    let updated: Int
    let attention: Int
  }

  @State private var snapshot: NativeAssistantSnapshot?
  @State private var programs: NativeAssistantPrograms?
  @State private var readError: String?
  @State private var probeError: String?
  @State private var revision = UUID()
  @State private var dispatch: PendingEpisodeDispatch?
  @State private var directory = ""
  @State private var prompt = ""
  @State private var busy = false

  private var incoming: PendingEpisodeDispatch? {
    guard !busy, dispatch == nil, let request = store.pendingDispatch,
          request.specId == target.specID else { return nil }
    return request
  }

  var body: some View {
    VStack(spacing: 0) {
      header
      Divider()
      if let message = readError ?? probeError {
        NativeAssistantNotice(message: message, retry: refresh).padding(12)
      }
      if let snapshot {
        ScrollView {
          VStack(alignment: .leading, spacing: 22) {
            NativeHarnessActions(scope: NativeHarnessScope(
              context: context, connection: SessionConnection(context, owner: target.owner),
              target: .assistant(sessionID: target.sessionID, specID: target.specID)))
              .id(snapshot.blocked.map(\.id))
            NativeSessionResults(context: context, sessionID: target.sessionID)
            sessions(snapshot)
            environment(snapshot.spec)
          }
          .frame(maxWidth: 780, alignment: .leading)
          .padding(.horizontal, 24).padding(.vertical, 20)
          .frame(maxWidth: .infinity)
        }
        Divider()
        NativeAssistantLauncher(
          context: context, target: target, snapshot: snapshot, dispatch: dispatch,
          cancel: { dispatch = nil },
          opened: { id in
            dispatch = nil
            navigation.showExecution(id)
          },
          prompt: $prompt, directory: $directory, busy: $busy
        )
        .id(dispatch?.id)
      } else if readError == nil {
        ProgressView(sessionText("tree_loading")).frame(maxWidth: .infinity, maxHeight: .infinity)
      } else {
        Spacer()
      }
    }
    .background(Color(nsColor: .windowBackgroundColor))
    .task(id: RefreshKey(revision: revision, updated: session.updatedAt, attention: session.attentionCount)) {
      await load()
    }
    .task(id: revision) { await probe() }
    .task(id: incoming) {
      guard target.isCurrent(context), let pending = incoming else { return }
      prompt = ""
      dispatch = pending
      store.pendingDispatch = nil
    }
    .onChange(of: navigation.sheet) { sheet in
      if sheet == nil { refresh() }
    }
  }

  // MARK: Header

  private var header: some View {
    let spec = snapshot?.spec
    let preset = CliPreset(program: spec?.avatar ?? spec?.runtimeId ?? "")
    return HStack(spacing: 12) {
      Group {
        if preset == .custom {
          DeskAssetAvatar(assetName: nil, label: spec?.name ?? session.title, color: Theme.agent, size: 26)
        } else {
          CliSpriteIconView(preset: preset, size: 26)
        }
      }
      .frame(width: 40, height: 40)
      .background(Theme.ink.opacity(0.05), in: RoundedRectangle(cornerRadius: 12))
      .overlay(RoundedRectangle(cornerRadius: 12).stroke(Theme.line))
      .accessibilityHidden(true)
      VStack(alignment: .leading, spacing: 3) {
        HStack(spacing: 7) {
          Text(verbatim: spec?.name ?? session.title).font(.title3.weight(.semibold)).lineLimit(1)
            .accessibilityAddTraits(.isHeader)
          if let spec {
            ViewThatFits(in: .horizontal) {
              HStack(spacing: 6) { badges(spec) }
              HStack(spacing: 6) { badges(spec, version: false) }
            }
          }
        }
        Text(sessionText("rtui_assistant_host", ["host": sessionText("host_this_mac")]))
          .font(.caption).foregroundStyle(.secondary).lineLimit(1)
      }
      Spacer(minLength: 8)
      HStack(spacing: 8) {
        Button { navigation.sheet = .setup(target.specID) } label: {
          Label(sessionText("setup_title"), systemImage: "gearshape")
            .font(Theme.font(12, .semibold)).foregroundStyle(Theme.ink)
            .padding(.horizontal, 12).frame(height: 30)
            .background(Theme.ink.opacity(0.07), in: Capsule())
        }
        .buttonStyle(.plain)
        .help(sessionText("setup_title"))
        .accessibilityIdentifier("setup.open")
        DeskStopButton(desk: desk).buttonStyle(.plain)
        DeskPrivacyButton(desk: desk).buttonStyle(.plain)
      }
      .fixedSize()
    }
    .padding(.horizontal, 18).padding(.vertical, 12)
    .background(.bar)
  }

  @ViewBuilder
  private func badges(_ spec: AgentSpec, version: Bool = true) -> some View {
    if version {
      let number = programs?.probe.runtimes[spec.runtimeId]?.version
      tag(number.map { "v" + $0 } ?? "—", tint: .secondary, mono: true)
    }
    tag("ACP", tint: Theme.agent, mono: true)
    let status = snapshot?.status(available: programs?.available(spec.runtimeId) ?? true) ?? .ready
    tag(sessionText(status.rawValue), tint: status.tint)
  }

  private func tag(_ text: String, tint: Color, mono: Bool = false) -> some View {
    Text(verbatim: text)
      .font(mono ? .caption.monospaced().weight(.medium) : .caption.weight(.semibold))
      .foregroundStyle(tint)
      .lineLimit(1)
      .padding(.horizontal, 7).padding(.vertical, 2)
      .background(tint.opacity(0.12), in: Capsule())
  }

  // MARK: Sections

  private func sectionTitle(_ text: String, dot: Color? = nil) -> some View {
    HStack(spacing: 6) {
      if let dot { Circle().fill(dot).frame(width: 7, height: 7) }
      Text(text).font(.callout.weight(.semibold))
    }
    .accessibilityAddTraits(.isHeader)
  }

  private func sessions(_ data: NativeAssistantSnapshot) -> some View {
    let rows = data.others
    return VStack(alignment: .leading, spacing: 10) {
      ViewThatFits(in: .horizontal) {
        HStack {
          sectionTitle(sessionText("rtui_session_count", ["n": String(rows.count)]))
          Spacer(minLength: 12)
          Text(sessionText("rtui_standalone_hint")).font(.caption).foregroundStyle(.secondary).lineLimit(1)
        }
        VStack(alignment: .leading, spacing: 3) {
          sectionTitle(sessionText("rtui_session_count", ["n": String(rows.count)]))
          Text(sessionText("rtui_standalone_hint")).font(.caption).foregroundStyle(.secondary)
        }
      }
      if rows.isEmpty {
        Text(sessionText("rtui_empty")).font(.callout).foregroundStyle(.secondary)
          .frame(maxWidth: .infinity).padding(18)
          .overlay(RoundedRectangle(cornerRadius: 12).strokeBorder(Theme.line, style: StrokeStyle(lineWidth: 1, dash: [4, 3])))
      }
      ForEach(rows, id: \.id) { execution in
        sessionCard(execution)
      }
    }
  }

  private func sessionCard(_ execution: NativeAssistantExecution) -> some View {
    Button { navigation.showExecution(execution.id) } label: {
      VStack(alignment: .leading, spacing: 6) {
        HStack(spacing: 7) {
          Circle().fill(execution.status.dot).frame(width: 7, height: 7)
            .help(sessionText(execution.status.rawValue))
          Text(verbatim: execution.title).font(.callout.weight(.semibold)).lineLimit(1)
          if let title = linkedTitle(execution) {
            tag(title, tint: Theme.agent)
          } else {
            tag(sessionText("rtui_standalone"), tint: .secondary)
          }
          Spacer(minLength: 8)
          Text(verbatim: sessionText("rtui_turn_count", ["n": String(execution.turns)]) + " · " +
               Self.time(execution.session.updatedAt))
            .font(.caption.monospaced()).foregroundStyle(.secondary).lineLimit(1)
        }
        Text(verbatim: ([execution.session.cwd] + [execution.branch].compactMap { $0 } + [execution.sandbox])
          .joined(separator: " · "))
          .font(.caption.monospaced()).foregroundStyle(.secondary).lineLimit(1).truncationMode(.middle)
      }
      .padding(14).frame(maxWidth: .infinity, alignment: .leading)
      .background(Theme.surface, in: RoundedRectangle(cornerRadius: 14))
      .overlay(RoundedRectangle(cornerRadius: 14).stroke(Theme.line))
      .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
    .accessibilityIdentifier("assistant.session." + execution.id)
  }

  private func environment(_ spec: AgentSpec) -> some View {
    let preset = CliPreset(program: spec.avatar ?? spec.runtimeId)
    let animated = preset == .codex || preset == .claude
    return VStack(alignment: .leading, spacing: 12) {
      HStack {
        Text(sessionText("rtui_environment")).font(.caption.weight(.semibold))
        Spacer(minLength: 8)
        HStack(spacing: 6) {
          if animated { CliSpriteIconView(preset: preset, size: 16) }
          Text(sessionText(animated ? "rtui_animated" : "rtui_static")).foregroundStyle(Theme.muted)
        }
        .font(.caption)
      }
      Grid(alignment: .leading, horizontalSpacing: 24, verticalSpacing: 10) {
        GridRow {
          fact("rtui_binary", spec.command ?? "", mono: true)
          fact("rtui_daemon", sessionText("rtui_daemon_local"))
        }
        GridRow {
          fact("rtui_os_sandbox", programs?.sandboxName(spec.sandboxTier) ?? "")
          fact("rtui_protocol", "ACP · JSON-RPC 2.0", mono: true)
        }
      }
      .padding(12)
      .frame(maxWidth: .infinity, alignment: .leading)
      .background(Theme.ink.opacity(0.04), in: RoundedRectangle(cornerRadius: 10))
    }
    .padding(16)
    .background(Theme.surface, in: RoundedRectangle(cornerRadius: 14))
    .overlay(RoundedRectangle(cornerRadius: 14).stroke(Theme.line))
  }

  private func fact(_ key: String, _ value: String, mono: Bool = false) -> some View {
    VStack(alignment: .leading, spacing: 3) {
      Text(sessionText(key)).foregroundStyle(Theme.muted)
      Text(verbatim: value).font(mono ? .caption.monospaced() : .caption)
        .lineLimit(1).truncationMode(.middle).textSelection(.enabled)
    }
    .font(.caption)
    .frame(maxWidth: .infinity, alignment: .leading)
  }

  /// The to-do a session works on, when the desk still has it (web data/bootstrap.js episode link).
  private func linkedTitle(_ execution: NativeAssistantExecution) -> String? {
    guard let ref = execution.run.originRef else { return nil }
    return context.desk.episodes.first { $0.primary.id == ref }?.title
  }

  private static let timeFormat: DateFormatter = {
    let formatter = DateFormatter()
    formatter.locale = Locale(identifier: "en_US_POSIX")
    formatter.dateFormat = "M/d HH:mm"
    return formatter
  }()

  private static func time(_ milliseconds: Int) -> String {
    timeFormat.string(from: Date(timeIntervalSince1970: Double(milliseconds) / 1000))
  }

  // MARK: Loading

  private func refresh() { revision = UUID() }

  private func probe() async {
    do {
      let value = try await context.client.send(CoreAPI.probeRuntimes(), timeout: 45)
      guard target.isCurrent(context) else { return }
      programs = NativeAssistantPrograms(probe: value)
      probeError = nil
    } catch {
      guard target.isCurrent(context) else { return }
      programs = nil
      probeError = NativeAssistantIssue.describe(error)
    }
  }

  private func load() async {
    while target.isCurrent(context) {
      do {
        async let specs = context.client.send(CoreAPI.listHarnessSpecs())
        async let data = context.client.send(CoreAPI.listHarnessRuns())
        async let approvals = context.client.send(CoreAPI.listHarnessApprovals())
        let next = try await NativeAssistantSnapshot(target: target, specs: specs.specs, data: data,
                                                     approvals: approvals.approvals)
        guard target.isCurrent(context) else { return }
        if snapshot == nil, directory.isEmpty { directory = next.directories.first ?? "" }
        snapshot = next
        readError = nil
        guard next.executions.contains(where: { $0.status == .running || $0.status == .blocked }) else { return }
        try await Task.sleep(for: .seconds(5))
      } catch {
        guard target.isCurrent(context) else { return }
        if error as? CoreError == .missing { snapshot = nil }
        readError = NativeAssistantIssue.describe(error)
        return
      }
    }
  }
}
