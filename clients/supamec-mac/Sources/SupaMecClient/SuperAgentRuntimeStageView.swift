import AppKit
import SwiftUI

// MARK: - Runtime Stage View (Host × CLI + Core Harness Session Launcher)

public struct SuperAgentRuntimeStageView: View {
  let runtimeId: String
  @ObservedObject var store: SuperAgentStore
  @ObservedObject var harness: HarnessCockpitStore
  @ObservedObject var desk: DeskStore
  let onBackToDesk: () -> Void

  @State private var cwd: String = ""
  @State private var workspaceMode: String = "worktree"
  @State private var selectedSpecId: String = ""
  @State private var prompt: String = ""
  @State private var selectedEpisodeId: String = ""
  @State private var launching: Bool = false

  public init(runtimeId: String, store: SuperAgentStore, desk: DeskStore, onBackToDesk: @escaping () -> Void) {
    self.runtimeId = runtimeId
    self.store = store
    self.harness = store.harness
    self.desk = desk
    self.onBackToDesk = onBackToDesk
  }

  private var runtime: SuperRuntime? { harness.runtimes.first { $0.id == runtimeId } }
  private var host: SuperHost? { runtime.flatMap { r in harness.hosts.first { $0.id == r.hostId } } }
  private var isDrafting: Bool { !prompt.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }

