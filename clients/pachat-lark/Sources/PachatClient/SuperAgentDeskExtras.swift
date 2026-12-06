import AppKit
import SwiftUI

// MARK: - Sidebar Brand Header Companion (Live SSE Dot + Status Pill + Quick-Approval Popover)

public struct SuperAgentBrandStatusView: View {
  @ObservedObject var inbox: CoreInbox
  @ObservedObject var store: SuperAgentStore
  @ObservedObject var desk: DeskStore

  @State private var popoverOpen = false

  public init(inbox: CoreInbox, store: SuperAgentStore, desk: DeskStore) {
    self.inbox = inbox
    self.store = store
    self.desk = desk
  }

  private var blockedSessions: [SuperSession] {
    store.sessions.filter { $0.status == .blocked || $0.ptyNeedsOtp }
  }

  private var pillStyle: (dot: Color, fg: Color, bg: Color, border: Color, text: String) {
    let blocked = store.blockedSessionsCount
    let working = store.workingSessionsCount
    if blocked > 0 {
      return (Color(rgb: 0xd4892a), Color(rgb: 0x8f530d), Color(rgb: 0xfef6e7), Color(rgb: 0xe8c68e), "\(blocked) 待批")
    }
    if working > 0 {
      return (Theme.agent, Theme.agent, Color(rgb: 0xf4effe), Theme.agent.opacity(0.26), "\(working) 运行")
    }
    return (Theme.green, Theme.muted, Color(rgb: 0xf2f2f5), Color.black.opacity(0.06), desk.pendingCount > 0 ? "\(desk.pendingCount) 待办" : "就绪")
  }

  public var body: some View {
    let style = pillStyle
    HStack(spacing: 6) {
      Circle()
        .fill(inbox.liveOffline ? Color(rgb: 0xd4892a) : Theme.green)
        .frame(width: 7.5, height: 7.5)
        .help(inbox.liveOffline ? "本机 Core 实时事件流重连中" : "本机 Core 实时 SSE 在线")

      Button {
        popoverOpen.toggle()
      } label: {
        HStack(spacing: 4.5) {
          Circle().fill(style.dot).frame(width: 5.5, height: 5.5)
          Text(verbatim: style.text)
            .font(Theme.font(10.5, .bold))
            .foregroundStyle(style.fg)
            .fixedSize()
        }
        .padding(.horizontal, 8)
        .frame(height: 22)
        .background(style.bg, in: Capsule())
        .overlay(Capsule().strokeBorder(style.border, lineWidth: 1))
        .contentShape(Capsule())
      }
      .buttonStyle(.plain)
      .help("运行态速览与待批快捷入口")
      .popover(isPresented: $popoverOpen, arrowEdge: .bottom) {
        companionPopover
      }
    }
  }

