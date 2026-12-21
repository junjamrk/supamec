import SwiftUI

public struct ChiefPaletteSheet: View {
  @ObservedObject private var desk: DeskStore
  @ObservedObject private var superAgent: SuperAgentStore
  @ObservedObject private var memory: DualBrainMemoryStore
  let onNavigateDesk: (DeskSubView) -> Void
  let onNavigateChief: () -> Void
  private let context: SessionContext
  @State private var origin: ChiefDraft?
  @State private var failure: String?
  @State private var query = ""

  public init(inbox: CoreInbox, onNavigateDesk: @escaping (DeskSubView) -> Void, onNavigateChief: @escaping () -> Void) {
    self.desk = inbox.desk
    context = SessionContext(reader: inbox, navigation: inbox.superAgent.navigation)
    self.superAgent = inbox.superAgent
    self.memory = inbox.superAgent.memory
    self.onNavigateDesk = onNavigateDesk
    self.onNavigateChief = onNavigateChief
  }

  private struct Command: Identifiable {
    let id: String
    let title: String
    let keywords: String
    let open: () -> Void

    init(_ id: String, _ title: String, _ keywords: String, open: @escaping () -> Void) {
      self.id = id
      self.title = title
      self.keywords = keywords
      self.open = open
    }
  }

  private var commands: [Command] {
    let nav = superAgent.navigation
    let list: [Command] = [
      Command("tasks", sessionText("cmd_tasks_list"), "list 待办 列表") { onNavigateDesk(.queue) },
      Command("canvas", sessionText("cmd_tasks_board"), "board 线索 画布 看板") { onNavigateDesk(.canvas) },
      Command("chief", sessionText("cmd_mec_home", ["name": memory.profile.assistantName]), "mec 幕僚") { onNavigateChief() },
      Command("brain", sessionText("brain_title") + " (⌘0)", "大脑") { nav.showBrain() },
      Command("skills", sessionText("cmd_skills"), "技能") { nav.showBrain(.skills) },
      Command("memory", sessionText("cmd_memory"), "soul 记忆 偏好") { nav.showBrain(.you) },
      Command("routines", sessionText("cmd_routines"), "automations 自动任务") { onNavigateChief() },
      Command("briefings", sessionText("macBriefings"), "简报") { nav.showBriefings() },
      Command("settings", sessionText("cmd_settings"), "market 市场 设置") { nav.showSettings() },
      Command("sources", sessionText("cmd_conns"), "connectors 来源 连接") { nav.showSettings(.sources) },
      Command("profile", sessionText("macProfile"), "avatar 头像 名字") { superAgent.openProfile() },
      Command("vault", sessionText("macVault"), "凭证") { superAgent.openSettings(tab: .vault) },
      Command("preferences", sessionText("macPreferences"), "Mac") { superAgent.openSettings() },
      Command("dock", sessionText("cmd_toggle_rail"), "rail 助手栏") { superAgent.dockCollapsed.toggle() },
    ]
    let text = query.trimmingCharacters(in: .whitespacesAndNewlines)
    let term = (text.hasPrefix(">") ? String(text.dropFirst()) : text).trimmingCharacters(in: .whitespaces)
    return term.isEmpty ? list : list.filter { ("\($0.id) \($0.title) \($0.keywords)").localizedCaseInsensitiveContains(term) }
  }

  private func choose(_ command: Command) {
    desk.paletteOpen = false
    command.open()
  }

  private func submit() {
    let text = query.trimmingCharacters(in: .whitespacesAndNewlines)
    guard desk.paletteOpen, !desk.privacyMasked, !text.isEmpty else { return }
    if text.hasPrefix(">") {
      if text.count > 1, let first = commands.first { choose(first) }
      return
    }
    guard text.utf16.count <= 4000 else {
      failure = sessionText("mac_assistant_tooLong", ["n": "4,000"])
      return
    }
    guard let origin, origin.isCurrent(context), !context.navigation.failed else {
      failure = sessionText("mac_room_changed")
      return
    }
    onNavigateChief()
    if desk.sendChiefMessage(text, input: origin, in: context) {
      desk.paletteOpen = false
    } else {
      failure = sessionText(origin.thinking ? "mac_assistant_wait" : "mac_room_changed")
    }
  }