  public var body: some View {
    ZStack {
      if let rt = runtime, let host {
        let rtSessions = harness.sessions(for: rt.id)
        VStack(spacing: 0) {
          if desk.frozen { DeskFrozenBanner(desk: desk) }
          header(rt: rt, host: host)
          ScrollView {
            VStack(alignment: .leading, spacing: 20) {
              if rt.auth != .ok {
                authBanner(rt: rt, host: host)
              }
              draftCard(rt: rt, host: host)
              if !harness.harnessRuns.isEmpty || store.isCoreAPIConfigured {
                SuperAgentHarnessCockpitView(store: store, desk: desk, filterRuntimeId: rt.id)
              }
              sessionsSection(rtSessions: rtSessions, rt: rt)
              capabilitiesSection(rt: rt)
            }
            .frame(maxWidth: 820, alignment: .leading)
            .padding(28)
            .frame(maxWidth: .infinity, alignment: .center)
          }
        }
        .onAppear { seedDefaults(rt) }
        .task {
          desk.syncCoreToSuperAgent()
          await harness.refreshHarnessState()
        }
        .onChange(of: runtimeId) { _ in
          prompt = ""
          if let next = harness.runtimes.first(where: { $0.id == runtimeId }) { seedDefaults(next) }
        }
      } else {
        VStack(spacing: 10) {
          Text("未找到该运行时槽").font(Theme.font(15, .bold))
          Button(L10n.text("返回待办", "Back to Tasks"), action: onBackToDesk).modifier(DeskPillStyle())
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
      }
      if desk.privacyMasked { DeskPrivacyOverlay(desk: desk) }
    }
    .background(.white)
    .foregroundStyle(Theme.ink)
    .buttonStyle(.plain)
  }

  private func seedDefaults(_ rt: SuperRuntime) {
    if cwd.isEmpty || !rt.recentCwds.contains(cwd) {
      cwd = rt.recentCwds.first ?? FileManager.default.homeDirectoryForCurrentUser.path
    }
    if selectedSpecId.isEmpty {
      selectedSpecId = harness.specs.first(where: { $0.defaultRuntimeId == rt.id })?.id
        ?? harness.specs.first?.id
        ?? "coder"
    }
  }

  private func header(rt: SuperRuntime, host: SuperHost) -> some View {
    HStack(spacing: 12) {
      ZStack {
        RoundedRectangle(cornerRadius: 11, style: .continuous)
          .fill(Color(rgb: 0xf7f7f9))
          .overlay(RoundedRectangle(cornerRadius: 11, style: .continuous).stroke(Theme.line, lineWidth: 1))
        CliSpriteIconView(preset: rt.preset, size: 24, reduceMotion: true, muted: rt.auth == .offline)
      }
      .frame(width: 40, height: 40)

      VStack(alignment: .leading, spacing: 2) {
        HStack(spacing: 7) {
          Text(verbatim: "\(host.shortLabel) · \(rt.name)").font(Theme.font(18, .bold))
          Badge(text: rt.channel.rawValue.uppercased(), foreground: Theme.agent, background: Theme.purple)
          if rt.detectedOnDisk {
            Badge(text: "已在本机探测", foreground: Theme.green, background: Color(rgb: 0xe8f3ec))
          } else if rt.auth == .loginRequired {
            Badge(text: "需登录", foreground: Color(rgb: 0x9a5b13), background: Color(rgb: 0xfef6e7))
          } else if rt.auth == .offline {
            Badge(text: "离线", foreground: Theme.muted, background: Color(rgb: 0xf2f2f5))
          }
        }
        Text(verbatim: rt.binaryPath ?? "\(host.label) · \(host.latencyMs)ms · \(rt.version)")
          .font(.system(size: 11.5, design: .monospaced))
          .foregroundStyle(Theme.muted)
          .lineLimit(1)
          .truncationMode(.middle)
      }
      Spacer()
      if host.isLocal {
        Button {
          Task {
            await harness.refreshRuntimesFromCore()
            store.showToast("已完成 CLI 运行时探针刷新")
          }
        } label: {
          HStack(spacing: 4) {
            Image(systemName: "arrow.clockwise").font(.system(size: 11, weight: .semibold))
            Text("重新探测").font(Theme.font(12, .medium))
          }
          .padding(.horizontal, 11).frame(height: 30)
          .background(Color(rgb: 0xf4f4f6), in: Capsule())
        }
      }
      Button {
        store.openInSystemTerminal(cwd: cwd.isEmpty ? (rt.recentCwds.first ?? "~") : cwd, sshTarget: host.sshTarget)
      } label: {
        Text(verbatim: "在系统终端打开 >_")
          .font(.system(size: 11.5, weight: .semibold, design: .monospaced))
          .foregroundStyle(Theme.ink)
          .padding(.horizontal, 12).frame(height: 30)
          .background(Color(rgb: 0xf2f2f5), in: Capsule())
      }
      DeskStopButton(desk: desk)
      DeskPrivacyButton(desk: desk)
    }
    .padding(.horizontal, 22)
    .frame(height: 68)
    .overlay(alignment: .bottom) { Rectangle().fill(Theme.line).frame(height: 1) }
  }

  private func authBanner(rt: SuperRuntime, host: SuperHost) -> some View {
    HStack(spacing: 12) {
      Image(systemName: "exclamationmark.triangle.fill")
        .foregroundStyle(Color(rgb: 0xd4892a))
      VStack(alignment: .leading, spacing: 2) {
        Text(verbatim: rt.auth == .loginRequired ? "需要完成认证登录" : "运行时当前离线")
          .font(Theme.font(13, .bold))
        Text(verbatim: rt.authHint ?? "请确认本机 Core 与 CLI 可执行文件状态。")
          .font(Theme.font(11.5)).foregroundStyle(Theme.muted)
      }
      Spacer()
      Button("刷新探针") {
        Task { await harness.refreshRuntimesFromCore() }
      }.modifier(DeskPillStyle())
    }
    .padding(14)
    .background(Color(rgb: 0xfef9ef), in: RoundedRectangle(cornerRadius: 14))
    .overlay(RoundedRectangle(cornerRadius: 14).stroke(Color(rgb: 0xe8c68e), lineWidth: 1))
  }

  private func draftCard(rt: SuperRuntime, host: SuperHost) -> some View {
    let canSend = !launching
      && !cwd.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
      && !prompt.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    return VStack(alignment: .leading, spacing: 12) {
      HStack {
        Text("发起真实 Harness 会话").font(Theme.font(14, .bold))
        Spacer()
        if !harness.specs.isEmpty {
          Picker("", selection: $selectedSpecId) {
            ForEach(harness.specs) { spec in
              Text(verbatim: spec.name).tag(spec.id)
            }
          }
          .labelsHidden()
          .frame(width: 150)
        }
      }

      HStack(spacing: 8) {
        Text("目录").font(Theme.font(12, .medium)).foregroundStyle(Theme.muted).frame(width: 34, alignment: .leading)
        TextField("工作目录 (cwd)", text: $cwd)
          .textFieldStyle(.plain)
          .font(.system(size: 12, design: .monospaced))
          .padding(.horizontal, 10).frame(height: 32)
          .background(.white, in: RoundedRectangle(cornerRadius: 9))
          .overlay(RoundedRectangle(cornerRadius: 9).stroke(Theme.line, lineWidth: 1))
        if host.isLocal {
          Button("选择目录…") {
            let panel = NSOpenPanel()
            panel.canChooseDirectories = true
            panel.canChooseFiles = false
            panel.allowsMultipleSelection = false
            panel.prompt = "选择"
            if panel.runModal() == .OK, let url = panel.url {
              cwd = url.path
            }
          }.modifier(DeskPillStyle())
        }
      }

      HStack(spacing: 10) {
        Text("隔离").font(Theme.font(12, .medium)).foregroundStyle(Theme.muted).frame(width: 34, alignment: .leading)
        HStack(spacing: 2) {
          modePill("Worktree", active: workspaceMode == "worktree") { workspaceMode = "worktree" }
          modePill("Shared", active: workspaceMode == "shared") { workspaceMode = "shared" }
          modePill("None", active: workspaceMode == "none") { workspaceMode = "none" }
        }
        .padding(2)
        .background(Color.black.opacity(0.06), in: Capsule())

        Picker("", selection: $selectedEpisodeId) {
          Text(L10n.text("不关联（独立排错，不注入业务约定）", "Standalone (no linked task)")).tag("")
          ForEach(desk.episodes.prefix(8)) { ep in
            Text(verbatim: ep.title).tag(ep.id)
          }
        }
        .labelsHidden()
        .frame(maxWidth: 320)
      }

      HStack(alignment: .bottom, spacing: 10) {
        TextField("输入首轮指令（将调用 Core /api/harness/runs 创建真实会话）…", text: $prompt, axis: .vertical)
          .lineLimit(1...4)
          .textFieldStyle(.plain)
          .font(Theme.font(13.5))
          .padding(.horizontal, 12).padding(.vertical, 9)
          .background(.white, in: RoundedRectangle(cornerRadius: 12))
          .overlay(RoundedRectangle(cornerRadius: 12).stroke(isDrafting ? Theme.agent : Theme.line, lineWidth: isDrafting ? 1.3 : 1))
          .onSubmit {
            if canSend { Task { await launchSession(rt: rt) } }
          }

        Button {
          Task { await launchSession(rt: rt) }
        } label: {
          HStack(spacing: 5) {
            Text(launching ? "创建中…" : "创建并运行").font(Theme.font(12.5, .semibold))
            Image(systemName: "arrow.up").font(.system(size: 11, weight: .bold))
          }
          .foregroundStyle(.white)
          .padding(.horizontal, 15).frame(height: 36)
          .background(canSend ? Theme.ink : Color(rgb: 0xd0d0d5), in: Capsule())
        }
        .disabled(!canSend)
      }
    }
    .padding(18)
    .background(isDrafting ? Color(rgb: 0xfdece8) : Color(rgb: 0xf8f8fa), in: RoundedRectangle(cornerRadius: 18, style: .continuous))
    .overlay {
      if isDrafting {
        RoundedRectangle(cornerRadius: 18, style: .continuous)
          .strokeBorder(Theme.agent, style: StrokeStyle(lineWidth: 1.3, dash: [5, 3]))
      } else {
        RoundedRectangle(cornerRadius: 18, style: .continuous)
          .strokeBorder(Theme.line, lineWidth: 1)
      }
    }
  }

  private func modePill(_ title: String, active: Bool, action: @escaping () -> Void) -> some View {
    Button(action: action) {
      Text(verbatim: title)
        .font(Theme.font(11, .semibold))
        .foregroundStyle(active ? Theme.ink : Theme.muted)
        .padding(.horizontal, 10).frame(height: 24)
        .background(active ? Color.white : .clear, in: Capsule())
    }
  }

  private func launchSession(rt: SuperRuntime) async {
    launching = true
    defer { launching = false }
    let ep = desk.episodes.first { $0.id == selectedEpisodeId }
    if let created = await harness.launchRuntimeSession(
      runtimeId: rt.id,
      specId: selectedSpecId.isEmpty ? nil : selectedSpecId,
      prompt: prompt,
      title: ep?.title,
      episodeId: ep?.id,
      cwd: cwd,
      workspaceMode: workspaceMode
    ) {
      prompt = ""
      store.openSession(created.sessionId)
    }
  }

  private func sessionsSection(rtSessions: [HarnessSession], rt: SuperRuntime) -> some View {
    VStack(alignment: .leading, spacing: 10) {
      Text(verbatim: "该运行时下的 Harness 会话（\(rtSessions.count)）")
        .font(Theme.font(12.5, .bold))
        .foregroundStyle(Theme.muted)
      if rtSessions.isEmpty {
        Text("尚无已启动 Session。在上方发送首轮指令后将通过 Core /api/harness/runs 原子创建。")
          .font(Theme.font(12.5))
          .foregroundStyle(Theme.muted)
          .padding(16)
          .frame(maxWidth: .infinity, alignment: .leading)
          .background(Color(rgb: 0xf8f8fa), in: RoundedRectangle(cornerRadius: 14))
      } else {
        ForEach(rtSessions) { s in
          HStack(spacing: 12) {
            VStack(alignment: .leading, spacing: 3) {
              HStack(spacing: 6) {
                Text(verbatim: s.summary ?? s.agentSpecId ?? s.role).font(Theme.font(13.5, .semibold))
                HarnessStateBadge(sessionState: s.state)
              }
              Text(verbatim: "\(s.cwd) · \(s.sessionId)")
                .font(.system(size: 11, design: .monospaced))
                .foregroundStyle(Theme.muted)
                .lineLimit(1)
            }
            Spacer()
            if s.state == .stopped || s.state == .failed {
              Button("Resume") {
                Task {
                  _ = await harness.resumeHarnessSession(sessionId: s.sessionId)
                  store.openSession(s.sessionId)
                }
              }
              .font(Theme.font(12, .semibold)).foregroundStyle(Theme.agent)
              .padding(.horizontal, 12).frame(height: 28)
              .background(Theme.purple, in: Capsule())
            } else {
              Button("打开会话") {
                store.openSession(s.sessionId)
              }.modifier(DeskPillStyle())
            }
          }
          .padding(14)
          .background(.white, in: RoundedRectangle(cornerRadius: 14))
          .overlay(RoundedRectangle(cornerRadius: 14).stroke(s.state == .blocked ? Color(rgb: 0xe8c68e) : Theme.line, lineWidth: 1))
        }
      }
    }
  }

  private func capabilitiesSection(rt: SuperRuntime) -> some View {
    VStack(alignment: .leading, spacing: 10) {
      Text("能力与约束级别").font(Theme.font(12.5, .bold)).foregroundStyle(Theme.muted)
      VStack(spacing: 0) {
        ForEach(Array(rt.capabilities.enumerated()), id: \.element.id) { idx, cap in
          HStack(spacing: 12) {
            Text(verbatim: cap.name).font(Theme.font(13, .semibold))
            EnforcementMicroPill(level: cap.enforcement)
            Spacer()
            Text(verbatim: cap.note).font(Theme.font(12)).foregroundStyle(Theme.muted)
          }
          .padding(.horizontal, 14).padding(.vertical, 11)
          if idx < rt.capabilities.count - 1 { Divider().padding(.leading, 14) }
        }
      }
      .background(Color(rgb: 0xf8f8fa), in: RoundedRectangle(cornerRadius: 14))
      .overlay(RoundedRectangle(cornerRadius: 14).stroke(Theme.line, lineWidth: 1))
    }
  }
}
