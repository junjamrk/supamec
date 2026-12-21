import AppKit
import SwiftUI
import UniformTypeIdentifiers

// MARK: - SupaMec 40×24 Capsule Toggle

public struct SupaMecCapsuleToggle: View {
  @Binding var isOn: Bool
  var reduceMotion: Bool = false

  public init(isOn: Binding<Bool>, reduceMotion: Bool = false) {
    self._isOn = isOn
    self.reduceMotion = reduceMotion
  }

  public var body: some View {
    Button {
      if reduceMotion {
        isOn.toggle()
      } else {
        withAnimation(.easeOut(duration: 0.16)) { isOn.toggle() }
      }
    } label: {
      ZStack(alignment: isOn ? .trailing : .leading) {
        Capsule()
          .fill(isOn ? Theme.ink : Theme.muted.opacity(0.35))
          .frame(width: 40, height: 24)
        Circle()
          .fill(Theme.surface)
          .frame(width: 20, height: 20)
          .shadow(color: .black.opacity(0.14), radius: 1.5, y: 0.8)
          .padding(2)
      }
      .contentShape(Capsule())
    }
    .buttonStyle(.plain)
    .accessibilityAddTraits(.isButton)
  }
}

// MARK: - Settings Bridge from Host Shell (DesktopPreferences + Core Workspace)

/// Everything the host app owns (macOS login item, notification permission, download folder,
/// updates and diagnostics) reaches the one settings surface through this bridge.
public struct SuperSettingsBridge {
  public var showInMenuBar: Binding<Bool>
  public var notifications: Bool
  public var sound: Binding<Bool>
  public var expandLongMessages: Binding<Bool>
  public var language: Binding<String>
  public var messageFontSize: Binding<Double>
  public var reduceMotion: Binding<Bool>
  public var strictHideOnResign: Bool
  public var coreURL: String
  public var accountID: String?
  public var versionLabel: String
  public var onToggleNotifications: (Bool) -> Void
  public var onToggleStrictHide: () -> Void
  public var onResetDemo: () -> Void
  /// Notifications are switched off for SupaMec in System Settings.
  public var notificationsBlocked: Bool
  public var onOpenNotificationSettings: (() -> Void)?
  public var openAtLogin: Binding<Bool>?
  public var openAtLoginNeedsApproval: Bool
  public var onApproveLoginItem: (() -> Void)?
  public var downloadFolder: String?
  public var onChooseDownloadFolder: (() -> Void)?
  public var errorMessage: String?
  /// Host-rendered updates and diagnostics, shown in the About tab.
  public var about: AnyView?

  public init(
    showInMenuBar: Binding<Bool>,
    notifications: Bool,
    sound: Binding<Bool>,
    expandLongMessages: Binding<Bool>,
    language: Binding<String>,
    messageFontSize: Binding<Double>,
    reduceMotion: Binding<Bool>,
    strictHideOnResign: Bool,
    coreURL: String,
    accountID: String?,
    versionLabel: String,
    onToggleNotifications: @escaping (Bool) -> Void,
    onToggleStrictHide: @escaping () -> Void,
    onResetDemo: @escaping () -> Void,
    notificationsBlocked: Bool = false,
    onOpenNotificationSettings: (() -> Void)? = nil,
    openAtLogin: Binding<Bool>? = nil,
    openAtLoginNeedsApproval: Bool = false,
    onApproveLoginItem: (() -> Void)? = nil,
    downloadFolder: String? = nil,
    onChooseDownloadFolder: (() -> Void)? = nil,
    errorMessage: String? = nil,
    about: AnyView? = nil
  ) {
    self.showInMenuBar = showInMenuBar
    self.notifications = notifications
    self.sound = sound
    self.expandLongMessages = expandLongMessages
    self.language = language
    self.messageFontSize = messageFontSize
    self.reduceMotion = reduceMotion
    self.strictHideOnResign = strictHideOnResign
    self.coreURL = coreURL
    self.accountID = accountID
    self.versionLabel = versionLabel
    self.onToggleNotifications = onToggleNotifications
    self.onToggleStrictHide = onToggleStrictHide
    self.onResetDemo = onResetDemo
    self.notificationsBlocked = notificationsBlocked
    self.onOpenNotificationSettings = onOpenNotificationSettings
    self.openAtLogin = openAtLogin
    self.openAtLoginNeedsApproval = openAtLoginNeedsApproval
    self.onApproveLoginItem = onApproveLoginItem
    self.downloadFolder = downloadFolder
    self.onChooseDownloadFolder = onChooseDownloadFolder
    self.errorMessage = errorMessage
    self.about = about
  }
}