  private var companionPopover: some View {
    VStack(alignment: .leading, spacing: 11) {
      HStack {
        Text("运行态速览").font(Theme.font(13, .bold))
        Spacer()
        HStack(spacing: 4) {
          Circle().fill(inbox.liveOffline ? Color(rgb: 0xd4892a) : Theme.green).frame(width: 6, height: 6)
          Text(inbox.liveOffline ? "重连中" : "Core 在线")
            .font(Theme.font(10.5, .semibold))
            .foregroundStyle(inbox.liveOffline ? Color(rgb: 0x9a5b13) : Theme.green)
        }
      }

      HStack(spacing: 8) {
        statTile("待拍板", value: "\(desk.pendingCount)", color: Theme.agent)
        statTile("CLI 待批", value: "\(store.blockedSessionsCount)", color: store.blockedSessionsCount > 0 ? Color(rgb: 0x9a5b13) : Theme.muted)
        statTile("自动化", value: "\(store.activeRoutinesCount)", color: Theme.green)
      }

      if !blockedSessions.isEmpty {
        Divider()
        Text("待审批执行").font(Theme.font(11, .bold)).foregroundStyle(Color(rgb: 0x9a5b13))
        VStack(spacing: 6) {
          ForEach(blockedSessions.prefix(4)) { sess in
            let pendingPerm = sess.turns.compactMap(\.permission).last(where: { $0.decision == nil })
            HStack(spacing: 8) {
              VStack(alignment: .leading, spacing: 1) {
                Text(verbatim: sess.title).font(Theme.font(12, .semibold)).lineLimit(1)
                Text(verbatim: pendingPerm?.command ?? sess.runtimeId)
                  .font(.system(size: 10, design: .monospaced))
                  .foregroundStyle(Theme.muted)
                  .lineLimit(1)
              }
              Spacer(minLength: 4)
              if let perm = pendingPerm {
                Button("放行") {
                  store.resolvePermission(permissionId: perm.id, decision: .once)
                }
                .font(Theme.font(10.5, .semibold)).foregroundStyle(.white)
                .padding(.horizontal, 8).frame(height: 22)
                .background(Theme.ink, in: Capsule())
              }
              Button("查看") {
                popoverOpen = false
                store.openSession(sess.id)
              }
              .font(Theme.font(10.5, .semibold)).foregroundStyle(Theme.agent)
              .padding(.horizontal, 7).frame(height: 22)
              .background(Theme.purple, in: Capsule())
            }
            .padding(8)
            .background(Color(rgb: 0xfef9ef), in: RoundedRectangle(cornerRadius: 10))
            .overlay(RoundedRectangle(cornerRadius: 10).stroke(Color(rgb: 0xe8c68e), lineWidth: 1))
          }
        }
      }

      Divider()
      HStack(spacing: 7) {
        Button("Agent 库") {
          popoverOpen = false
          store.openMe(section: .skills)
        }
        .font(Theme.font(11, .semibold)).foregroundStyle(Theme.agent)
        .padding(.horizontal, 10).frame(height: 25)
        .background(Theme.purple, in: Capsule())

        Button(store.dockCollapsed ? "展开左轨" : "折叠左轨") {
          popoverOpen = false
          store.dockCollapsed.toggle()
        }
        .font(Theme.font(11, .medium)).foregroundStyle(Theme.ink)
        .padding(.horizontal, 10).frame(height: 25)
        .background(Color(rgb: 0xf2f2f5), in: Capsule())

        Spacer()
        Button("设置") {
          popoverOpen = false
          store.openSettings(tab: .general)
        }
        .font(Theme.font(11, .medium)).foregroundStyle(Theme.muted)
      }
    }
    .padding(14)
    .frame(width: 288)
    .background(.white)
    .foregroundStyle(Theme.ink)
    .buttonStyle(.plain)
  }

  private func statTile(_ label: String, value: String, color: Color) -> some View {
    VStack(alignment: .leading, spacing: 2) {
      Text(verbatim: label).font(Theme.font(10)).foregroundStyle(Theme.muted)
      Text(verbatim: value).font(.system(size: 14, weight: .bold, design: .monospaced)).foregroundStyle(color)
    }
    .padding(.horizontal, 9).padding(.vertical, 7)
    .frame(maxWidth: .infinity, alignment: .leading)
    .background(Color(rgb: 0xf5f5f8), in: RoundedRectangle(cornerRadius: 9))
  }
}

// MARK: - Drag-and-Drop / Quick Episode-to-Runtime Dispatch Modal

public struct SuperAgentDispatchModal: View {
  let pending: PendingEpisodeDispatch
  @ObservedObject var store: SuperAgentStore
  @ObservedObject var desk: DeskStore
  let onClose: () -> Void

  @State private var selectedRuntimeId: String = ""
  @State private var cwd: String = ""
  @State private var worktreeBranch: String = ""
  @State private var sandbox: SandboxMode = .readOnly
  @State private var liveMode: Bool = false
  @State private var prompt: String = ""

  public init(pending: PendingEpisodeDispatch, store: SuperAgentStore, desk: DeskStore, onClose: @escaping () -> Void) {
    self.pending = pending
    self.store = store
    self.desk = desk
    self.onClose = onClose
  }

  private var onlineRuntimes: [SuperRuntime] {
    store.runtimes.filter { !$0.hidden && $0.auth == .ok }
  }

  private var runtime: SuperRuntime? {
    store.runtimes.first(where: { $0.id == selectedRuntimeId }) ?? onlineRuntimes.first
  }

  private var host: SuperHost? {
    runtime.flatMap { r in store.hosts.first(where: { $0.id == r.hostId }) }
  }

  private var episode: DeskEpisode? {
    desk.episodes.first(where: { $0.id == pending.episodeId })
  }

