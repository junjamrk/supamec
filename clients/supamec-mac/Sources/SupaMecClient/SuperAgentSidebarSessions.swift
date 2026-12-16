import AppKit
import SwiftUI

struct DockRuntimeSlot: View {
  let runtime: SuperRuntime
  let host: SuperHost
  @ObservedObject var store: SuperAgentStore
  @ObservedObject var harness: HarnessCockpitStore
  @ObservedObject var spritePlayer: SpritePlayerCoordinator
  let reduceMotion: Bool
  let spinPhase: Double
  let pulsePhase: Bool

  @State private var hovering = false
  @State private var isDropTarget = false
  @State private var showTelemetry = false
  @State private var hoverTask: Task<Void, Never>?

  private var sessions: [HarnessSession] { harness.sessions(for: runtime.id) }
  private var activeCount: Int { harness.activeCount(for: runtime.id) }
  private var hasBlocked: Bool { sessions.contains { $0.state == .blocked } }
  private var hasWorking: Bool { sessions.contains { $0.state == .running || $0.state == .queued } }
  private var isSelected: Bool {
    switch store.route {
    case .runtime(let id): return id == runtime.id
    case .session(let sid): return sessions.contains { $0.sessionId == sid }
    default: return false
    }
  }

  private var ledColor: Color {
    if runtime.auth == .offline { return Color(rgb: 0xc4c4c9) }
    if hasBlocked || runtime.auth == .loginRequired { return Color(rgb: 0xd4892a) }
    if hasWorking { return Theme.agent }
    return Theme.green
  }

