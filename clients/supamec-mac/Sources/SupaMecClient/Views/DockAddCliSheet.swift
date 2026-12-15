import SwiftUI

// MARK: - Add CLI / Remote SSH Host Modal

public struct SuperAgentAddCliSheet: View {
  @ObservedObject var store: SuperAgentStore
  @ObservedObject var harness: HarnessCockpitStore
  let onClose: () -> Void

  @State private var hostId = "sh01"
  @State private var hostLabel = "devbox-sh-01"
  @State private var sshTarget = "dev@devbox-sh-01"
  @State private var preset: CliPreset = .codex
  @State private var customName = ""

  public init(store: SuperAgentStore, onClose: @escaping () -> Void) {
    self.store = store
    self.harness = store.harness
    self.onClose = onClose
  }

  public var body: some View {
    let hiddenRuntimes = harness.runtimes.filter(\.hidden)
    VStack(alignment: .leading, spacing: 14) {
      HStack {
        Text("接入 CLI 运行时或远程主机").font(Theme.font(16, .bold))
        Spacer()
        Button {
          onClose()
        } label: {
          Image(systemName: "xmark")
            .font(.system(size: 12, weight: .semibold))
            .foregroundStyle(Theme.muted)
            .frame(width: 28, height: 28)
            .background(Color(rgb: 0xf2f2f5), in: Circle())
        }
        .keyboardShortcut(.cancelAction)
      }

      HStack {
        VStack(alignment: .leading, spacing: 2) {
          Text("扫描本机 macOS CLI").font(Theme.font(13, .semibold))
          let found = harness.runtimes.filter { $0.hostId == "local" && $0.detectedOnDisk }.map(\.name)
          Text(verbatim: found.isEmpty ? "尚未探测到可执行文件（支持 claude / codex / opencode）" : "已探测：\(found.joined(separator: "、"))")
            .font(Theme.font(11.5)).foregroundStyle(found.isEmpty ? Theme.muted : Theme.green)
        }
        Spacer()
        Button("立即扫描") {
          Task {
            await harness.probeLocalCLIs()
            store.showToast("已完成本机 CLI 扫描")
          }
        }.modifier(DeskPillStyle())
      }
      .padding(12)
      .background(Color(rgb: 0xf2f2f5), in: RoundedRectangle(cornerRadius: 14))

      if !hiddenRuntimes.isEmpty {
        VStack(alignment: .leading, spacing: 6) {
          Text("恢复已隐藏的运行时").font(Theme.font(12, .semibold)).foregroundStyle(Theme.muted)
          DeskFlowLayout(spacing: 6, lineSpacing: 6) {
            ForEach(hiddenRuntimes) { rt in
              Button {
                harness.toggleRuntimeHidden(rt.id)
              } label: {
                Text(verbatim: "+ \(rt.id)")
                  .font(.system(size: 11.5, weight: .medium, design: .monospaced))
                  .padding(.horizontal, 10).frame(height: 26)
                  .background(Theme.purple, in: Capsule())
                  .foregroundStyle(Theme.agent)
              }
            }
          }
        }
      }

      Divider()

      Text("新增远程 SSH 主机 / 运行时槽").font(Theme.font(12.5, .bold)).foregroundStyle(Theme.muted)
      VStack(spacing: 8) {
        HStack(spacing: 8) {
          labeledField("主机 ID", text: $hostId)
          labeledField("显示名", text: $hostLabel)
        }
        labeledField("SSH 目标", text: $sshTarget)
        HStack(spacing: 8) {
          Picker("CLI", selection: $preset) {
            Text("Codex").tag(CliPreset.codex)
            Text("Claude").tag(CliPreset.claude)
            Text("OpenCode").tag(CliPreset.opencode)
            Text("自定义 CLI").tag(CliPreset.custom)
          }
          .frame(maxWidth: 190)
          TextField("自定义名称（可选）", text: $customName)
            .textFieldStyle(.plain).font(Theme.font(12.5))
            .padding(.horizontal, 10).frame(height: 30)
            .background(Color(rgb: 0xf2f2f5), in: RoundedRectangle(cornerRadius: 8))
        }
      }

      HStack {
        Spacer()
        Button("取消", action: onClose).modifier(DeskPillStyle())
        Button("添加到左侧轨") {
          harness.addHostOrRuntime(hostId: hostId, hostLabel: hostLabel, sshTarget: sshTarget, preset: preset, name: customName)
          onClose()
        }
        .font(Theme.font(12.5, .semibold)).foregroundStyle(.white)
        .padding(.horizontal, 16).frame(height: 32)
        .background(hostId.trimmingCharacters(in: .whitespaces).isEmpty ? Color(rgb: 0xd0d0d5) : Theme.ink, in: Capsule())
        .disabled(hostId.trimmingCharacters(in: .whitespaces).isEmpty)
      }
      .padding(.top, 4)
    }
    .padding(22)
    .frame(width: 440)
    .background(.white, in: RoundedRectangle(cornerRadius: 24, style: .continuous))
    .overlay(RoundedRectangle(cornerRadius: 24, style: .continuous).stroke(Theme.line, lineWidth: 1))
    .shadow(color: .black.opacity(0.18), radius: 30, y: 12)
    .foregroundStyle(Theme.ink)
    .buttonStyle(.plain)
  }

  private func labeledField(_ label: String, text: Binding<String>) -> some View {
    VStack(alignment: .leading, spacing: 3) {
      Text(label).font(Theme.font(11, .medium)).foregroundStyle(Theme.muted)
      TextField(label, text: text)
        .textFieldStyle(.plain).font(.system(size: 12, design: .monospaced))
        .padding(.horizontal, 10).frame(height: 30)
        .background(Color(rgb: 0xf2f2f5), in: RoundedRectangle(cornerRadius: 8))
    }
  }
}
