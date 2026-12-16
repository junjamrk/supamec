import AppKit
import SwiftUI
import UniformTypeIdentifiers

// MARK: - SupaMec 40×24 #18181B Capsule Toggle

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
          .fill(isOn ? Theme.ink : Color(rgb: 0xd8d8de))
          .frame(width: 40, height: 24)
        Circle()
          .fill(.white)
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
        Text("设置").font(Theme.font(17, .bold))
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
            Text(verbatim: tab.label)
              .font(Theme.font(12, active ? .bold : .medium))
              .foregroundStyle(active ? Theme.ink : Theme.muted)
              .lineLimit(1)
              .fixedSize(horizontal: true, vertical: false)
              .padding(.horizontal, 11)
              .frame(maxWidth: .infinity)
              .frame(height: 29)
              .background(active ? Color.white : .clear, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
              .shadow(color: active ? .black.opacity(0.06) : .clear, radius: 2, y: 1)
          }
        }
      }
      .padding(3)
      .background(Color(rgb: 0xf0f0f3), in: RoundedRectangle(cornerRadius: 11, style: .continuous))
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
            Text(verbatim: problem).font(Theme.font(12)).foregroundStyle(Color(rgb: 0xc9372c))
              .textSelection(.enabled)
          }
        }
        .padding(22)
      }
    }
    .frame(width: 492)
    .frame(minHeight: 420, maxHeight: 590)
    .background(.white, in: RoundedRectangle(cornerRadius: 24, style: .continuous))
    .overlay(RoundedRectangle(cornerRadius: 24, style: .continuous).stroke(Theme.line, lineWidth: 1))
    .shadow(color: .black.opacity(0.22), radius: 34, y: 14)
    .foregroundStyle(Theme.ink)
    .buttonStyle(.plain)
    .sheet(isPresented: $store.policySimulatorOpen) {
      PolicySimulatorView(store: store) {
        store.policySimulatorOpen = false
      }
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
            Text(verbatim: "\(memory.profile.name) · \(memory.profile.title)")
              .font(Theme.font(13.5, .bold)).lineLimit(1)
            Text(verbatim: "助手：\(memory.profile.assistantName) · 同步至 Identity.md")
              .font(Theme.font(11.5)).foregroundStyle(Theme.muted).lineLimit(1)
          }
          Spacer()
          Text("更换头像")
            .font(Theme.font(11.5, .semibold)).foregroundStyle(Theme.agent)
            .padding(.horizontal, 11).frame(height: 27)
            .background(.white.opacity(0.92), in: Capsule())
        }
        .padding(14)
        .background(
          LinearGradient(
            colors: [Color(rgb: 0xfff1e8), Color(rgb: 0xf7eefc), Color(rgb: 0xedf0ff)],
            startPoint: .topLeading,
            endPoint: .bottomTrailing
          ),
          in: RoundedRectangle(cornerRadius: 16, style: .continuous)
        )
        .overlay(RoundedRectangle(cornerRadius: 16, style: .continuous).stroke(Color.black.opacity(0.06), lineWidth: 1))
      }

      settingsTile {
        toggleRow("在菜单栏显示图标", subtitle: "方便快速唤回主窗口与未读提醒", isOn: bridge.showInMenuBar)
        Divider().padding(.vertical, 4)
        if bridge.notificationsBlocked {
          HStack(spacing: 10) {
            VStack(alignment: .leading, spacing: 2) {
              Text("桌面通知").font(Theme.font(13, .semibold))
              Text("已在系统设置中关闭").font(Theme.font(11)).foregroundStyle(Color(rgb: 0xc9372c))
            }
            Spacer()
            if let open = bridge.onOpenNotificationSettings {
              Button("打开系统设置", action: open)
                .font(Theme.font(11.5, .semibold)).foregroundStyle(Theme.agent)
            }
          }
        } else {
          toggleRow("桌面通知", subtitle: "收到本机 Core 个人提醒时发送系统横幅", isOn: Binding(
            get: { bridge.notifications },
            set: { bridge.onToggleNotifications($0) }
          ))
        }
        Divider().padding(.vertical, 4)
        toggleRow("提醒提示音", subtitle: "新提醒到达时播放默认系统提示音", isOn: bridge.sound)
        Divider().padding(.vertical, 4)
        toggleRow("自动展开长消息", subtitle: "在只读会话中完整显示长文本", isOn: bridge.expandLongMessages)
        Divider().padding(.vertical, 4)
        toggleRow(
          L10n.text("允许助手读取私密上下文 (L4 隐私权限)", "Allow Personal Agent to read L4 private context"),
          subtitle: "允许本人直接访问私密上下文（l4）；关闭则降为普通视图（normal）",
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
            toggleRow("开机启动", subtitle: "登录 macOS 后自动打开 SupaMec", isOn: openAtLogin)
            if bridge.openAtLoginNeedsApproval, let approve = bridge.onApproveLoginItem {
              Button("在系统设置中批准登录项", action: approve)
                .font(Theme.font(11.5, .semibold)).foregroundStyle(Theme.agent)
            }
          }
          if bridge.openAtLogin != nil && bridge.onChooseDownloadFolder != nil {
            Divider().padding(.vertical, 4)
          }
          if let choose = bridge.onChooseDownloadFolder {
            HStack(spacing: 10) {
              VStack(alignment: .leading, spacing: 2) {
                Text("下载位置").font(Theme.font(13, .semibold))
                Text(verbatim: bridge.downloadFolder ?? "")
                  .font(.system(size: 11, design: .monospaced)).foregroundStyle(Theme.muted)
                  .lineLimit(1).truncationMode(.middle)
              }
              Spacer()
              Button("更改…", action: choose)
                .font(Theme.font(11.5, .semibold)).foregroundStyle(Theme.agent)
            }
          }
        }
      }

      settingsTile {
        HStack {
          VStack(alignment: .leading, spacing: 2) {
            Text("界面语言").font(Theme.font(13, .semibold))
            Text("影响 SupaMec 原生宿主菜单与时间格式").font(Theme.font(11)).foregroundStyle(Theme.muted)
          }
          Spacer()
          Picker("", selection: bridge.language) {
            Text("跟随系统").tag("system")
            Text("简体中文").tag("zh")
            Text("English").tag("en")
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
            Text("消息字号").font(Theme.font(13, .semibold))
            Spacer()
            Text(verbatim: String(format: "%.1f pt", bridge.messageFontSize.wrappedValue))
              .font(.system(size: 11.5, weight: .semibold, design: .monospaced))
              .foregroundStyle(Theme.agent)
          }
          Slider(value: bridge.messageFontSize, in: 12...22, step: 0.5)
            .tint(Theme.ink)
          Text("示例预览：按约定 48 小时时限，今天下班前给出明确结论。")
            .font(Theme.font(bridge.messageFontSize.wrappedValue))
            .foregroundStyle(Color(rgb: 0x3a3a42))
            .padding(10)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(.white, in: RoundedRectangle(cornerRadius: 10))
        }
      }

      settingsTile {
        toggleRow("减少动态效果", subtitle: "停用左侧 CLI 悬停精灵帧动画与呼吸光环", isOn: bridge.reduceMotion)
        Divider().padding(.vertical, 4)
        toggleRow("折叠左侧运行时轨", subtitle: "收起为 4px 状态色边条（快捷键 ⌘⇧B）", isOn: $store.dockCollapsed)
      }
    }
  }

  private var vaultTab: some View {
    Group {
      HStack(alignment: .top, spacing: 9) {
        Image(systemName: "lock.shield.fill").foregroundStyle(Theme.green).padding(.top, 2)
        Text("零暴露凭证保险箱：模型上下文与提示词永远不可见，仅由本机代理层注入。凭证默认存入 macOS Keychain（旧版 ~/.mec/vault.json 明文迁移后自动擦除）。")
          .font(Theme.font(11.5)).foregroundStyle(Theme.green)
          .fixedSize(horizontal: false, vertical: true)
      }
      .padding(12)
      .frame(maxWidth: .infinity, alignment: .leading)
      .background(Color(rgb: 0xe8f3ec), in: RoundedRectangle(cornerRadius: 13))

      HStack {
        Text(verbatim: "已登记凭证（\(policy.vault.count)）").font(Theme.font(12, .bold)).foregroundStyle(Theme.muted)
        Spacer()
        Button(addingVault ? "收起" : "+ 添加凭证") { addingVault.toggle() }
          .font(Theme.font(11.5, .semibold)).foregroundStyle(.white)
          .padding(.horizontal, 11).frame(height: 26)
          .background(Theme.ink, in: Capsule())
      }

      if addingVault {
        settingsTile {
          VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 8) {
              TextField("凭证名称（如 GitHub PAT）", text: $vName)
                .textFieldStyle(.plain).font(Theme.font(12.5))
                .padding(.horizontal, 9).frame(height: 30)
                .background(.white, in: RoundedRectangle(cornerRadius: 8))
              Picker("", selection: $vKind) {
                ForEach(VaultSecretKind.allCases) { k in Text(verbatim: k.label).tag(k) }
              }
              .labelsHidden().frame(width: 96)
            }
            TextField("授权作用域（如 仅 bj02 只读拉取）", text: $vScope)
              .textFieldStyle(.plain).font(Theme.font(12))
              .padding(.horizontal, 9).frame(height: 30)
              .background(.white, in: RoundedRectangle(cornerRadius: 8))
            SecureField("粘贴密钥原文（默认存入 macOS Keychain，列表立即脱敏）", text: $vRaw)
              .textFieldStyle(.plain).font(.system(size: 12, design: .monospaced))
              .padding(.horizontal, 9).frame(height: 30)
              .background(.white, in: RoundedRectangle(cornerRadius: 8))
            HStack {
              Spacer()
              Button("存入 Vault") {
                policy.addVaultSecret(name: vName, kind: vKind, scope: vScope, rawSecret: vRaw)
                vName = ""
                vScope = ""
                vRaw = ""
                addingVault = false
              }
              .font(Theme.font(11.5, .semibold)).foregroundStyle(.white)
              .padding(.horizontal, 13).frame(height: 27)
              .background((vName.isEmpty || vRaw.isEmpty) ? Color(rgb: 0xd0d0d5) : Theme.green, in: Capsule())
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
                .foregroundStyle(Color(rgb: 0x3a3a42))
              Text(verbatim: "\(secret.scope) · \(secret.expiresLabel)")
                .font(Theme.font(10.5)).foregroundStyle(Theme.muted)
            }
            Spacer()
            Button("移除") {
              policy.deleteVaultSecret(secret.id)
            }
            .font(Theme.font(11, .medium)).foregroundStyle(Color(rgb: 0xc0352b))
          }
        }
      }
    }
  }

  private var privacyTab: some View {
    let fullID = bridge.accountID ?? "未连接通道账号"
    let shortID: String = {
      guard let id = bridge.accountID, id.count > 16 else { return fullID }
      return "\(id.prefix(8))…\(id.suffix(6))"
    }()
    return Group {
      settingsTile {
        VStack(alignment: .leading, spacing: 9) {
          HStack {
            Text("本机 Core 地址").font(Theme.font(12.5, .semibold))
            Spacer()
            Text(verbatim: bridge.coreURL)
              .font(.system(size: 11, design: .monospaced))
              .foregroundStyle(Theme.muted)
              .lineLimit(1)
              .truncationMode(.middle)
          }
          Divider()
          HStack(spacing: 8) {
            Text("通道账号 ID").font(Theme.font(12.5, .semibold))
            Spacer()
            Text(verbatim: shortID)
              .font(.system(size: 11, design: .monospaced))
              .foregroundStyle(Theme.muted)
              .help(fullID)
            if let raw = bridge.accountID, !raw.isEmpty {
              Button("复制") {
                NSPasteboard.general.clearContents()
                NSPasteboard.general.setString(raw, forType: .string)
                store.showToast("已复制账号 ID")
              }
              .font(Theme.font(10.5, .semibold)).foregroundStyle(Theme.agent)
            }
          }
        }
      }

      settingsTile {
        toggleRow(
          "窗口失焦自动隐藏会话",
          subtitle: "默认关闭以便多屏对照；锁屏与休眠始终自动遮罩",
          isOn: Binding(
            get: { bridge.strictHideOnResign },
            set: { _ in bridge.onToggleStrictHide() }
          )
        )
      }

      settingsTile {
        HStack(spacing: 10) {
          VStack(alignment: .leading, spacing: 2) {
            Text("白盒策略沙箱推演").font(Theme.font(13, .semibold))
            Text("零副作用验证工具审批门禁与外发红线 (POST /api/policy/simulate)")
              .font(Theme.font(11)).foregroundStyle(Theme.muted)
          }
          Spacer()
          Button("打开推演器") {
            store.policySimulatorOpen = true
          }
          .font(Theme.font(11.5, .semibold))
          .foregroundStyle(.white)
          .padding(.horizontal, 12).frame(height: 27)
          .background(Theme.agent, in: Capsule())
        }
      }

      settingsTile {
        DisclosureGroup("本地 WAL 外发记录（\(desk.walCount)）", isExpanded: $showWal) {
          if desk.overlay.walReceipts.isEmpty {
            Text("暂无已批准记录。外发草稿均受 5 秒本地撤回缓冲与 WAL 门禁保护。")
              .font(Theme.font(11.5)).foregroundStyle(Theme.muted).padding(.top, 6)
          } else {
            VStack(alignment: .leading, spacing: 6) {
              ForEach(desk.overlay.walReceipts.prefix(10)) { w in
                VStack(alignment: .leading, spacing: 2) {
                  Text(verbatim: "\(w.targetLabel) · \(DeskProjection.shortTime(w.recordedAt))")
                    .font(Theme.font(11, .semibold))
                  Text(verbatim: w.text).font(Theme.font(11.5)).lineLimit(2)
                  Text(verbatim: "key: \(w.idempotencyKey.prefix(12))…").font(.system(size: 10, design: .monospaced)).foregroundStyle(Theme.muted)
                }
                .padding(8).frame(maxWidth: .infinity, alignment: .leading)
                .background(.white, in: RoundedRectangle(cornerRadius: 8))
              }
            }
            .padding(.top, 6)
          }
        }
        .font(Theme.font(12.5, .semibold))

        Divider().padding(.vertical, 4)

        DisclosureGroup("Hub 审批与运行审计（\(policy.hubAuditLog.count)）", isExpanded: $showAudit) {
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
      ("⌘0", "打开 / 退出「我」Super Agent 空间"),
      ("⌘K", "唤起全局命令面板"),
      ("⌘,", "打开软件设置与 Vault"),
      ("⌘⇧B", "折叠 / 展开左侧运行时轨"),
      ("⌘1 / ⌘2", L10n.text("切到待办列表 / 关联看板", "Switch to Tasks List / Board")),
      ("⌘3", L10n.text("打开个人助手对话与每日简报", "Open Personal Agent & Daily Digest")),
      ("⌃1 – ⌃9", "按顺序聚焦左侧 CLI 运行时槽"),
    ]
    return Group {
      settingsTile {
        HStack {
          VStack(alignment: .leading, spacing: 2) {
            Text("SupaMec · Super Agent").font(Theme.font(14, .bold))
            Text(verbatim: "纯 SwiftUI macOS 13+ 原生壳 · \(bridge.versionLabel)")
              .font(Theme.font(11.5)).foregroundStyle(Theme.muted)
          }
          Spacer()
          Badge(text: "纯 SwiftUI", foreground: Theme.green, background: Color(rgb: 0xe8f3ec))
        }
      }

      if let about = bridge.about { about }

      settingsTile {
        VStack(alignment: .leading, spacing: 6) {
          Text("快捷键").font(Theme.font(12, .bold)).foregroundStyle(Theme.muted)
          ForEach(shortcuts, id: \.0) { pair in
            HStack {
              Text(verbatim: pair.1).font(Theme.font(12))
              Spacer()
              Text(verbatim: pair.0)
                .font(.system(size: 11, weight: .semibold, design: .monospaced))
                .foregroundStyle(Theme.ink)
                .padding(.horizontal, 7).frame(height: 20)
                .background(.white, in: RoundedRectangle(cornerRadius: 5))
            }
          }
        }
      }

      HStack(spacing: 10) {
        Button("刷新 Core API 状态") {
          Task { await store.refreshFromCore() }
        }.modifier(DeskPillStyle())
        Spacer()
        Button(L10n.text("重置待办本地临时状态", "Reset local task state")) {
          bridge.onResetDemo()
        }
        .font(Theme.font(12, .semibold)).foregroundStyle(Color(rgb: 0x9a5b13))
        .padding(.horizontal, 12).frame(height: 30)
        .background(Color(rgb: 0xfef6e7), in: Capsule())
      }
      Text("所有资料、记忆、策略与会话均通过 Core HTTP/SSE 实时同步，不在客户端本地写入运行状态。")
        .font(Theme.font(10.5)).foregroundStyle(Theme.muted)
    }
  }

  private func settingsTile<Content: View>(@ViewBuilder content: () -> Content) -> some View {
    VStack(alignment: .leading, spacing: 4) {
      content()
    }
    .padding(14)
    .frame(maxWidth: .infinity, alignment: .leading)
    .background(Color(rgb: 0xf2f2f5), in: RoundedRectangle(cornerRadius: 15, style: .continuous))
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