  public var body: some View {
    VStack(spacing: 0) {
      HStack(spacing: 10) {
        SuperAssistantAvatarView(store: superAgent, size: 24)
        TextField(sessionText("palette_placeholder", ["name": memory.profile.assistantName]), text: $query)
          .textFieldStyle(.plain).font(Theme.font(14))
          .accessibilityIdentifier("palette.input")
          .onSubmit(submit)
        Button("Esc") { desk.paletteOpen = false }
          .font(.system(size: 11, design: .monospaced)).foregroundStyle(Theme.muted)
          .keyboardShortcut(.cancelAction)
      }.padding(14).overlay(alignment: .bottom) { Rectangle().fill(Theme.line).frame(height: 1) }

      if let failure { Text(verbatim: failure).font(.caption).foregroundStyle(.red) }
      ScrollView {
        VStack(spacing: 2) {
          let matches = commands
          ForEach(matches) { command in
            paletteRow(command.title) { choose(command) }.accessibilityIdentifier("palette." + command.id)
          }
          if matches.isEmpty && query.trimmingCharacters(in: .whitespaces).hasPrefix(">") {
            Text(sessionText("palette_no_match")).font(Theme.font(12.5)).foregroundStyle(Theme.muted).padding()
          }
        }.padding(8)
      }.frame(maxHeight: 400)
    }
    .frame(width: 500)
    .onAppear {
      if let room = context.navigation.chief {
        origin = context.navigation.chiefDraft(context, session: room)
      }
    }
    .onChange(of: query) { _ in failure = nil }
    .foregroundStyle(Theme.ink)
    .background(Theme.surface, in: RoundedRectangle(cornerRadius: 18))
    .buttonStyle(.plain)
  }

  private func paletteRow(_ title: String, action: @escaping () -> Void) -> some View {
    Button(action: action) {
      HStack {
        Text(title).font(Theme.font(12.5))
        Spacer()
        Text("↵").font(Theme.font(12)).foregroundStyle(Theme.muted)
      }.padding(.horizontal, 12).padding(.vertical, 9).contentShape(Rectangle())
    }
  }
}

public struct DeskWalLogSheet: View {
  @ObservedObject private var desk: DeskStore
  public init(inbox: CoreInbox) { self.desk = inbox.desk }
  public var body: some View {
    VStack(alignment: .leading, spacing: 12) {
      HStack {
        Text(verbatim: sessionText("macDeskReceipts", ["n": String(desk.walCount)])).font(Theme.font(15, .bold))
        Spacer()
        Button(sessionText("btn_close")) { desk.walSheetOpen = false }.font(Theme.font(12)).foregroundStyle(Theme.muted)
      }
      if desk.overlay.walReceipts.isEmpty {
        Text(sessionText("macDeskNoReceipts"))
          .font(Theme.font(12.5)).foregroundStyle(Theme.muted).padding(.vertical, 16)
      } else {
        ScrollView {
          VStack(alignment: .leading, spacing: 10) {
            ForEach(desk.overlay.walReceipts) { w in
              VStack(alignment: .leading, spacing: 4) {
                HStack {
                  Text(verbatim: w.targetLabel).font(Theme.font(12, .semibold))
                  Spacer()
                  Text(verbatim: DeskProjection.shortTime(w.recordedAt)).font(.system(size: 11, design: .monospaced)).foregroundStyle(Theme.muted)
                }
                Text(verbatim: w.text).font(Theme.font(13))
              HStack(spacing: 6) {
                if let badge = w.provenanceBadge {
                  Text(verbatim: badge)
                    .font(.system(size: 10, weight: .bold, design: .monospaced))
                    .foregroundStyle(Theme.agent)
                    .padding(.horizontal, 6).padding(.vertical, 2)
                    .background(Theme.purple, in: Capsule())
                }
                Text(verbatim: w.idempotencyKey).font(.system(size: 10.5, design: .monospaced)).foregroundStyle(Theme.muted)
              }
              }.padding(12).background(DeskColors.inset, in: RoundedRectangle(cornerRadius: 12))
            }
          }
        }.frame(maxHeight: 320)
      }
    }.padding(20).frame(width: 460)
      .foregroundStyle(Theme.ink)
      .background(DeskColors.isDark ? Theme.surface : .clear)
      .buttonStyle(.plain)
  }
}