  public var body: some View {
    let canCreate = runtime != nil
      && !cwd.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
      && !prompt.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty

    VStack(alignment: .leading, spacing: 14) {
      HStack(spacing: 10) {
        if let rt = runtime {
          CliSpriteIconView(preset: rt.preset, size: 22, reduceMotion: true)
            .frame(width: 34, height: 34)
            .background(Color(rgb: 0xf4effe), in: RoundedRectangle(cornerRadius: 9, style: .continuous))
        }
        VStack(alignment: .leading, spacing: 2) {
          Text("派发事态到 CLI 运行时").font(Theme.font(16, .bold))
          Text("原子创建关联 Session 与 Turn #1，并锁定当前签名知识快照")
            .font(Theme.font(11.5)).foregroundStyle(Theme.muted)
        }
        Spacer()
        Button(action: onClose) {
          Image(systemName: "xmark")
            .font(.system(size: 11.5, weight: .bold))
            .foregroundStyle(Theme.muted)
            .frame(width: 28, height: 28)
            .background(Color(rgb: 0xf2f2f5), in: Circle())
        }
        .keyboardShortcut(.cancelAction)
      }

      if let ep = episode {
        HStack(spacing: 8) {
          Image(systemName: "link").font(.system(size: 11, weight: .semibold)).foregroundStyle(Theme.agent)
          Text(verbatim: ep.title).font(Theme.font(12.5, .bold)).lineLimit(1)
          Spacer()
          if let kw = ep.knowledge {
            Text(verbatim: "\(kw.id)@v\(kw.revision)")
              .font(.system(size: 10, weight: .semibold, design: .monospaced))
              .foregroundStyle(Theme.green)
              .padding(.horizontal, 6).frame(height: 19)
              .background(Color(rgb: 0xe8f3ec), in: Capsule())
          } else {
            Text(verbatim: "rev.\(ep.contextRev)")
              .font(.system(size: 10, design: .monospaced))
              .foregroundStyle(Theme.muted)
          }
        }
        .padding(.horizontal, 12).padding(.vertical, 9)
        .background(Color(rgb: 0xf4effe), in: RoundedRectangle(cornerRadius: 12))
      }

      VStack(alignment: .leading, spacing: 9) {
        HStack(spacing: 8) {
          Text("运行时").font(Theme.font(12, .semibold)).foregroundStyle(Theme.muted).frame(width: 48, alignment: .leading)
          Picker("", selection: $selectedRuntimeId) {
            ForEach(onlineRuntimes) { rt in
              let h = store.hosts.first(where: { $0.id == rt.hostId })?.shortLabel ?? rt.hostId
              Text(verbatim: "\(h) · \(rt.name) (\(rt.channel.rawValue.uppercased()))").tag(rt.id)
            }
          }
          .labelsHidden()
          .onChange(of: selectedRuntimeId) { nextId in
            liveMode = false
            if let nextRt = store.runtimes.first(where: { $0.id == nextId }),
               let firstCwd = nextRt.recentCwds.first {
              cwd = firstCwd
            }
          }
          Spacer()
          if let rt = runtime, let host, host.isLocal && rt.detectedOnDisk {
            HStack(spacing: 2) {
              segPill("演示", active: !liveMode) { liveMode = false }
              segPill("真实 CLI", active: liveMode) { liveMode = true }
            }
            .padding(2)
            .background(Color.black.opacity(0.06), in: Capsule())
          }
        }

        HStack(spacing: 8) {
          Text("目录").font(Theme.font(12, .semibold)).foregroundStyle(Theme.muted).frame(width: 48, alignment: .leading)
          TextField("工作目录 (cwd)", text: $cwd)
            .textFieldStyle(.plain)
            .font(.system(size: 12, design: .monospaced))
            .padding(.horizontal, 10).frame(height: 31)
            .background(.white, in: RoundedRectangle(cornerRadius: 8))
            .overlay(RoundedRectangle(cornerRadius: 8).stroke(Theme.line, lineWidth: 1))
          if host?.isLocal == true {
            Button("选择…") {
              let panel = NSOpenPanel()
              panel.canChooseDirectories = true
              panel.canChooseFiles = false
              panel.allowsMultipleSelection = false
              if panel.runModal() == .OK, let url = panel.url {
                cwd = url.path
              }
            }.modifier(DeskPillStyle())
          }
        }

        HStack(spacing: 8) {
          Text("沙箱").font(Theme.font(12, .semibold)).foregroundStyle(Theme.muted).frame(width: 48, alignment: .leading)
          HStack(spacing: 2) {
            ForEach(SandboxMode.allCases, id: \.self) { m in
              segPill(m.label, active: sandbox == m) { sandbox = m }
            }
          }
          .padding(2)
          .background(Color.black.opacity(0.06), in: Capsule())

          TextField("可选 worktree 分支", text: $worktreeBranch)
            .textFieldStyle(.plain)
            .font(.system(size: 11.5, design: .monospaced))
            .padding(.horizontal, 9).frame(height: 29)
            .background(.white, in: RoundedRectangle(cornerRadius: 8))
            .overlay(RoundedRectangle(cornerRadius: 8).stroke(Theme.line, lineWidth: 1))
        }

        VStack(alignment: .leading, spacing: 4) {
          Text("首轮指令").font(Theme.font(12, .semibold)).foregroundStyle(Theme.muted)
          TextEditor(text: $prompt)
            .font(Theme.font(13))
            .scrollContentBackground(.hidden)
            .padding(8)
            .frame(height: 82)
            .background(.white, in: RoundedRectangle(cornerRadius: 10))
            .overlay(RoundedRectangle(cornerRadius: 10).stroke(Theme.line, lineWidth: 1))
        }
      }
      .padding(14)
      .background(Color(rgb: 0xf2f2f5), in: RoundedRectangle(cornerRadius: 16, style: .continuous))

      if liveMode {
        Text("真实模式将调用本机可执行文件并按你的本地账号计费。")
          .font(Theme.font(11.5)).foregroundStyle(Color(rgb: 0x9a5b13))
          .padding(.horizontal, 10).padding(.vertical, 6)
          .frame(maxWidth: .infinity, alignment: .leading)
          .background(Color(rgb: 0xfef6e7), in: RoundedRectangle(cornerRadius: 8))
      }

      HStack {
        Spacer()
        Button("取消", action: onClose).modifier(DeskPillStyle())
        Button {
          submitDispatch()
        } label: {
          Text(liveMode ? "真实创建并运行" : "创建 Session 与 Turn #1")
            .font(Theme.font(12.5, .semibold)).foregroundStyle(.white)
            .padding(.horizontal, 16).frame(height: 32)
            .background(canCreate ? (liveMode ? Color(rgb: 0x9a5b13) : Theme.ink) : Color(rgb: 0xd0d0d5), in: Capsule())
        }
        .disabled(!canCreate)
      }
    }
    .padding(22)
    .frame(width: 492)
    .background(.white, in: RoundedRectangle(cornerRadius: 24, style: .continuous))
    .overlay(RoundedRectangle(cornerRadius: 24, style: .continuous).stroke(Theme.line, lineWidth: 1))
    .shadow(color: .black.opacity(0.22), radius: 34, y: 14)
    .foregroundStyle(Theme.ink)
    .buttonStyle(.plain)
    .onAppear { seedDefaults() }
  }

