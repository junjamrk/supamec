import AppKit
import ServiceManagement
import SwiftUI

enum SettingsPage { case general, languages, appearance, about }

@MainActor
final class DesktopSettingsPresentation: ObservableObject {
  static let shared = DesktopSettingsPresentation()
  @Published private(set) var isShowing = false
  func show(_ page: SettingsPage, preferences: DesktopPreferences) {
    preferences.settingsSection = page
    preferences.error = nil
    isShowing = true
  }
  func close() { isShowing = false }
}

private let settingsGray = Color(rgb: 0x6e6e73)

private struct SettingsTile<Content: View>: View {
  var height: CGFloat = 48
  @ViewBuilder let content: () -> Content
  @State private var hovered = false
  var body: some View {
    HStack(spacing: 12, content: content)
      .padding(.horizontal, 14).padding(.vertical, 12)
      .frame(maxWidth: .infinity, alignment: .leading).frame(minHeight: height)
      .background(Color(rgb: hovered ? 0xececf0 : 0xf2f2f5), in: RoundedRectangle(cornerRadius: 12))
      .contentShape(Rectangle()).onHover { hovered = $0 }
  }
}

private struct SettingsSwitch: View {
  let label: String
  var detail: String? = nil
  @Binding var isOn: Bool
  @Environment(\.accessibilityReduceMotion) private var systemReduced
  @ObservedObject private var prefs = DesktopPreferences.shared
  var body: some View {
    Button {
      isOn.toggle()
    } label: {
      SettingsTile {
        VStack(alignment: .leading, spacing: 2) {
          Text(label).font(Theme.font(14.5, .medium)).frame(minHeight: 20, alignment: .leading)
          if let detail {
            Text(detail).font(Theme.font(12)).foregroundStyle(settingsGray)
              .frame(minHeight: 17, alignment: .leading)
          }
        }
        Spacer(minLength: 0)
        Capsule().fill(isOn ? Theme.ink : Color.black.opacity(0.16)).frame(width: 40, height: 24)
          .overlay(alignment: isOn ? .trailing : .leading) {
            Circle().fill(.white).frame(width: 20, height: 20)
              .shadow(color: .black.opacity(0.25), radius: 1.5, y: 1).padding(2)
          }
          .animation(
            systemReduced || prefs.reduceMotion ? nil : .easeOut(duration: 0.18), value: isOn)
      }
    }.buttonStyle(.plain)
      .accessibilityRepresentation { Toggle(label, isOn: $isOn).toggleStyle(.switch) }
  }
}

