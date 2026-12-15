import AppKit
import SwiftUI
import UniformTypeIdentifiers

// MARK: - Profile & Avatar Customization Modal (Center-Crop JPEG + Swatches + Gradients)

public struct SuperAgentProfileModal: View {
  @ObservedObject var store: SuperAgentStore
  @ObservedObject var memory: DualBrainMemoryStore
  let onClose: () -> Void

  @State private var draft: SuperProfile = SuperProfile.initial()
  @State private var pendingOwnerJPEG: Data? = nil
  @State private var pendingOwnerPreview: NSImage? = nil
  @State private var pendingAssistantJPEG: Data? = nil
  @State private var pendingAssistantPreview: NSImage? = nil
  @State private var errorHint: String? = nil

  public init(store: SuperAgentStore, onClose: @escaping () -> Void) {
    self.store = store
    self.memory = store.memory
    self.onClose = onClose
  }

  public var body: some View {
    VStack(spacing: 0) {
      HStack {
        Text("头像与身份设定").font(Theme.font(17, .bold))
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
      .padding(.horizontal, 22).padding(.top, 18).padding(.bottom, 12)

      HStack(spacing: 2) {
        ForEach(SuperProfileTab.allCases) { t in
          let active = store.profileTab == t
          Button {
            store.profileTab = t
          } label: {
            Text(verbatim: t.label)
              .font(Theme.font(12.5, active ? .bold : .medium))
              .foregroundStyle(active ? Theme.ink : Theme.muted)
              .frame(maxWidth: .infinity).frame(height: 29)
              .background(active ? Color.white : .clear, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
              .shadow(color: active ? .black.opacity(0.06) : .clear, radius: 2, y: 1)
          }
        }
      }
      .padding(3)
      .background(Color(rgb: 0xf0f0f3), in: RoundedRectangle(cornerRadius: 11, style: .continuous))
      .padding(.horizontal, 22).padding(.bottom, 14)

      Divider()

      ScrollView {
        VStack(alignment: .leading, spacing: 12) {
          if let err = errorHint {
            Text(verbatim: err).font(Theme.font(11.5)).foregroundStyle(Color(rgb: 0xc0352b))
              .padding(9).frame(maxWidth: .infinity, alignment: .leading)
              .background(Color(rgb: 0xfdeeed), in: RoundedRectangle(cornerRadius: 9))
          }
          if store.profileTab == .me {
            meTab
          } else {
            assistantTab
          }
        }
        .padding(22)
      }

      Divider()

      HStack(spacing: 8) {
        Button("恢复默认") {
          memory.resetProfileToDefault()
          loadDraft()
        }
        .font(Theme.font(12, .medium)).foregroundStyle(Theme.muted)
        Spacer()
        Button("取消", action: onClose).modifier(DeskPillStyle())
        Button("保存更改") {
          memory.saveProfile(draft, newOwnerImage: pendingOwnerJPEG, newAssistantImage: pendingAssistantJPEG)
          onClose()
        }
        .font(Theme.font(12.5, .semibold)).foregroundStyle(.white)
        .padding(.horizontal, 16).frame(height: 31)
        .background(Theme.ink, in: Capsule())
      }
      .padding(.horizontal, 22).padding(.vertical, 13)
    }
    .frame(width: 472)
    .frame(minHeight: 460, maxHeight: 640)
    .background(.white, in: RoundedRectangle(cornerRadius: 24, style: .continuous))
    .overlay(RoundedRectangle(cornerRadius: 24, style: .continuous).stroke(Theme.line, lineWidth: 1))
    .shadow(color: .black.opacity(0.22), radius: 34, y: 14)
    .foregroundStyle(Theme.ink)
    .buttonStyle(.plain)
    .onAppear { loadDraft() }
  }

  private func loadDraft() {
    draft = memory.profile
    pendingOwnerJPEG = nil
    pendingOwnerPreview = memory.ownerAvatarImage()
    pendingAssistantJPEG = nil
    pendingAssistantPreview = memory.assistantAvatarImage()
    errorHint = nil
  }

  private var meTab: some View {
    Group {
      tile {
        HStack(spacing: 14) {
          SuperOwnerAvatarPreview(
            profile: draft,
            overrideImage: draft.avatarKind == .file ? pendingOwnerPreview : nil,
            size: 64
          )
          .overlay(Circle().stroke(.white, lineWidth: 2.5))
          .shadow(color: .black.opacity(0.08), radius: 4, y: 2)

          VStack(alignment: .leading, spacing: 7) {
            Text("个人头像").font(Theme.font(13.5, .bold))
            Text("自动居中裁切为 160×160 JPEG，实时同步左侧栏与对话气泡。")
              .font(Theme.font(11)).foregroundStyle(Theme.muted)
            HStack(spacing: 8) {
              Button("上传本地图片…") { pickImage(forAssistant: false) }
                .font(Theme.font(11.5, .semibold)).foregroundStyle(.white)
                .padding(.horizontal, 12).frame(height: 27)
                .background(Theme.ink, in: Capsule())
              if draft.avatarKind == .file {
                Button("移除图片") {
                  draft.avatarKind = .mono
                  pendingOwnerJPEG = nil
                  pendingOwnerPreview = nil
                }
                .font(Theme.font(11.5, .medium)).foregroundStyle(Theme.muted)
              }
            }
          }
        }
      }

      tile {
        VStack(alignment: .leading, spacing: 10) {
          HStack {
            Text("文字缩写（1–2 字）").font(Theme.font(12, .semibold))
            Spacer()
            TextField("我", text: $draft.avatarText)
              .textFieldStyle(.plain)
              .font(Theme.font(13, .bold))
              .multilineTextAlignment(.center)
              .frame(width: 68, height: 28)
              .background(.white, in: RoundedRectangle(cornerRadius: 8))
              .onChange(of: draft.avatarText) { val in
                if val.count > 2 { draft.avatarText = String(val.prefix(2)) }
              }
          }

          Text("纯色预设").font(Theme.font(11.5, .semibold)).foregroundStyle(Theme.muted)
          HStack(spacing: 11) {
            ForEach(SuperProfile.defaultSwatches, id: \.hex) { sw in
              let active = draft.avatarKind == .mono && draft.avatarColorHex.lowercased() == sw.hex.lowercased()
              Button {
                draft.avatarKind = .mono
                draft.avatarColorHex = sw.hex
                pendingOwnerJPEG = nil
              } label: {
                Circle()
                  .fill(SuperImageHelper.color(hex: sw.hex))
                  .frame(width: 28, height: 28)
                  .overlay {
                    if active {
                      Circle().stroke(.white, lineWidth: 2).padding(2)
                      Circle().stroke(Theme.ink, lineWidth: 2).padding(-2)
                    }
                  }
              }
              .help(sw.name)
            }
            Spacer()
          }
          .padding(.vertical, 2)

          Text("柔和渐变预设").font(Theme.font(11.5, .semibold)).foregroundStyle(Theme.muted)
          HStack(spacing: 9) {
            ForEach(OwnerAvatarPreset.allCases) { preset in
              let active = draft.avatarKind == .preset && draft.avatarPreset == preset
              Button {
                draft.avatarKind = .preset
                draft.avatarPreset = preset
                pendingOwnerJPEG = nil
              } label: {
                VStack(spacing: 4) {
                  Circle()
                    .fill(LinearGradient(colors: preset.colors, startPoint: .topLeading, endPoint: .bottomTrailing))
                    .frame(width: 30, height: 30)
                    .overlay {
                      if active {
                        Circle().stroke(.white, lineWidth: 2).padding(2)
                        Circle().stroke(Theme.ink, lineWidth: 2).padding(-2)
                      }
                    }
                  Text(verbatim: preset.label).font(Theme.font(10.5, active ? .bold : .regular)).foregroundStyle(active ? Theme.ink : Theme.muted)
                }
                .frame(maxWidth: .infinity)
                .padding(.vertical, 6)
                .background(active ? Color.white : .clear, in: RoundedRectangle(cornerRadius: 10))
              }
            }
          }
        }
      }

      tile {
        VStack(alignment: .leading, spacing: 9) {
          inputRow("我的称呼", text: $draft.name)
          inputRow("空间标题", text: $draft.title)
          inputRow("角色 / 团队", text: $draft.role)
          inputRow("深度工作时段", text: $draft.rhythm)
        }
      }
    }
  }

  private var assistantTab: some View {
    Group {
      tile {
        HStack(spacing: 14) {
          SuperAssistantAvatarPreview(
            profile: draft,
            overrideImage: draft.assistantAvatarKind == .file ? pendingAssistantPreview : nil,
            size: 64
          )
          .overlay(Circle().stroke(.white, lineWidth: 2.5))
          .shadow(color: .black.opacity(0.08), radius: 4, y: 2)

          VStack(alignment: .leading, spacing: 7) {
            Text("助手头像").font(Theme.font(13.5, .bold))
            Text("实时同步至侧栏卡片、⌘K 命令面板与私人对话气泡。")
              .font(Theme.font(11)).foregroundStyle(Theme.muted)
            HStack(spacing: 8) {
              Button("上传自定义图片…") { pickImage(forAssistant: true) }
                .font(Theme.font(11.5, .semibold)).foregroundStyle(.white)
                .padding(.horizontal, 12).frame(height: 27)
                .background(Theme.ink, in: Capsule())
              if draft.assistantAvatarKind == .file {
                Button("改用内置形象") {
                  draft.assistantAvatarKind = .asset
                  pendingAssistantJPEG = nil
                  pendingAssistantPreview = nil
                }
                .font(Theme.font(11.5, .medium)).foregroundStyle(Theme.muted)
              }
            }
          }
        }
      }

      tile {
        VStack(alignment: .leading, spacing: 8) {
          Text("SupaMec 内置形象").font(Theme.font(11.5, .semibold)).foregroundStyle(Theme.muted)
          HStack(spacing: 8) {
            ForEach(SuperProfile.assistantAssets, id: \.id) { asset in
              let active = draft.assistantAvatarKind == .asset && draft.assistantAvatarAsset == asset.id
              Button {
                draft.assistantAvatarKind = .asset
                draft.assistantAvatarAsset = asset.id
                pendingAssistantJPEG = nil
              } label: {
                VStack(spacing: 5) {
                  DeskAssetAvatar(assetName: asset.id, label: asset.name, color: Theme.agent, size: 38)
                    .overlay {
                      if active {
                        Circle().stroke(Theme.ink, lineWidth: 2).padding(-2)
                      }
                    }
                  Text(verbatim: asset.name).font(Theme.font(10.5, active ? .bold : .regular))
                    .foregroundStyle(active ? Theme.ink : Theme.muted)
                }
                .frame(maxWidth: .infinity)
                .padding(.vertical, 8)
                .background(active ? Color.white : .clear, in: RoundedRectangle(cornerRadius: 11))
              }
            }
          }
        }
      }

      tile {
        VStack(alignment: .leading, spacing: 9) {
          inputRow("助手名称", text: $draft.assistantName)
          inputRow("定位说明", text: $draft.assistantRole)
        }
      }
    }
  }

  private func pickImage(forAssistant: Bool) {
    let panel = NSOpenPanel()
    panel.allowedContentTypes = [.image]
    panel.canChooseFiles = true
    panel.canChooseDirectories = false
    panel.allowsMultipleSelection = false
    panel.prompt = "选择图片"
    guard panel.runModal() == .OK, let url = panel.url else { return }
    do {
      let jpeg = try SuperImageHelper.cropToSquareJPEG(sourceURL: url, targetPixels: 160)
      let preview = NSImage(data: jpeg)
      if forAssistant {
        pendingAssistantJPEG = jpeg
        pendingAssistantPreview = preview
        draft.assistantAvatarKind = .file
      } else {
        pendingOwnerJPEG = jpeg
        pendingOwnerPreview = preview
        draft.avatarKind = .file
      }
      errorHint = nil
    } catch {
      errorHint = error.localizedDescription
    }
  }

  private func tile<Content: View>(@ViewBuilder content: () -> Content) -> some View {
    VStack(alignment: .leading, spacing: 0) {
      content()
    }
    .padding(14)
    .frame(maxWidth: .infinity, alignment: .leading)
    .background(Color(rgb: 0xf2f2f5), in: RoundedRectangle(cornerRadius: 15, style: .continuous))
    .fixedSize(horizontal: false, vertical: true)
  }

  private func inputRow(_ label: String, text: Binding<String>) -> some View {
    HStack(spacing: 10) {
      Text(verbatim: label)
        .font(Theme.font(12, .semibold))
        .foregroundStyle(Theme.muted)
        .frame(width: 84, alignment: .leading)
      TextField(label, text: text)
        .textFieldStyle(.plain)
        .font(Theme.font(12.5))
        .padding(.horizontal, 10).frame(height: 31)
        .background(.white, in: RoundedRectangle(cornerRadius: 8))
    }
  }
}
