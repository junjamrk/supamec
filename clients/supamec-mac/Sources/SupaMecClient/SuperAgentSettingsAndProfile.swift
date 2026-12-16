import AppKit
import SwiftUI
import UniformTypeIdentifiers

// MARK: - Authentic SupaMec 0.4.0 40×24 #141414 Capsule Toggle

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
    onResetDemo: @escaping () -> Void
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
  }
}

// MARK: - Native SupaMec Rounded-24 Settings Modal (with Vault & Audit)

public struct SuperAgentSettingsModal: View {
  @ObservedObject var store: SuperAgentStore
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

      // Single-line 5-tab bar (zero wrapping)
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
          case .about: aboutTab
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
            Text(verbatim: "\(store.profile.name) · \(store.profile.title)")
              .font(Theme.font(13.5, .bold)).lineLimit(1)
            Text(verbatim: "助手：\(store.profile.assistantName) · 同步至 Identity.md")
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
        toggleRow("桌面通知", subtitle: "收到本机 Core 个人提醒时发送系统横幅", isOn: Binding(
          get: { bridge.notifications },
          set: { bridge.onToggleNotifications($0) }
        ))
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
              store.ownerSensitivityL4 = $0
            }
          )
        )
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
      settingsTile {
        VStack(alignment: .leading, spacing: 10) {
          HStack {
            VStack(alignment: .leading, spacing: 2) {
              Text("颜色主题（VS Code Color Theme）").font(Theme.font(13, .semibold))
              Text(verbatim: "当前生效：\(themeStore.active.name)").font(Theme.font(11)).foregroundStyle(Theme.muted)
            }
            Spacer()
            Button("导入 JSON…") {
              let panel = NSOpenPanel()
              panel.canChooseFiles = true
              panel.canChooseDirectories = false
              panel.allowsMultipleSelection = false
              if panel.runModal() == .OK, let url = panel.url, let data = try? Data(contentsOf: url) {
                _ = try? themeStore.importVSCodeJson(data, fallbackName: url.deletingPathExtension().lastPathComponent)
              }
            }
            .font(Theme.font(11.5, .semibold))
            .foregroundStyle(Theme.agent)
            .padding(.horizontal, 10).frame(height: 25)
            .background(Theme.purple, in: Capsule())
          }

          toggleRow("跟随系统明暗自动切换", subtitle: "window.autoDetectColorScheme", isOn: $themeStore.autoDetectColorScheme)

          LazyVGrid(columns: [GridItem(.flexible(), spacing: 8), GridItem(.flexible(), spacing: 8)], spacing: 8) {
            ForEach(themeStore.allThemes) { preset in
              let isSelected = themeStore.active.id == preset.id
              Button {
                themeStore.select(preset.id)
              } label: {
                VStack(alignment: .leading, spacing: 6) {
                  HStack(spacing: 0) {
                    LinearGradient(colors: preset.railStops.map { Color(rgb: $0) }, startPoint: .top, endPoint: .bottom)
                      .frame(width: 14)
                    LinearGradient(colors: preset.sidebarStops.map { Color(rgb: $0) }, startPoint: .top, endPoint: .bottom)
                      .frame(width: 44)
                    ZStack(alignment: .bottomTrailing) {
                      Color(rgb: preset.bgHex)
                      Capsule().fill(Color(rgb: preset.agentHex)).frame(width: 22, height: 7).padding(6)
                    }
                  }
                  .frame(height: 36)
                  .clipShape(RoundedRectangle(cornerRadius: 7))
                  .overlay(RoundedRectangle(cornerRadius: 7).stroke(Color.black.opacity(0.12), lineWidth: 1))

                  HStack(spacing: 4) {
                    Text(verbatim: preset.name).font(Theme.font(11.5, .semibold)).lineLimit(1)
                    Spacer(minLength: 2)
                    Text(isSelected ? "生效中" : (preset.isDark ? "深色" : "浅色"))
                      .font(Theme.font(9.5, .bold))
                      .foregroundStyle(isSelected ? Theme.agent : Theme.muted)
                  }
                }
                .padding(8)
                .background(Color(rgb: preset.surfaceHex).opacity(0.16), in: RoundedRectangle(cornerRadius: 11))
                .overlay(
                  RoundedRectangle(cornerRadius: 11)
                    .stroke(isSelected ? Theme.agent : Theme.line, lineWidth: isSelected ? 1.5 : 1)
                )
              }
            }
          }
        }
      }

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
        Text("零暴露凭证保险箱：模型上下文与提示词永远不可见，仅由本机代理层注入。~/.superagent/vault.json 仅保存脱敏占位符（POSIX 0600）。")
          .font(Theme.font(11.5)).foregroundStyle(Theme.green)
          .fixedSize(horizontal: false, vertical: true)
      }
      .padding(12)
      .frame(maxWidth: .infinity, alignment: .leading)
      .background(Color(rgb: 0xe8f3ec), in: RoundedRectangle(cornerRadius: 13))

      HStack {
        Text(verbatim: "已登记凭证（\(store.vault.count)）").font(Theme.font(12, .bold)).foregroundStyle(Theme.muted)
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
            SecureField("粘贴密钥原文（仅存 0600 文件，列表立即脱敏）", text: $vRaw)
              .textFieldStyle(.plain).font(.system(size: 12, design: .monospaced))
              .padding(.horizontal, 9).frame(height: 30)
              .background(.white, in: RoundedRectangle(cornerRadius: 8))
            HStack {
              Spacer()
              Button("存入 Vault") {
                store.addVaultSecret(name: vName, kind: vKind, scope: vScope, rawSecret: vRaw)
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

      ForEach(store.vault) { secret in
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
              store.deleteVaultSecret(secret.id)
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

        DisclosureGroup("Hub 审批与运行审计（\(store.hubAuditLog.count)）", isExpanded: $showAudit) {
          VStack(alignment: .leading, spacing: 5) {
            ForEach(store.hubAuditLog.prefix(12)) { row in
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
        Button("在 Finder 打开 ~/.superagent") {
          store.revealSuperAgentFolderInFinder()
        }.modifier(DeskPillStyle())
        Spacer()
        Button("重置演示叠加态") {
          bridge.onResetDemo()
          store.resetDemoSessionsAndOverlay()
        }
        .font(Theme.font(12, .semibold)).foregroundStyle(Color(rgb: 0x9a5b13))
        .padding(.horizontal, 12).frame(height: 30)
        .background(Color(rgb: 0xfef6e7), in: Capsule())
      }
      Text(L10n.text("重置仅清空演示会话与待办本地临时状态，不会删除 ~/.superagent/ 里的文件、头像与 Markdown。", "Reset clears demo sessions and temporary task state without deleting files in ~/.superagent/."))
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

// MARK: - Profile & Avatar Customization Modal (Center-Crop JPEG + Swatches + Gradients)

public struct SuperAgentProfileModal: View {
  @ObservedObject var store: SuperAgentStore
  let onClose: () -> Void

  @State private var draft: SuperProfile = SuperProfile.initial()
  @State private var pendingOwnerJPEG: Data? = nil
  @State private var pendingOwnerPreview: NSImage? = nil
  @State private var pendingAssistantJPEG: Data? = nil
  @State private var pendingAssistantPreview: NSImage? = nil
  @State private var errorHint: String? = nil

  public init(store: SuperAgentStore, onClose: @escaping () -> Void) {
    self.store = store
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
          store.resetProfileToDefault()
          loadDraft()
        }
        .font(Theme.font(12, .medium)).foregroundStyle(Theme.muted)
        Spacer()
        Button("取消", action: onClose).modifier(DeskPillStyle())
        Button("保存更改") {
          do {
            try store.saveProfile(draft, newOwnerImage: pendingOwnerJPEG, newAssistantImage: pendingAssistantJPEG)
            onClose()
          } catch {
            errorHint = error.localizedDescription
          }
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
    draft = store.profile
    pendingOwnerJPEG = nil
    pendingOwnerPreview = store.ownerAvatarImage()
    pendingAssistantJPEG = nil
    pendingAssistantPreview = store.assistantAvatarImage()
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
