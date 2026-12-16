import AppKit
import SwiftUI

// MARK: - Quick Episode-to-Runtime Harness Dispatch Modal

public struct SuperAgentDispatchModal: View {
  let pending: PendingEpisodeDispatch
  @ObservedObject var store: SuperAgentStore
  @ObservedObject var harness: HarnessCockpitStore
  @ObservedObject var desk: DeskStore
  let onClose: () -> Void

  @State private var selectedRuntimeId: String = ""
  @State private var selectedSpecId: String = ""
  @State private var cwd: String = ""
  @State private var workspaceMode: String = "worktree"
  @State private var prompt: String = ""
  @State private var submitting: Bool = false

  public init(pending: PendingEpisodeDispatch, store: SuperAgentStore, desk: DeskStore, onClose: @escaping () -> Void) {
    self.pending = pending
    self.store = store
    self.harness = store.harness
    self.desk = desk
    self.onClose = onClose
  }

  private var availableRuntimes: [SuperRuntime] {
    let visible = harness.runtimes.filter { !$0.hidden }
    let online = visible.filter { $0.auth == .ok }
    return online.isEmpty ? visible : online
  }

  private var runtime: SuperRuntime? {
    harness.runtimes.first(where: { $0.id == selectedRuntimeId }) ?? availableRuntimes.first
  }

  private var host: SuperHost? {
    runtime.flatMap { r in harness.hosts.first(where: { $0.id == r.hostId }) }
  }

  private var episode: DeskEpisode? {
    desk.episodes.first(where: { $0.id == pending.episodeId })
  }

  public var body: some View {
    let canCreate = runtime != nil
      && !submitting
      && !cwd.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
      && !prompt.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty

    VStack(alignment: .leading, spacing: 14) {
      HStack(spacing: 10) {
        if let rt = runtime {
          CliSpriteIconView(preset: rt.preset, size: 22, reduceMotion: true)
            .frame(width: 34, height: 34)
            .background(Color(rgb: 0xfdece8), in: RoundedRectangle(cornerRadius: 9, style: .continuous))
        }
        VStack(alignment: .leading, spacing: 2) {
          Text(L10n.text("派发事项到 CLI 运行环境", "Dispatch Task to CLI Runtime")).font(Theme.font(16, .bold))
          Text(L10n.text("通过 Core 创建执行会话与 Worktree 隔离工作区", "Creates a Core run with an isolated worktree"))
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
          Text(verbatim: "rev.\(ep.contextRev)")
            .font(.system(size: 10, design: .monospaced))
            .foregroundStyle(Theme.muted)
        }
        .padding(.horizontal, 12).padding(.vertical, 9)
        .background(Color(rgb: 0xfdece8), in: RoundedRectangle(cornerRadius: 12))
      }

      VStack(alignment: .leading, spacing: 9) {
        HStack(spacing: 8) {
          Text("运行时").font(Theme.font(12, .semibold)).foregroundStyle(Theme.muted).frame(width: 48, alignment: .leading)
          Picker("", selection: $selectedRuntimeId) {
            ForEach(availableRuntimes) { rt in
              let h = harness.hosts.first(where: { $0.id == rt.hostId })?.shortLabel ?? rt.hostId
              Text(verbatim: "\(h) · \(rt.name) (\(rt.channel.rawValue.uppercased()))").tag(rt.id)
            }
          }
          .labelsHidden()
          .onChange(of: selectedRuntimeId) { nextId in
            if let nextRt = harness.runtimes.first(where: { $0.id == nextId }),
               let firstCwd = nextRt.recentCwds.first {
              cwd = firstCwd
            }
          }
          Spacer()
          if !harness.specs.isEmpty {
            Picker("", selection: $selectedSpecId) {
              ForEach(harness.specs) { spec in
                Text(verbatim: spec.name).tag(spec.id)
              }
            }
            .labelsHidden()
            .frame(width: 140)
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
          Text("隔离").font(Theme.font(12, .semibold)).foregroundStyle(Theme.muted).frame(width: 48, alignment: .leading)
          HStack(spacing: 2) {
            segPill("Worktree", active: workspaceMode == "worktree") { workspaceMode = "worktree" }
            segPill("Shared", active: workspaceMode == "shared") { workspaceMode = "shared" }
            segPill("None", active: workspaceMode == "none") { workspaceMode = "none" }
          }
          .padding(2)
          .background(Color.black.opacity(0.06), in: Capsule())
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

      HStack {
        Spacer()
        Button("取消", action: onClose).modifier(DeskPillStyle())
        Button {
          Task { await submitDispatch() }
        } label: {
          Text(submitting ? "创建中…" : "发起 Harness Run")
            .font(Theme.font(12.5, .semibold)).foregroundStyle(.white)
            .padding(.horizontal, 16).frame(height: 32)
            .background(canCreate ? Theme.ink : Color(rgb: 0xd0d0d5), in: Capsule())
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
    selectedRuntimeId = harness.runtimes.first(where: { $0.id == pending.runtimeId && $0.auth == .ok })?.id
      ?? availableRuntimes.first?.id
      ?? pending.runtimeId
    selectedSpecId = harness.specs.first?.id ?? "coder"
    if let rt = harness.runtimes.first(where: { $0.id == selectedRuntimeId }) {
      cwd = rt.recentCwds.first ?? FileManager.default.homeDirectoryForCurrentUser.path
    } else {
      cwd = FileManager.default.homeDirectoryForCurrentUser.path
    }
    if let ep = episode {
      let short = ep.title.components(separatedBy: "·").last?.trimmingCharacters(in: .whitespaces) ?? ep.title
      if ep.systemOfRecord == "codebase-mr" {
        prompt = "只读预审「\(short)」的核心 diff 与边界断言，如有需要请发起单测审批。"
      } else if ep.systemOfRecord == "lark-approval" {
        prompt = "整理审批单「\(short)」的前置依赖与核验清单（仅只读核查，不代点审批）。"
      } else {
        prompt = "归并核对「\(short)」的关联上下文与最新口径，给出简洁回复建议。"
      }
    }
  }

  private func submitDispatch() async {
    guard let rt = runtime else { return }
    submitting = true
    defer { submitting = false }
    let ep = episode
    if let created = await harness.launchRuntimeSession(
      runtimeId: rt.id,
      specId: selectedSpecId.isEmpty ? nil : selectedSpecId,
      prompt: prompt,
      title: ep?.title,
      episodeId: ep?.id ?? pending.episodeId,
      cwd: cwd,
      workspaceMode: workspaceMode
    ) {
      onClose()
      store.openSession(created.sessionId)
    }
  }
}