  var body: some View {
    Button {
      hoverTask?.cancel()
      showTelemetry = false
      withAnimation(reduceMotion ? nil : .easeOut(duration: 0.14)) {
        if let blocked = sessions.first(where: { $0.state == .blocked }) {
          store.openSession(blocked.sessionId)
        } else {
          store.openRuntime(runtime.id)
        }
      }
    } label: {
      ZStack {
        ZStack {
          let activeDrop = isDropTarget && runtime.auth == .ok
          RoundedRectangle(cornerRadius: 11, style: .continuous)
            .fill(activeDrop ? Color(rgb: 0xfdece8) : Color.white.opacity(runtime.auth == .offline ? 0.72 : 0.96))
            .shadow(color: .black.opacity((hovering || activeDrop) ? 0.1 : 0.045), radius: (hovering || activeDrop) ? 6 : 2, y: 1)

          if activeDrop {
            RoundedRectangle(cornerRadius: 11, style: .continuous)
              .strokeBorder(Theme.agent, style: StrokeStyle(lineWidth: 1.9, dash: [4, 2.5]))
          } else if hasBlocked {
            RoundedRectangle(cornerRadius: 11, style: .continuous)
              .strokeBorder(
                Color(rgb: 0xd4892a).opacity(reduceMotion ? 0.95 : (pulsePhase ? 0.95 : 0.42)),
                lineWidth: 1.8
              )
          } else if isSelected {
            RoundedRectangle(cornerRadius: 11, style: .continuous)
              .strokeBorder(Theme.ink, lineWidth: 1.7)
          } else {
            RoundedRectangle(cornerRadius: 11, style: .continuous)
              .strokeBorder(Color.black.opacity(hovering ? 0.16 : 0.075), lineWidth: 1)
          }

          if hasWorking && !reduceMotion {
            Circle()
              .trim(from: 0, to: 0.3)
              .stroke(Theme.agent.opacity(0.65), style: StrokeStyle(lineWidth: 1.8, lineCap: .round))
              .frame(width: 34, height: 34)
              .rotationEffect(.degrees(spinPhase))
          }

          CliSpriteIconView(
            preset: runtime.preset,
            size: 26,
            runtimeId: runtime.id,
            coordinator: spritePlayer,
            reduceMotion: reduceMotion,
            muted: runtime.auth == .offline
          )
        }
        .frame(width: 40, height: 40)
        .scaleEffect((isDropTarget && runtime.auth == .ok) && !reduceMotion ? 1.09 : (hovering && !reduceMotion ? 1.04 : 1.0))
        .animation(reduceMotion ? nil : .easeOut(duration: 0.14), value: hovering)
        .animation(reduceMotion ? nil : .easeOut(duration: 0.12), value: isDropTarget)
        .overlay(alignment: .bottomTrailing) {
          Circle()
            .fill(ledColor)
            .frame(width: 9, height: 9)
            .overlay(Circle().stroke(.white, lineWidth: 1.6))
            .offset(x: 2, y: 2)
        }
        .overlay(alignment: .topTrailing) {
          if activeCount > 0 {
            Text(verbatim: "\(activeCount)")
              .font(.system(size: 9.5, weight: .bold))
              .foregroundStyle(.white)
              .padding(.horizontal, 4)
              .frame(minWidth: 16, minHeight: 16)
              .background(Theme.agent, in: Capsule())
              .overlay(Capsule().stroke(.white, lineWidth: 1.3))
              .offset(x: 5, y: -5)
          }
        }
      }
      .frame(width: 64, height: 42)
      .overlay(alignment: .leading) {
        if isSelected {
          Capsule().fill(Theme.ink).frame(width: 4, height: 24).offset(x: 1)
        }
      }
      .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
    .onHover { inside in
      hovering = inside
      spritePlayer.hoverChanged(runtimeId: runtime.id, preset: runtime.preset, inside: inside, reduceMotion: reduceMotion)
      hoverTask?.cancel()
      if inside {
        hoverTask = Task { @MainActor in
          try? await Task.sleep(nanoseconds: 450_000_000)
          if !Task.isCancelled && hovering {
            showTelemetry = true
          }
        }
      } else {
        hoverTask = Task { @MainActor in
          try? await Task.sleep(nanoseconds: 140_000_000)
          if !Task.isCancelled && !hovering {
            showTelemetry = false
          }
        }
      }
    }
    .onDrop(of: [.plainText], isTargeted: $isDropTarget) { providers in
      guard let provider = providers.first else { return false }
      let targetId = runtime.id
      _ = provider.loadObject(ofClass: NSString.self) { reading, _ in
        guard let raw = reading as? String,
              let epId = SuperAgentStore.parseDraggedEpisodeId(raw) else { return }
        Task { @MainActor in
          store.requestDispatch(runtimeId: targetId, episodeId: epId)
        }
      }
      return true
    }
    .popover(isPresented: $showTelemetry, arrowEdge: .trailing) {
      telemetryPopover
    }
    .contextMenu {
      Button("打开运行时与新建会话") { store.openRuntime(runtime.id) }
      Button("在系统终端打开 >_") {
        store.openInSystemTerminal(cwd: runtime.recentCwds.first ?? "~", sshTarget: host.sshTarget)
      }
      if let path = runtime.binaryPath {
        Button("复制可执行路径") {
          NSPasteboard.general.clearContents()
          NSPasteboard.general.setString(path, forType: .string)
          store.showToast("已复制 \(path)")
        }
      }
      Divider()
      Button("设为在线") { harness.toggleRuntimeAuth(runtime.id, auth: .ok) }
      Button("模拟需要登录") { harness.toggleRuntimeAuth(runtime.id, auth: .loginRequired) }
      Button("模拟离线") { harness.toggleRuntimeAuth(runtime.id, auth: .offline) }
      Divider()
      Button("从左侧轨隐藏") { harness.toggleRuntimeHidden(runtime.id) }
    }
  }

  private var telemetryPopover: some View {
    VStack(alignment: .leading, spacing: 9) {
      HStack(spacing: 8) {
        CliSpriteIconView(preset: runtime.preset, size: 22, reduceMotion: true)
        VStack(alignment: .leading, spacing: 1) {
          HStack(spacing: 5) {
            Text(verbatim: runtime.name).font(Theme.font(13, .bold))
            Text(verbatim: runtime.version)
              .font(.system(size: 10.5, design: .monospaced))
              .foregroundStyle(Theme.muted)
          }
          Text(verbatim: "\(host.label) · \(host.latencyMs)ms · \(runtime.channel.rawValue.uppercased())")
            .font(Theme.font(11))
            .foregroundStyle(Theme.muted)
        }
        Spacer(minLength: 6)
        Badge(
          text: runtime.auth == .ok ? "在线" : runtime.auth == .loginRequired ? "需登录" : "离线",
          foreground: runtime.auth == .ok ? Theme.green : runtime.auth == .loginRequired ? Color(rgb: 0x9a5b13) : Theme.muted,
          background: runtime.auth == .ok ? Color(rgb: 0xe8f3ec) : runtime.auth == .loginRequired ? Color(rgb: 0xfef6e7) : Color(rgb: 0xf2f2f5)
        )
      }

      if runtime.detectedOnDisk, let bin = runtime.binaryPath {
        Text(verbatim: "本机已探测：\(bin)")
          .font(.system(size: 10, design: .monospaced))
          .foregroundStyle(Theme.green)
          .lineLimit(1)
          .truncationMode(.middle)
          .padding(.horizontal, 8).padding(.vertical, 4)
          .background(Color(rgb: 0xe8f3ec), in: RoundedRectangle(cornerRadius: 6))
      } else if let hint = runtime.authHint {
        Text(verbatim: hint)
          .font(Theme.font(11))
          .foregroundStyle(Theme.muted)
      }

      HStack(spacing: 6) {
        ForEach(runtime.capabilities.prefix(3)) { cap in
          EnforcementMicroPill(level: cap.enforcement)
        }
        Spacer()
        Text(verbatim: "Session \(sessions.count)")
          .font(.system(size: 10.5, design: .monospaced))
          .foregroundStyle(Theme.muted)
      }

      let worktrees = sessions.compactMap(\.worktreePath)
      if !worktrees.isEmpty {
        VStack(alignment: .leading, spacing: 2) {
          ForEach(worktrees.prefix(2), id: \.self) { wt in
            Text(verbatim: "wt · \(URL(fileURLWithPath: wt).lastPathComponent)")
              .font(.system(size: 10.5, design: .monospaced))
              .foregroundStyle(Theme.agent)
              .lineLimit(1)
          }
        }
      }

      Divider()
      HStack(spacing: 8) {
        Button("新建会话") {
          showTelemetry = false
          store.openRuntime(runtime.id)
        }
        .font(Theme.font(11.5, .semibold))
        .foregroundStyle(.white)
        .padding(.horizontal, 11).frame(height: 25)
        .background(Theme.ink, in: Capsule())

        Button("终端 >_") {
          showTelemetry = false
          store.openInSystemTerminal(cwd: runtime.recentCwds.first ?? "~", sshTarget: host.sshTarget)
        }
        .font(.system(size: 11, weight: .medium, design: .monospaced))
        .foregroundStyle(Theme.ink)
        .padding(.horizontal, 10).frame(height: 25)
        .background(Color(rgb: 0xf2f2f5), in: Capsule())
      }
    }
    .padding(13)
    .frame(width: 268)
    .background(.white)
    .foregroundStyle(Theme.ink)
    .buttonStyle(.plain)
  }
}


// MARK: - Normal Sidebar "活跃 Session" Section (Replaces duplicate static worker rows)

public struct SuperAgentSidebarSessions: View {
  @ObservedObject var store: SuperAgentStore
  @ObservedObject var harness: HarnessCockpitStore
  @ObservedObject var voice: PresenceAndVoiceStore
  let reduceMotion: Bool