// MARK: - Native SupaMec Rounded-24 Settings Modal (with Vault & Audit)

public struct SuperAgentSettingsModal: View {
  @ObservedObject var store: SuperAgentStore
  @ObservedObject var memory: DualBrainMemoryStore
  @ObservedObject var policy: PolicyAndVaultStore
  @ObservedObject var chief: ChiefSessionStore
  @ObservedObject var desk: DeskStore
  @ObservedObject private var themeStore = WorkbenchThemeStore.shared
  let bridge: SuperSettingsBridge
  let onClose: () -> Void

  @State private var addingVault = false
  @State private var vName = ""
  @State private var vKind: VaultSecretKind = .token
  @State private var vScope = ""
  @State private var vRaw = ""
  @State private var showWal = false
  @State private var showAudit = false

  public init(store: SuperAgentStore, desk: DeskStore, bridge: SuperSettingsBridge, onClose: @escaping () -> Void) {
    self.store = store
    self.memory = store.memory
    self.policy = store.policy
    self.chief = store.chief
    self.desk = desk
    self.bridge = bridge
    self.onClose = onClose
  }

  public var body: some View {
    VStack(spacing: 0) {
      // Header
      HStack {
        Text(sessionText("profile_settings")).font(Theme.font(17, .bold))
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
      .padding(.horizontal, 22)
      .padding(.top, 18)
      .padding(.bottom, 12)

      // Single-line tab bar (zero wrapping)
      HStack(spacing: 2) {
        ForEach(SuperSettingsTab.allCases) { tab in
          let active = store.settingsTab == tab
          Button {
            store.settingsTab = tab
          } label: {
            Text(verbatim: tabLabel(tab))
              .font(Theme.font(12, active ? .bold : .medium))
              .foregroundStyle(active ? Theme.ink : Theme.muted)
              .lineLimit(1)
              .fixedSize(horizontal: true, vertical: false)
              .padding(.horizontal, 11)
              .frame(maxWidth: .infinity)
              .frame(height: 29)
              .background(active ? Theme.surface : .clear, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
              .shadow(color: active ? .black.opacity(0.06) : .clear, radius: 2, y: 1)
          }
        }
      }
      .padding(3)
      .background(Theme.ink.opacity(0.07), in: RoundedRectangle(cornerRadius: 11, style: .continuous))
      .padding(.horizontal, 22)
      .padding(.bottom, 14)

      Divider()

      ScrollView {
        VStack(alignment: .leading, spacing: 11) {
          switch store.settingsTab {
          case .general: generalTab
          case .appearance: appearanceTab
          case .vault: vaultTab
          case .privacy: privacyTab
          case .remote: SuperSettingsRemoteAccessTab(connection: store.transport, reduceMotion: bridge.reduceMotion.wrappedValue)
          case .about: aboutTab
          }
          if let problem = bridge.errorMessage {
            Text(verbatim: problem).font(Theme.font(12)).foregroundStyle(DeskColors.danger)
              .textSelection(.enabled)
          }
        }
        .padding(22)
      }
    }
    .frame(width: 492)
    .frame(minHeight: 420, maxHeight: 590)
    .background(Theme.surface, in: RoundedRectangle(cornerRadius: 24, style: .continuous))
    .overlay(RoundedRectangle(cornerRadius: 24, style: .continuous).stroke(Theme.line, lineWidth: 1))
    .compositingGroup()
    .shadow(color: .black.opacity(0.22), radius: 34, y: 14)
    .foregroundStyle(Theme.ink)
    .buttonStyle(.plain)
  }

  private func tabLabel(_ tab: SuperSettingsTab) -> String {
    switch tab {
    case .general: return sessionText("profile_general")
    case .appearance: return sessionText("profile_appearance")
    case .vault: return sessionText("settings_vault")
    case .privacy: return sessionText("profile_privacy")
    case .remote: return sessionText("mac_prefs_remote")
    case .about: return sessionText("mac_prefs_about")
    }
  }

  private var generalTab: some View {
    Group {
      // Warm pastel Profile & Avatar quick-entry card
      Button {
        store.openProfile(tab: .me)
      } label: {
        HStack(spacing: 12) {
          SuperOwnerAvatarView(store: store, size: 44)
            .overlay(Circle().stroke(.white, lineWidth: 2))
          VStack(alignment: .leading, spacing: 2) {
            Text(verbatim: [memory.profile.name.isEmpty ? sessionText("me_short") : memory.profile.name, memory.profile.title]
              .filter { !$0.isEmpty }.joined(separator: " · "))
              .font(Theme.font(13.5, .bold)).lineLimit(1)
            Text(verbatim: sessionText("mac_prefs_profile_summary", ["name": memory.profile.assistantName]))
              .font(Theme.font(11.5)).foregroundStyle(Theme.muted).lineLimit(1)
          }
          Spacer()
          Text(sessionText("mac_prefs_change_avatar"))
            .font(Theme.font(11.5, .semibold)).foregroundStyle(Theme.agent)
            .padding(.horizontal, 11).frame(height: 27)
            .background(Theme.surface.opacity(0.92), in: Capsule())
        }
        .padding(14)
        .background(
          LinearGradient(
            colors: DeskColors.isDark
              ? [Theme.agent.opacity(0.13), Theme.purple, Theme.ink.opacity(0.06)]
              : [Color(rgb: 0xfff1e8), Color(rgb: 0xf7eefc), Color(rgb: 0xedf0ff)],
            startPoint: .topLeading,
            endPoint: .bottomTrailing
          ),
          in: RoundedRectangle(cornerRadius: 16, style: .continuous)
        )
        .overlay(RoundedRectangle(cornerRadius: 16, style: .continuous).stroke(Color.black.opacity(0.06), lineWidth: 1))
      }

      settingsTile {
        toggleRow(sessionText("mac_prefs_menu_bar"), subtitle: sessionText("mac_prefs_menu_bar_hint"), isOn: bridge.showInMenuBar)
        Divider().padding(.vertical, 4)
        if bridge.notificationsBlocked {
          HStack(spacing: 10) {
            VStack(alignment: .leading, spacing: 2) {
              Text(sessionText("mac_prefs_notifications")).font(Theme.font(13, .semibold))
              Text(sessionText("mac_prefs_notifications_blocked")).font(Theme.font(11)).foregroundStyle(DeskColors.danger)
            }
            Spacer()
            if let open = bridge.onOpenNotificationSettings {
              Button(sessionText("mac_prefs_open_system_settings"), action: open)
                .font(Theme.font(11.5, .semibold)).foregroundStyle(Theme.agent)
            }
          }
        } else {
          toggleRow(sessionText("mac_prefs_notifications"), subtitle: sessionText("mac_prefs_notifications_hint"), isOn: Binding(
            get: { bridge.notifications },
            set: { bridge.onToggleNotifications($0) }
          ))
        }
        Divider().padding(.vertical, 4)
        toggleRow(sessionText("mac_prefs_sound"), subtitle: sessionText("mac_prefs_sound_hint"), isOn: bridge.sound)
        Divider().padding(.vertical, 4)
        toggleRow(sessionText("mac_prefs_expand_messages"),
                  subtitle: sessionText("mac_prefs_expand_messages_hint"), isOn: bridge.expandLongMessages)
        Divider().padding(.vertical, 4)
        toggleRow(
          sessionText("mac_prefs_private_context"),
          subtitle: sessionText("mac_prefs_private_context_hint"),
          isOn: Binding(
            get: { desk.ownerSensitivityL4 },
            set: {
              desk.ownerSensitivityL4 = $0
              chief.ownerSensitivityL4 = $0
            }
          )
        )
      }

      if bridge.openAtLogin != nil || bridge.onChooseDownloadFolder != nil {
        settingsTile {
          if let openAtLogin = bridge.openAtLogin {
            toggleRow(sessionText("mac_prefs_open_at_login"), subtitle: sessionText("mac_prefs_open_at_login_hint"), isOn: openAtLogin)
            if bridge.openAtLoginNeedsApproval, let approve = bridge.onApproveLoginItem {
              Button(sessionText("mac_prefs_approve_login_item"), action: approve)
                .font(Theme.font(11.5, .semibold)).foregroundStyle(Theme.agent)
            }
          }
          if bridge.openAtLogin != nil && bridge.onChooseDownloadFolder != nil {
            Divider().padding(.vertical, 4)
          }
          if let choose = bridge.onChooseDownloadFolder {
            HStack(spacing: 10) {
              VStack(alignment: .leading, spacing: 2) {
                Text(sessionText("mac_prefs_download_folder")).font(Theme.font(13, .semibold))
                Text(verbatim: bridge.downloadFolder ?? "")
                  .font(.system(size: 11, design: .monospaced)).foregroundStyle(Theme.muted)
                  .lineLimit(1).truncationMode(.middle)
              }
              Spacer()
              Button(sessionText("mac_prefs_change_folder"), action: choose)
                .font(Theme.font(11.5, .semibold)).foregroundStyle(Theme.agent)
            }
          }
        }
      }

      settingsTile {
        HStack {
          VStack(alignment: .leading, spacing: 2) {
            Text(sessionText("profile_language")).font(Theme.font(13, .semibold))
            Text(sessionText("mac_prefs_language_hint")).font(Theme.font(11)).foregroundStyle(Theme.muted)
          }
          Spacer()
          Picker("", selection: bridge.language) {
            Text(sessionText("profile_lang_system")).tag("system")
            Text(sessionText("profile_lang_zh")).tag("zh")
            Text(sessionText("profile_lang_en")).tag("en")
          }
          .labelsHidden().frame(width: 112)
        }
      }
    }
  }

  private var appearanceTab: some View {
    Group {
      settingsTile { WorkbenchThemePicker(store: themeStore) }

      settingsTile {
        VStack(alignment: .leading, spacing: 9) {
          HStack {
            Text(sessionText("mac_prefs_message_size")).font(Theme.font(13, .semibold))
            Spacer()
            Text(verbatim: String(format: "%.1f pt", bridge.messageFontSize.wrappedValue))
              .font(.system(size: 11.5, weight: .semibold, design: .monospaced))
              .foregroundStyle(Theme.agent)
          }
          Slider(value: bridge.messageFontSize, in: 12...22, step: 0.5)
            .tint(Theme.ink)
          Text(sessionText("mac_prefs_message_preview"))
            .font(Theme.font(bridge.messageFontSize.wrappedValue))
            .foregroundStyle(Theme.ink)
            .padding(10)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(Theme.surface, in: RoundedRectangle(cornerRadius: 10))
        }
      }

      settingsTile {
        toggleRow(sessionText("profile_motion"), subtitle: sessionText("profile_motion_hint"), isOn: bridge.reduceMotion)
        Divider().padding(.vertical, 4)
        toggleRow(sessionText("macCollapseDock"), subtitle: sessionText("mac_prefs_dock_hint"), isOn: $store.dockCollapsed)
      }
    }
  }

  private var vaultTab: some View {
    Group {
      HStack(alignment: .top, spacing: 9) {
        Image(systemName: "lock.shield.fill").foregroundStyle(Theme.green).padding(.top, 2)
        Text(sessionText("mac_prefs_vault_hint"))
          .font(Theme.font(11.5)).foregroundStyle(Theme.green)
          .fixedSize(horizontal: false, vertical: true)
      }
      .padding(12)
      .frame(maxWidth: .infinity, alignment: .leading)
      .background(Theme.green.opacity(0.1), in: RoundedRectangle(cornerRadius: 13))

      HStack {
        Text(verbatim: sessionText("mac_prefs_credentials", ["n": String(policy.vault.count)]))
          .font(Theme.font(12, .bold)).foregroundStyle(Theme.muted)
        Spacer()
        Button(sessionText(addingVault ? "docs_hide" : "mac_prefs_add_credential")) { addingVault.toggle() }
          .font(Theme.font(11.5, .semibold)).foregroundStyle(Theme.surface)
          .padding(.horizontal, 11).frame(height: 26)
          .background(Theme.ink, in: Capsule())
      }

      if addingVault {
        settingsTile {
          VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 8) {
              TextField(sessionText("mac_prefs_credential_name"), text: $vName)
                .textFieldStyle(.plain).font(Theme.font(12.5))
                .padding(.horizontal, 9).frame(height: 30)
                .background(Theme.surface, in: RoundedRectangle(cornerRadius: 8))
              Picker("", selection: $vKind) {
                ForEach(VaultSecretKind.allCases) { k in Text(verbatim: k.label).tag(k) }
              }
              .labelsHidden().frame(width: 96)
            }
            TextField(sessionText("mac_prefs_credential_scope"), text: $vScope)
              .textFieldStyle(.plain).font(Theme.font(12))
              .padding(.horizontal, 9).frame(height: 30)
              .background(Theme.surface, in: RoundedRectangle(cornerRadius: 8))
            SecureField(sessionText("mac_prefs_credential_value"), text: $vRaw)
              .textFieldStyle(.plain).font(.system(size: 12, design: .monospaced))
              .padding(.horizontal, 9).frame(height: 30)
              .background(Theme.surface, in: RoundedRectangle(cornerRadius: 8))
            HStack {
              Spacer()
              Button(sessionText("mac_prefs_save_credential")) {
                policy.addVaultSecret(name: vName, kind: vKind, scope: vScope, rawSecret: vRaw)
                vName = ""
                vScope = ""
                vRaw = ""
                addingVault = false
              }
              .font(Theme.font(11.5, .semibold)).foregroundStyle(Theme.surface)
              .padding(.horizontal, 13).frame(height: 27)
              .background((vName.isEmpty || vRaw.isEmpty) ? Theme.muted.opacity(0.4) : Theme.green, in: Capsule())
              .disabled(vName.trimmingCharacters(in: .whitespaces).isEmpty || vRaw.trimmingCharacters(in: .whitespaces).isEmpty)
            }
          }
        }
      }

      ForEach(policy.vault) { secret in
        settingsTile {
          HStack(alignment: .top, spacing: 10) {
            VStack(alignment: .leading, spacing: 3) {
              HStack(spacing: 6) {
                Text(verbatim: secret.name).font(Theme.font(13, .semibold))
                Text(verbatim: secret.kind.label)
                  .font(.system(size: 9.5, weight: .bold, design: .monospaced))
                  .foregroundStyle(Theme.agent)
                  .padding(.horizontal, 5).frame(height: 16)
                  .background(Theme.purple, in: RoundedRectangle(cornerRadius: 4))
              }
              Text(verbatim: secret.masked)
                .font(.system(size: 11, design: .monospaced))
                .foregroundStyle(Theme.ink)
              Text(verbatim: "\(secret.scope) · \(secret.expiresLabel)")
                .font(Theme.font(10.5)).foregroundStyle(Theme.muted)
            }
            Spacer()
            Button(sessionText("settings_remove")) {
              policy.deleteVaultSecret(secret.id)
            }
            .font(Theme.font(11, .medium)).foregroundStyle(DeskColors.danger)
          }
        }
      }
    }
  }