  private func segPill(_ title: String, active: Bool, action: @escaping () -> Void) -> some View {
    Button(action: action) {
      Text(verbatim: title)
        .font(Theme.font(11, .semibold))
        .foregroundStyle(active ? Theme.ink : Theme.muted)
        .padding(.horizontal, 9).frame(height: 23)
        .background(active ? Color.white : .clear, in: Capsule())
    }
  }

  private func seedDefaults() {
    selectedRuntimeId = store.runtimes.first(where: { $0.id == pending.runtimeId && $0.auth == .ok })?.id
      ?? onlineRuntimes.first?.id
      ?? pending.runtimeId
    if let rt = store.runtimes.first(where: { $0.id == selectedRuntimeId }) {
      cwd = rt.recentCwds.first ?? FileManager.default.homeDirectoryForCurrentUser.path
    } else {
      cwd = FileManager.default.homeDirectoryForCurrentUser.path
    }
    if let ep = episode {
      let short = ep.title.components(separatedBy: "·").last?.trimmingCharacters(in: .whitespaces) ?? ep.title
      if ep.systemOfRecord == "codebase-mr" {
        prompt = "只读预审「\(short)」的核心 diff 与边界断言，如有需要请发起单测审批。"
        worktreeBranch = "wt/review-\(String(ep.primary.id.prefix(6)).lowercased())"
      } else if ep.systemOfRecord == "lark-approval" {
        prompt = "整理审批单「\(short)」的前置依赖与核验清单（仅只读核查，不代点审批）。"
      } else {
        prompt = "归并核对「\(short)」的关联上下文与最新口径，给出简洁回复建议。"
      }
    }
  }

  private func submitDispatch() {
    guard let rt = runtime else { return }
    let ep = episode
    let snap: [KnowledgeSnapshotRef] = ep?.knowledge.map {
      [KnowledgeSnapshotRef(id: $0.id, rev: $0.revision, hours: $0.hours)]
    } ?? []
    if let created = store.createSession(
      runtimeId: rt.id,
      cwd: cwd,
      prompt: prompt,
      sandbox: sandbox,
      worktreeBranch: worktreeBranch,
      episodeId: ep?.id ?? pending.episodeId,
      episodeTitle: ep?.title,
      knowledgeSnapshot: snap,
      contextRev: ep?.contextRev,
      origin: .userDock,
      liveMode: liveMode
    ) {
      onClose()
      store.openSession(created.id)
    }
  }
}
