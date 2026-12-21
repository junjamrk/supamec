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
        Text(sessionText("profile_heading")).font(Theme.font(17, .bold))
        Spacer()
        Button(action: onClose) {
          Image(systemName: "xmark")
            .font(.system(size: 11.5, weight: .bold))
            .foregroundStyle(Theme.muted)
            .frame(width: 28, height: 28)
            .background(Theme.ink.opacity(0.06), in: Circle())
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
            Text(verbatim: sessionText(t == .me ? "profile_owner" : "profile_assistant"))
              .font(Theme.font(12.5, active ? .bold : .medium))
              .foregroundStyle(active ? Theme.ink : Theme.muted)
              .frame(maxWidth: .infinity).frame(height: 29)
              .background(active ? Theme.surface : .clear, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
              .shadow(color: active ? .black.opacity(0.06) : .clear, radius: 2, y: 1)
          }
        }
      }
      .padding(3)
      .background(Theme.ink.opacity(0.07), in: RoundedRectangle(cornerRadius: 11, style: .continuous))
      .padding(.horizontal, 22).padding(.bottom, 14)

      Divider()

      ScrollView {
        VStack(alignment: .leading, spacing: 12) {
          if let err = errorHint {
            Text(verbatim: err).font(Theme.font(11.5)).foregroundStyle(DeskColors.danger)
              .padding(9).frame(maxWidth: .infinity, alignment: .leading)
              .background(DeskColors.danger.opacity(0.09), in: RoundedRectangle(cornerRadius: 9))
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
        Button(sessionText("profile_reset")) {
          memory.resetProfileToDefault()
          loadDraft()
        }
        .font(Theme.font(12, .medium)).foregroundStyle(Theme.muted)
        Spacer()
        Button(sessionText("btn_cancel"), action: onClose).modifier(DeskPillStyle())
        Button(sessionText("profile_save")) {
          memory.saveProfile(draft, newOwnerImage: pendingOwnerJPEG, newAssistantImage: pendingAssistantJPEG)
          onClose()
        }
        .font(Theme.font(12.5, .semibold)).foregroundStyle(Theme.surface)
        .padding(.horizontal, 16).frame(height: 31)
        .background(Theme.ink, in: Capsule())
      }
      .padding(.horizontal, 22).padding(.vertical, 13)
    }
    .frame(width: 472)
    .frame(minHeight: 460, maxHeight: 640)
    .background(Theme.surface, in: RoundedRectangle(cornerRadius: 24, style: .continuous))
    .overlay(RoundedRectangle(cornerRadius: 24, style: .continuous).stroke(Theme.line, lineWidth: 1))
    .compositingGroup()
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
            Text(sessionText("mac_profile_owner_avatar")).font(Theme.font(13.5, .bold))
            Text(sessionText("mac_profile_crop_hint"))
              .font(Theme.font(11)).foregroundStyle(Theme.muted)
            HStack(spacing: 8) {
              Button(sessionText("profile_upload") + "…") { pickImage(forAssistant: false) }
                .font(Theme.font(11.5, .semibold)).foregroundStyle(Theme.surface)
                .padding(.horizontal, 12).frame(height: 27)
                .background(Theme.ink, in: Capsule())
              if draft.avatarKind == .file {
                Button(sessionText("profile_remove_image")) {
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
            Text(sessionText("profile_initials")).font(Theme.font(12, .semibold))
            Spacer()
            TextField(sessionText("mac_profile_initials_example"), text: $draft.avatarText)
              .textFieldStyle(.plain)
              .font(Theme.font(13, .bold))
              .multilineTextAlignment(.center)
              .frame(width: 68, height: 28)
              .background(Theme.surface, in: RoundedRectangle(cornerRadius: 8))
              .onChange(of: draft.avatarText) { val in
                if val.count > 2 { draft.avatarText = String(val.prefix(2)) }
              }
          }

          Text(sessionText("mac_profile_solid_colors")).font(Theme.font(11.5, .semibold)).foregroundStyle(Theme.muted)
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
              .help(swatchLabel(sw))
            }
            Spacer()
          }
          .padding(.vertical, 2)

          Text(sessionText("profile_gradients")).font(Theme.font(11.5, .semibold)).foregroundStyle(Theme.muted)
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
                  Text(verbatim: gradientLabel(preset))
                    .font(Theme.font(10.5, active ? .bold : .regular)).foregroundStyle(active ? Theme.ink : Theme.muted)
                }
                .frame(maxWidth: .infinity)
                .padding(.vertical, 6)
                .background(active ? Theme.surface : .clear, in: RoundedRectangle(cornerRadius: 10))
              }
            }
          }
        }
      }

      tile {
        VStack(alignment: .leading, spacing: 9) {
          inputRow(sessionText("profile_name"), text: $draft.name)
          inputRow(sessionText("profile_title"), text: $draft.title)
          inputRow(sessionText("profile_role"), text: $draft.role)
          inputRow(sessionText("profile_rhythm"), text: $draft.rhythm)
        }
      }
    }
  }

  private func swatchLabel(_ swatch: (hex: String, name: String)) -> String {
    switch swatch.hex {
    case "#0f766e": return sessionText("profile_teal")
    case "#e04f33": return sessionText("profile_vermilion")
    case "#18181b": return sessionText("profile_ink")
    case "#c86442": return sessionText("profile_clay")
    case "#264673": return sessionText("profile_blue")
    case "#eaa825": return sessionText("profile_ochre")
    default: return swatch.name
    }
  }

  private func gradientLabel(_ preset: OwnerAvatarPreset) -> String {
    switch preset {
    case .aurora: return sessionText("profile_vermilion")
    case .mint: return sessionText("profile_mint")
    case .dusk: return sessionText("profile_dusk")
    case .slate: return sessionText("profile_blue")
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
            Text(sessionText("mac_profile_assistant_avatar")).font(Theme.font(13.5, .bold))
            Text(sessionText("mac_profile_assistant_avatar_hint"))
              .font(Theme.font(11)).foregroundStyle(Theme.muted)
            HStack(spacing: 8) {
              Button(sessionText("profile_upload") + "…") { pickImage(forAssistant: true) }
                .font(Theme.font(11.5, .semibold)).foregroundStyle(Theme.surface)
                .padding(.horizontal, 12).frame(height: 27)
                .background(Theme.ink, in: Capsule())
              if draft.assistantAvatarKind == .file {
                Button(sessionText("profile_restore_asset")) {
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
          Text(sessionText("profile_assets")).font(Theme.font(11.5, .semibold)).foregroundStyle(Theme.muted)
          HStack(spacing: 8) {
            ForEach(SuperProfile.assistantAssets, id: \.id) { asset in
              let active = draft.assistantAvatarKind == .asset && draft.assistantAvatarAsset == asset.id
              let label = asset.id == "hermes" ? sessionText("profile_badge") : asset.name
              Button {
                draft.assistantAvatarKind = .asset
                draft.assistantAvatarAsset = asset.id
                pendingAssistantJPEG = nil
              } label: {
                VStack(spacing: 5) {
                  DeskAssetAvatar(assetName: asset.id, label: label, color: Theme.agent, size: 38)
                    .overlay {
                      if active {
                        Circle().stroke(Theme.ink, lineWidth: 2).padding(-2)
                      }
                    }
                  Text(verbatim: label).font(Theme.font(10.5, active ? .bold : .regular))
                    .foregroundStyle(active ? Theme.ink : Theme.muted)
                }
                .frame(maxWidth: .infinity)
                .padding(.vertical, 8)
                .background(active ? Theme.surface : .clear, in: RoundedRectangle(cornerRadius: 11))
              }
            }
          }
        }
      }

      tile {
        VStack(alignment: .leading, spacing: 9) {
          inputRow(sessionText("profile_assistant_name"), text: $draft.assistantName)
          inputRow(sessionText("profile_assistant_role"), text: $draft.assistantRole)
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
    panel.prompt = sessionText("mac_profile_choose_image")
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
    .background(Theme.ink.opacity(0.06), in: RoundedRectangle(cornerRadius: 15, style: .continuous))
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
        .background(Theme.surface, in: RoundedRectangle(cornerRadius: 8))
    }
  }
}