  private var privacyTab: some View {
    let fullID = bridge.accountID ?? sessionText("mac_prefs_no_account")
    let shortID: String = {
      guard let id = bridge.accountID, id.count > 16 else { return fullID }
      return "\(id.prefix(8))…\(id.suffix(6))"
    }()
    return Group {
      settingsTile {
        VStack(alignment: .leading, spacing: 9) {
          HStack {
            Text(sessionText("mac_prefs_core_address")).font(Theme.font(12.5, .semibold))
            Spacer()
            Text(verbatim: bridge.coreURL)
              .font(.system(size: 11, design: .monospaced))
              .foregroundStyle(Theme.muted)
              .lineLimit(1)
              .truncationMode(.middle)
          }
          Divider()
          HStack(spacing: 8) {
            Text(sessionText("source_account_id")).font(Theme.font(12.5, .semibold))
            Spacer()
            Text(verbatim: shortID)
              .font(.system(size: 11, design: .monospaced))
              .foregroundStyle(Theme.muted)
              .help(fullID)
            if let raw = bridge.accountID, !raw.isEmpty {
              Button(sessionText("mac_prefs_copy")) {
                NSPasteboard.general.clearContents()
                NSPasteboard.general.setString(raw, forType: .string)
                store.showToast(sessionText("mac_prefs_account_copied"))
              }
              .font(Theme.font(10.5, .semibold)).foregroundStyle(Theme.agent)
            }
          }
        }
      }

      settingsTile {
        toggleRow(
          sessionText("profile_blur"),
          subtitle: sessionText("mac_prefs_blur_hint"),
          isOn: Binding(
            get: { bridge.strictHideOnResign },
            set: { _ in bridge.onToggleStrictHide() }
          )
        )
      }

      settingsTile {
        DisclosureGroup(sessionText("macDeskReceipts", ["n": String(desk.walCount)]), isExpanded: $showWal) {
          if desk.overlay.walReceipts.isEmpty {
            Text(sessionText("mac_prefs_receipts_empty"))
              .font(Theme.font(11.5)).foregroundStyle(Theme.muted).padding(.top, 6)
          } else {
            VStack(alignment: .leading, spacing: 6) {
              ForEach(desk.overlay.walReceipts.prefix(10)) { w in
                VStack(alignment: .leading, spacing: 2) {
                  Text(verbatim: "\(w.targetLabel) · \(DeskProjection.shortTime(w.recordedAt))")
                    .font(Theme.font(11, .semibold))
                  Text(verbatim: w.text).font(Theme.font(11.5)).lineLimit(2)
                  Text(verbatim: sessionText("mac_prefs_receipt_key", ["key": String(w.idempotencyKey.prefix(12))]))
                    .font(.system(size: 10, design: .monospaced)).foregroundStyle(Theme.muted)
                }
                .padding(8).frame(maxWidth: .infinity, alignment: .leading)
                .background(Theme.surface, in: RoundedRectangle(cornerRadius: 8))
              }
            }
            .padding(.top, 6)
          }
        }
        .font(Theme.font(12.5, .semibold))

        Divider().padding(.vertical, 4)

        DisclosureGroup(sessionText("mac_prefs_audit_log", ["n": String(policy.hubAuditLog.count)]), isExpanded: $showAudit) {
          VStack(alignment: .leading, spacing: 5) {
            ForEach(policy.hubAuditLog.prefix(12)) { row in
              HStack(alignment: .top, spacing: 6) {
                Text(verbatim: DeskProjection.shortTime(row.at))
                  .font(.system(size: 10, design: .monospaced)).foregroundStyle(Theme.muted)
                Text(verbatim: row.text).font(Theme.font(11.5))
                  .fixedSize(horizontal: false, vertical: true)
              }
            }
          }
          .padding(.top, 6)
        }
        .font(Theme.font(12.5, .semibold))
      }
    }
  }