  public init(store: SuperAgentStore, reduceMotion: Bool) {
    self.store = store
    self.harness = store.harness
    self.voice = store.voice
    self.reduceMotion = reduceMotion
  }

  public var body: some View {
    let activeHarnessCount = harness.harnessSessions.filter { $0.state == .queued || $0.state == .running || $0.state == .blocked }.count
    VStack(alignment: .leading, spacing: 5) {
      HStack {
        Text(verbatim: activeHarnessCount > 0 ? "活跃 Session · \(activeHarnessCount)" : "活跃 Session")
          .font(Theme.font(11.5, .semibold))
          .foregroundStyle(Theme.muted)
        Spacer()
        Button {
          withAnimation(reduceMotion ? nil : .easeOut(duration: 0.16)) {
            store.openMe(section: .skills)
          }
        } label: {
          Text(verbatim: "Agent 库 (\(harness.specs.count))")
            .font(Theme.font(11.5, .semibold))
            .foregroundStyle(Theme.agent)
        }
        .buttonStyle(.plain)
      }
      .padding(.horizontal, 10)
      .padding(.top, 11)
      .padding(.bottom, 2)

      HStack(spacing: 6) {
        Button {
          voice.setAutopilotObserveOnly(!voice.autopilotObserveOnly)
        } label: {
          HStack(spacing: 5) {
            Circle()
              .fill(voice.autopilotObserveOnly ? Theme.muted : Theme.green)
              .frame(width: 6, height: 6)
            Text(verbatim: voice.autopilotObserveOnly ? "Observe-Only" : "Gate-Protected Live")
              .font(.system(size: 10, weight: .semibold, design: .monospaced))
              .foregroundStyle(voice.autopilotObserveOnly ? Theme.muted : Theme.green)
          }
          .padding(.horizontal, 8).frame(height: 21)
          .background(voice.autopilotObserveOnly ? Color(rgb: 0xf2f2f5) : Color(rgb: 0xe8f3ec), in: Capsule())
        }
        .buttonStyle(.plain)
        .help("切换 Observe-Only 与 Gate-Protected Live 运行模式")
        Spacer()
      }
      .padding(.horizontal, 10)
      .padding(.bottom, 2)

      if voice.meetingDetected || voice.dualTrackAutopilotActive {
        MeetingAutopilotDockCapsule(voice: voice)
          .padding(.horizontal, 8)
          .padding(.bottom, 4)
      }

      if !harness.harnessRuns.isEmpty {
        ForEach(harness.harnessRuns.prefix(3)) { run in
          harnessRunSidebarHeader(run)
          let runSessions = harness.harnessSessions.filter { $0.runId == run.runId }
          ForEach(runSessions.prefix(4)) { hs in
            harnessSessionRow(hs)
          }
        }
      }

      if harness.harnessRuns.isEmpty {
        ForEach(harness.harnessSessions.prefix(6)) { hs in
          harnessSessionRow(hs)
        }
      }
    }
  }