@MainActor
struct DesktopSettingsView: View {
  @ObservedObject var preferences: DesktopPreferences
  var onDismiss: () -> Void = {
    NotificationCenter.default.post(name: .supamecCloseSettings, object: nil)
  }
  @Environment(\.accessibilityReduceMotion) private var systemReduced
  private func t(_ zh: String, _ en: String) -> String { preferences.text(zh, en) }
  private var title: String {
    switch preferences.settingsSection {
    case .general: return t("设置", "Settings")
    case .languages: return t("语言", "Language")
    case .appearance: return t("外观", "Appearance")
    case .about: return t("关于与更新", "About & updates")
    }
  }
  private func navigate(_ page: SettingsPage) {
    preferences.error = nil
    withAnimation(systemReduced || preferences.reduceMotion ? nil : .easeOut(duration: 0.18)) {
      preferences.settingsSection = page
    }
  }
  var body: some View {
    GeometryReader { bounds in
      ZStack {
        Button(action: onDismiss) {
          Color(rgb: 0x141028).opacity(0.28).contentShape(Rectangle())
        }.buttonStyle(.plain).focusable(false).accessibilityHidden(true)
        let maxHeight = max(1, bounds.size.height - 32)
        ViewThatFits(in: .vertical) {
          form.fixedSize(horizontal: false, vertical: true)
          ScrollView { form }.frame(height: maxHeight)
        }
        .frame(width: min(440, max(1, bounds.size.width - 32)))
        .background(.white, in: RoundedRectangle(cornerRadius: 24))
        .clipShape(RoundedRectangle(cornerRadius: 24))
        .shadow(color: Color(rgb: 0x141028).opacity(0.28), radius: 34, y: 18)
        .shadow(color: .black.opacity(0.06), radius: 4, y: 2)
        .frame(maxHeight: maxHeight)
        .accessibilityElement(children: .contain)
        .accessibilityAddTraits(.isModal)
      }
      .frame(maxWidth: .infinity, maxHeight: .infinity)
    }.ignoresSafeArea().foregroundStyle(Theme.ink).preferredColorScheme(.light)
      .onExitCommand(perform: onDismiss)
      .task { await preferences.refreshSystemState() }
      .onReceive(
        NotificationCenter.default.publisher(for: NSApplication.didBecomeActiveNotification)
      ) { _ in
        Task { await preferences.refreshSystemState() }
      }
  }
  private var form: some View {
    VStack(alignment: .leading, spacing: 16) {
      ZStack {
        Text(title).font(Theme.font(18, .bold)).lineLimit(2)
          .multilineTextAlignment(.center).padding(.horizontal, 40)
        HStack {
          if preferences.settingsSection != .general {
            roundButton("chevron.left", t("返回", "Back")) { navigate(.general) }
          }
          Spacer()
          roundButton("xmark", t("关闭设置", "Close settings"), action: onDismiss)
        }
      }.frame(height: 26)
      switch preferences.settingsSection {
      case .general: general
      case .languages: languageList
      case .appearance: appearance
      case .about: DesktopAboutView(preferences: preferences)
      }
      if let problem = preferences.error {
        Text(problem).font(Theme.font(12.5)).foregroundStyle(Color(rgb: 0xc9372c)).textSelection(
          .enabled)
      }
      if preferences.installedVersion != "—" {
        Text("SupaMec Lark " + preferences.installedVersion).font(Theme.font(12.5))
          .foregroundStyle(settingsGray).frame(maxWidth: .infinity)
      }
    }.padding(.top, 22).padding(.horizontal, 24).padding(.bottom, 20)
  }
  private func roundButton(_ symbol: String, _ label: String, action: @escaping () -> Void)
    -> some View
  {
    Button(action: action) {
      Image(systemName: symbol).font(.system(size: 12, weight: .semibold))
        .foregroundStyle(Color(rgb: 0x5f5f64)).frame(width: 30, height: 30)
        .background(.black.opacity(0.05), in: Circle())
    }.buttonStyle(.plain).accessibilityLabel(label).help(label)
  }
  private func section<Content: View>(_ label: String, @ViewBuilder content: () -> Content)
    -> some View
  {
    VStack(alignment: .leading, spacing: 8) {
      Text(label).font(Theme.font(13, .medium)).foregroundStyle(settingsGray).frame(minHeight: 19).padding(.top, 2).padding(.leading, 4)
      content()
    }
  }
  private func navigation(
    _ text: String, value: String? = nil, icon: String? = nil, action: @escaping () -> Void
  ) -> some View {
    Button(action: action) {
      SettingsTile {
        if let icon {
          Image(systemName: icon).font(.system(size: 17)).foregroundStyle(Color(rgb: 0x4a4a50))
        }
        Text(text).font(Theme.font(14.5, .medium))
        Spacer(minLength: 0)
        if let value { Text(value).font(Theme.font(14)).foregroundStyle(settingsGray) }
        Image(systemName: "chevron.right").font(.system(size: 12, weight: .semibold))
          .foregroundStyle(settingsGray)
      }
    }.buttonStyle(.plain)
  }
  private var languages: [(String, String)] {
    [("system", t("跟随系统", "System")), ("zh", "简体中文"), ("en", "English")]
  }
  private var general: some View {
    Group {
      navigation(
        t("语言", "Language"), value: languages.first(where: { $0.0 == preferences.language })?.1,
        icon: "globe"
      ) { navigate(.languages) }
      section(t("聊天", "Chats")) {
        SettingsSwitch(
          label: t("长消息总是展开", "Always expand long messages"),
          detail: t("完整显示较长的消息正文。", "Show long messages in full."),
          isOn: $preferences.expandLongMessages)
      }
      section(t("这台电脑", "This computer")) {
        notificationRow
        SettingsSwitch(label: t("提示音", "Notification sound"), isOn: $preferences.sound)
        SettingsSwitch(
          label: t("开机启动", "Open at login"),
          isOn: Binding(
            get: {
              preferences.loginItem == .enabled || preferences.loginItem == .requiresApproval
            },
            set: { preferences.setLoginItem($0) }))
        if preferences.loginItem == .requiresApproval {
          Button(t("在系统设置中批准登录项", "Approve in Login Items Settings")) {
            SMAppService.openSystemSettingsLoginItems()
          }.buttonStyle(.link)
        }
        SettingsSwitch(label: t("显示在菜单栏", "Show in menu bar"), isOn: $preferences.showInMenuBar)
        SettingsTile(height: 56) {
          Text(t("下载位置", "Download location")).font(Theme.font(14.5, .medium)).fixedSize()
          Spacer(minLength: 0)
          Text((preferences.downloadDirectory.path as NSString).abbreviatingWithTildeInPath)
            .font(.system(size: 12.5, design: .monospaced)).foregroundStyle(settingsGray).lineLimit(
              1
            )
            .truncationMode(.middle).help(preferences.downloadDirectory.path)
          Button {
            preferences.chooseDirectory(in: NSApp.keyWindow)
          } label: {
            Text(t("更改…", "Change…")).font(Theme.font(14, .semibold)).padding(.horizontal, 15)
              .frame(height: 34).background(.white, in: Capsule())
              .overlay(Capsule().strokeBorder(.black.opacity(0.12)))
          }.buttonStyle(.plain)
        }
      }
      VStack(spacing: 8) {
        navigation(t("外观", "Appearance"), icon: "textformat.size") { navigate(.appearance) }
        navigation(t("关于与更新", "About & updates"), icon: "info.circle") { navigate(.about) }
      }
    }
  }
  @ViewBuilder private var notificationRow: some View {
    if preferences.permission == .denied {
      VStack(alignment: .leading, spacing: 6) {
        HStack {
          Text(t("通知", "Notifications")).font(Theme.font(14.5, .medium))
          Text(t("已在系统设置中关闭", "Off in System Settings")).font(Theme.font(12.5, .medium))
            .foregroundStyle(Color(rgb: 0xc9372c)).padding(.horizontal, 7).padding(.vertical, 2)
            .background(Color(rgb: 0xfdecea), in: RoundedRectangle(cornerRadius: 6))
          Spacer()
        }
        Button(t("打开系统设置", "Open System Settings")) {
          if let url = URL(
            string: "x-apple.systempreferences:com.apple.Notifications-Settings.extension")
          {
            NSWorkspace.shared.open(url)
          }
        }.buttonStyle(.link)
      }.padding(14).background(Color(rgb: 0xf2f2f5), in: RoundedRectangle(cornerRadius: 12))
    } else {
      SettingsSwitch(
        label: t("通知", "Notifications"),
        isOn: Binding(
          get: { preferences.notifications && preferences.allowed },
          set: { on in Task { await preferences.setNotifications(on) } })
      ).disabled(preferences.requesting)
    }
  }
  private var languageList: some View {
    VStack(spacing: 8) {
      ForEach(languages, id: \.0) { code, label in
        Button {
          preferences.language = code
          navigate(.general)
        } label: {
          SettingsTile {
            Text(label).font(Theme.font(14.5, preferences.language == code ? .semibold : .medium))
            Spacer()
            if preferences.language == code {
              Image(systemName: "checkmark").font(.system(size: 13, weight: .semibold))
            }
          }
        }.buttonStyle(.plain)
      }
    }
  }
  private var appearance: some View {
    VStack(alignment: .leading, spacing: 8) {
      SettingsTile {
        Text(t("消息正文字号", "Message text size")).font(Theme.font(14.5, .medium))
        Spacer()
        Text(
          preferences.messageFontSize.formatted(.number.precision(.fractionLength(0...1))) + " pt"
        )
        .font(Theme.font(14)).foregroundStyle(settingsGray)
        Stepper("", value: $preferences.messageFontSize, in: 12...22, step: 0.5).labelsHidden()
          .accessibilityLabel(t("正文字号", "Message text size"))
      }
      SettingsSwitch(label: t("减少动态效果", "Reduce motion"), isOn: $preferences.reduceMotion)
      Text(t("消息预览", "Message preview")).font(Theme.font(13)).foregroundStyle(settingsGray).padding(
        .top, 8)
      Text(t("明天的讨论，群里见。", "See you in the group chat tomorrow.")).font(
        Theme.font(CGFloat(preferences.messageFontSize))
      )
      .padding(.horizontal, 14).padding(.vertical, 10).background(
        Color(rgb: 0xe4f3ec), in: RoundedRectangle(cornerRadius: 13))
    }
  }
}