  private var aboutTab: some View {
    let shortcuts: [(String, String)] = [
      ("⌘0", sessionText("shortcut_brain")),
      ("⌘K", sessionText("shortcut_palette")),
      ("⌘,", sessionText("shortcut_market")),
      ("⌘⇧B", sessionText("shortcut_dock")),
      ("⌘1 / ⌘2", sessionText("shortcut_desk")),
      ("⌘3", sessionText("shortcut_chief")),
      ("⌃1 – ⌃9", sessionText("shortcut_focus")),
    ]
    return Group {
      settingsTile {
        HStack {
          VStack(alignment: .leading, spacing: 2) {
            Text(sessionText("mac_settings_about")).font(Theme.font(14, .bold))
            Text(verbatim: sessionText("mac_prefs_version", ["version": bridge.versionLabel]))
              .font(Theme.font(11.5)).foregroundStyle(Theme.muted)
          }
          Spacer()
          Badge(text: sessionText("mac_prefs_native_badge"), foreground: Theme.green, background: Theme.green.opacity(0.1))
        }
      }

      if let about = bridge.about { about }

      settingsTile {
        VStack(alignment: .leading, spacing: 6) {
          Text(sessionText("mac_prefs_shortcuts")).font(Theme.font(12, .bold)).foregroundStyle(Theme.muted)
          ForEach(shortcuts, id: \.0) { pair in
            HStack {
              Text(verbatim: pair.1).font(Theme.font(12))
              Spacer()
              Text(verbatim: pair.0)
                .font(.system(size: 11, weight: .semibold, design: .monospaced))
                .foregroundStyle(Theme.ink)
                .padding(.horizontal, 7).frame(height: 20)
                .background(Theme.surface, in: RoundedRectangle(cornerRadius: 5))
            }
          }
        }
      }

      HStack(spacing: 10) {
        Button(sessionText("mac_prefs_refresh_core")) {
          Task { await store.refreshFromCore() }
        }.modifier(DeskPillStyle())
        Spacer()
        Button(sessionText("mac_prefs_reset_tasks")) {
          bridge.onResetDemo()
        }
        .font(Theme.font(12, .semibold)).foregroundStyle(DeskColors.warning)
        .padding(.horizontal, 12).frame(height: 30)
        .background(DeskColors.warningBackground, in: Capsule())
      }
      Text(sessionText("mac_prefs_core_sync"))
        .font(Theme.font(10.5)).foregroundStyle(Theme.muted)
    }
  }

  private func settingsTile<Content: View>(@ViewBuilder content: () -> Content) -> some View {
    VStack(alignment: .leading, spacing: 4) {
      content()
    }
    .padding(14)
    .frame(maxWidth: .infinity, alignment: .leading)
    .background(Theme.ink.opacity(0.06), in: RoundedRectangle(cornerRadius: 15, style: .continuous))
  }

  private func toggleRow(_ title: String, subtitle: String, isOn: Binding<Bool>) -> some View {
    HStack(spacing: 10) {
      VStack(alignment: .leading, spacing: 2) {
        Text(verbatim: title).font(Theme.font(13, .semibold))
        Text(verbatim: subtitle).font(Theme.font(11)).foregroundStyle(Theme.muted)
      }
      Spacer()
      SupaMecCapsuleToggle(isOn: isOn, reduceMotion: bridge.reduceMotion.wrappedValue)
    }
  }
}