  private func harnessRunSidebarHeader(_ run: HarnessRun) -> some View {
    HStack(spacing: 6) {
      HarnessStateBadge(state: run.state)
      Text(verbatim: run.title.isEmpty ? run.runId : run.title)
        .font(Theme.font(11.5, .bold))
        .foregroundStyle(Theme.ink)
        .lineLimit(1)
      Spacer(minLength: 4)
      if run.state != .stopped {
        Button("Stop") {
          Task { _ = await harness.stopHarnessRun(runId: run.runId) }
        }
        .font(.system(size: 10, weight: .bold))
        .foregroundStyle(Color(rgb: 0xc0352b))
        .padding(.horizontal, 6).frame(height: 18)
        .background(Color(rgb: 0xfdeeed), in: Capsule())
        .buttonStyle(.plain)
      }
    }
    .padding(.horizontal, 10)
    .padding(.vertical, 4)
  }

  private func harnessSessionRow(_ hs: HarnessSession) -> some View {
    let selected = store.route == .session(hs.sessionId)
    let dotColor = HarnessStateBadge.color(for: hs.state)
    return Button {
      withAnimation(reduceMotion ? nil : .easeOut(duration: 0.14)) {
        store.openSession(hs.sessionId)
      }
    } label: {
      VStack(alignment: .leading, spacing: 3) {
        HStack(spacing: 6) {
          Circle().fill(dotColor).frame(width: 6.5, height: 6.5)
          Text(verbatim: "\(hs.role) · \(hs.agentSpecId ?? hs.sessionId)")
            .font(Theme.font(12, .semibold))
            .foregroundStyle(Theme.ink)
            .lineLimit(1)
          Spacer(minLength: 4)
          HarnessStateBadge(sessionState: hs.state)
        }
        Text(verbatim: "\(hs.runtimeId)\(hs.model.isEmpty ? "" : " · \(hs.model)")")
          .font(.system(size: 10.5, design: .monospaced))
          .foregroundStyle(Theme.muted)
          .lineLimit(1)
      }
      .padding(.horizontal, 10)
      .padding(.vertical, 7)
      .frame(maxWidth: .infinity, alignment: .leading)
      .background(selected ? Color.black.opacity(0.065) : Color(rgb: 0xfffaf4).opacity(0.65), in: RoundedRectangle(cornerRadius: 11, style: .continuous))
      .overlay(RoundedRectangle(cornerRadius: 11, style: .continuous).strokeBorder(selected ? Theme.ink.opacity(0.2) : Theme.agent.opacity(0.14), lineWidth: 1))
      .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
  }

}
