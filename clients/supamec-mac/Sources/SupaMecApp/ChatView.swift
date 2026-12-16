import AppKit
import CoreText
import SwiftUI
import SupaMecClient

enum ChatPanel: Identifiable {
  case cockpit(String, String?)
  case chart
  var id: String {
    switch self {
    case .cockpit: return "cockpit"
    case .chart: return "chart"
    }
  }
}
struct ChatView: View {
  @ObservedObject var inbox: Inbox
  @ObservedObject var prefs = DesktopPreferences.shared
  @ObservedObject var themeStore = WorkbenchThemeStore.shared
  @Environment(\.accessibilityReduceMotion) var reduced
  @ObservedObject var actions: MessageActions
  @MainActor init(inbox: Inbox) {
    self.inbox = inbox
    self.actions = inbox.messageActions
  }
  @State var panel: ChatPanel?
  @State var following = true
  @State var finding = false
  @State var filter = ""
  @FocusState var focusedSearch: Bool
  var motion: Animation? { reduced || prefs.reduceMotion ? nil : .easeOut(duration: 0.18) }
  var body: some View {
    HStack(spacing: 0) {
      let reduceAll = reduced || prefs.reduceMotion
      if let reader = inbox.personalInbox {
        SuperAgentRuntimeDock(store: reader.superAgent, reduceMotion: reduceAll) {
          if inbox.identity != "me" { inbox.selectIdentity("me") }
        }
        SuperAgentSidebarHost(superAgent: reader.superAgent, reduceMotion: reduceAll, onExitMe: {
          if inbox.identity != "me" { inbox.selectIdentity("me") }
        }) {
          sidebar
        }
      } else {
        sidebar.frame(width: 280)
      }
      let activeWorker = (inbox.personalInbox != nil && inbox.identity != "me") ? DeskWorker(rawValue: inbox.identity) : nil
      let hideConversation = inbox.remindersOpen || activeWorker != nil
      let mainStage = ZStack {
        conversation.opacity(hideConversation ? 0 : 1).disabled(hideConversation)
          .allowsHitTesting(!hideConversation).accessibilityHidden(hideConversation)
        if let worker = activeWorker, let reader = inbox.personalInbox {
          WorkerAgentThreadView(worker: worker, inbox: reader) { epId in
            withAnimation(motion) {
              inbox.selectIdentity("me")
              reader.desk.selectedId = epId
              reader.desk.subView = .queue
              inbox.openReminders(ledger: true)
            }
          }
        } else if inbox.remindersOpen, inbox.canOpenReminders, let reader = inbox.personalInbox {
          let sourceRow: (SourceMessage, CGFloat) -> AnyView = { item, width in
              let role = item.role == "human" ? "Human" : item.role == "bot" ? prefs.text("机器人", "Bot") : "Agent"
              let message = Message(id:item.id,chatId:item.stream,sender:item.author,name:item.name,own:item.own,
                text:item.text,type:"text",position:0,time:Double(item.at),role:role)
              return AnyView(MessageRow(message:message,maxMessageWidth:width,actions:actions,
                ownerName:inbox.ownerName,readOnlySource:true))
          }
          if inbox.ledgerOpen {
            PersonalDeskConversation(inbox: reader, messageSize: prefs.messageFontSize,
              english: prefs.text("zh", "en") == "en", reduceMotion: prefs.reduceMotion,
              sourceRow: sourceRow) { worker in
                withAnimation(motion) { inbox.selectIdentity(worker.rawValue) }
              }
          } else {
            PersonalAgentChatView(inbox: reader, english: prefs.text("zh", "en") == "en") { epId, sub in
              withAnimation(motion) {
                if let epId { reader.desk.selectedId = epId }
                reader.desk.subView = sub
                inbox.openReminders(ledger: true)
              }
            }
          }
        }
      }
      if let reader = inbox.personalInbox {
        SuperAgentStageHost(inbox: inbox, superAgent: reader.superAgent, reader: reader, reduceMotion: reduceAll) {
          mainStage
        }
      } else {
        mainStage
      }
    }
    // Language and theme are read statically by L10n/Theme; re-key the tree so a switch repaints everything.
    .id("\(prefs.language)|\(themeStore.active.id)")
    .foregroundStyle(Theme.ink).preferredColorScheme(themeStore.active.isDark ? .dark : .light)
    .background(Theme.surface).ignoresSafeArea()
    .buttonStyle(.plain)
    .disabled(inbox.groupEditor != nil)
    .accessibilityHidden(inbox.groupEditor != nil)
    .overlay {
      if let editor = inbox.groupEditor {
        ZStack {
          Button {
            inbox.groupEditor = nil
          } label: {
            Color(rgb: 0x141028).opacity(0.28).contentShape(Rectangle())
          }.buttonStyle(.plain).focusable(false).accessibilityHidden(true)
          GroupEditor(inbox: inbox, existing: editor.chat, onClose: { inbox.groupEditor = nil })
            .id(editor.id)
        }.transition(.opacity).accessibilityAddTraits(.isModal)
      }
      if let reader = inbox.personalInbox {
        SuperAgentModalHost(inbox: inbox, superAgent: reader.superAgent, desk: reader.desk, reader: reader, reduceMotion: reduced || prefs.reduceMotion)
      }
    }
    .animation(motion, value: inbox.groupEditor?.id)
    .background {
      if let reader = inbox.personalInbox {
        DeskHostOverlays(inbox: inbox, desk: reader.desk, reader: reader)
      }
    }
    .sheet(item: $panel) { which in
      switch which {
      case .cockpit(_, let runtimeFilter):
        VStack(spacing: 0) {
          HStack {
            Text(prefs.text("Dynamic Harness 驾驶舱", "Dynamic Harness Cockpit"))
              .font(Theme.font(15, .bold))
            Spacer()
            Button(prefs.text("关闭", "Close")) { panel = nil }
              .keyboardShortcut(.cancelAction)
          }
          .padding(.horizontal, 18)
          .padding(.vertical, 12)
          Divider()
          if let reader = inbox.personalInbox {
            ScrollView {
              SuperAgentHarnessCockpitView(
                store: reader.superAgent,
                desk: reader.desk,
                filterRuntimeId: runtimeFilter
              )
              .padding(16)
            }
          } else {
            Text(prefs.text("请先连接本机 Core 工作区以打开 Agent 驾驶舱。", "Connect local Core workspace to open the Agent Cockpit."))
              .font(Theme.font(13))
              .foregroundStyle(Theme.muted)
              .padding(28)
          }
        }
        .frame(minWidth: 720, minHeight: 520)
      case .chart:
        VStack(alignment: .trailing) {
          Button(prefs.text("关闭", "Close")) { panel = nil }.keyboardShortcut(.cancelAction)
          if let pic = Picture.image("chart") {
            Image(nsImage: pic).resizable().interpolation(.high).scaledToFit().frame(width: 540)
          }
        }.padding(22)
      }
    }
    .onChange(of: inbox.selected) { _ in
      filter = ""
      if inbox.details?.id != inbox.selected { inbox.details = nil }
      finding = false
      following = true
    }
  }
  func openAgents(_ prompt: String = "") {
    let runtimeFilter = inbox.identity == "me" ? nil : "local:\(inbox.identity)"
    panel = .cockpit(prompt, runtimeFilter)
  }
  func toggleFind() {
    withAnimation(motion) { finding.toggle() }
    filter = ""
    focusedSearch = finding
  }
  private var sidebar: some View {
    VStack(alignment: .leading, spacing: 0) {
      if let reader = inbox.personalInbox {
        HStack(spacing: 6) {
          Picture(WorkbenchThemeStore.shared.active.isDark ? "wordmark-dark" : "wordmark", 114, 29)
          Spacer(minLength: 4)
          SuperAgentBrandStatusView(inbox: reader, store: reader.superAgent, desk: reader.desk)
        }
        .padding(.leading, 20)
        .padding(.trailing, 14)
        .padding(.top, 20)
        .frame(height: 64, alignment: .top)
      } else {
        Picture(WorkbenchThemeStore.shared.active.isDark ? "wordmark-dark" : "wordmark", 137, 35).padding(.leading, 24).padding(.top, 19).frame(
          height: 67, alignment: .top)
      }
      ScrollView {
        VStack(spacing: 0) {
          if inbox.hasPersonalDesk, let reader = inbox.personalInbox {
            SuperAgentNormalPinnedHost(
              inbox: inbox,
              superAgent: reader.superAgent,
              reader: reader,
              reduceMotion: reduced || prefs.reduceMotion,
              english: prefs.text("zh", "en") == "en"
            )
          } else {
            Button {
              inbox.groupEditor = GroupDestination(chat: nil)
            } label: {
              listAction(
                inbox.accountFeed?.enabled == true
                  ? prefs.text("创建本机群组", "Create local group")
                  : prefs.text("创建群组", "Create group"))
            }.padding(.horizontal, 3).padding(.bottom, 6)
          }
          if inbox.rooms.isEmpty && !inbox.hasPersonalDesk {
            hint(prefs.text("还没有会话", "No chats yet"))
          }
          if inbox.hasPersonalDesk && !inbox.rooms.isEmpty {
            DeskSidebarLabel(text: prefs.text("外部会话", "Channel chats"))
          }
          ForEach(inbox.rooms) { chat in roomRow(chat) }
          if let feed=inbox.accountFeed, inbox.canOpenReminders, feed.enabled || feed.directoryError != nil {
            if let problem=feed.directoryError { hint(problem) }
            if feed.hasMoreRooms {
              Button(prefs.text("更多外部会话", "More channel chats")) { Task { await feed.directory(more:true) } }
                .font(Theme.font(12)).foregroundStyle(Theme.agent).padding(.top,8).disabled(feed.loadingRooms)
            }
            Button(prefs.text("刷新会话", "Refresh chats")) { Task { await feed.directory(); await inbox.readSelectedAccountRoom() } }
              .font(Theme.font(12)).foregroundStyle(Theme.muted).padding(.top,8).disabled(feed.loadingRooms)
          }
        }.padding(.horizontal, 13).padding(.bottom, 16)
      }
    }.background(Theme.sidebar).overlay(alignment: .trailing) {
      Rectangle().fill(Theme.line).frame(width: 1)
    }
  }
  private func listAction(_ title: String) -> some View {
    HStack(spacing: 7) {
      Image(systemName: "plus").font(.system(size: 13, weight: .medium))
      Text(title).font(Theme.font(14, .semibold))
    }.frame(maxWidth: .infinity).frame(height: 38)
      .overlay(
        RoundedRectangle(cornerRadius: 19, style: .circular).strokeBorder(Theme.ink, lineWidth: 1.5)
      )
      .clipShape(RoundedRectangle(cornerRadius: 19, style: .circular)).contentShape(Capsule())
  }
  func hint(_ text: String) -> some View {
    Text(text).font(Theme.font(13)).foregroundStyle(Theme.muted).padding()
  }
  private func roomRow(_ c: Chat) -> some View {
    let chosen = !inbox.remindersOpen && c.id == inbox.selected && (inbox.personalInbox?.superAgent.route ?? .normal) == .normal
    return Button {
      withAnimation(motion) { inbox.choose(c) }
    } label: {
      HStack(spacing: 11) {
        if let ids = inbox.local.members[c.id], ids.count == 1 {
          Avatar(key: nil, label: inbox.ownerName, size: 42)
        } else if let k = c.icon, k.hasPrefix("group-") {
          Picture(k, 42, 44)
        } else {
          Avatar(key: c.icon, label: c.title, size: 42)
        }
        VStack(alignment: .leading, spacing: 3) {
          HStack(spacing: 4) {
            Text(c.title).font(Theme.font(14, .bold)).lineLimit(1)
            Spacer(minLength: 0)
            if c.pinned == true || inbox.isMuted(c.id) {
              Image(systemName: c.pinned == true ? "pin.fill" : "bell.slash").font(.system(size: 9))
                .foregroundStyle(Color.gray)
            }
            let displayTime = c.time ?? Message.formattedTime(c.previewTime)
            if !displayTime.isEmpty {
              Text(displayTime).font(Theme.font(11)).foregroundStyle(Theme.muted).fixedSize()
            }
          }
          HStack(spacing: 4) {
            Text(c.preview ?? "").font(Theme.font(12.5)).foregroundStyle(Theme.muted).lineLimit(1)
            if let n = c.unread, n > 0 {
              Spacer(minLength: 0)
              Text(String(n)).font(Theme.font(10, .bold)).foregroundStyle(.white)
                .padding(.horizontal, 5).frame(minWidth: 18, minHeight: 18).background(
                  c.id == "wes" ? Color.red : Color(rgb: 0xb5b5be), in: Capsule())
            }
          }
        }
      }.padding(.leading, 11).padding(.trailing, 11).frame(maxWidth: .infinity).frame(
        height: c.pinned == true ? 66 : 68
      )
      .background(
        chosen
          ? Color(rgb: c.pinned == true ? 0xf9dad3 : 0xf2ece3)
          : c.pinned == true ? Color(rgb: 0xfdece8) : .clear,
        in: RoundedRectangle(cornerRadius: 16)
      )
      .overlay(alignment: .leading) {
        if chosen { Capsule().fill(Theme.ink).frame(width: 4).padding(.vertical, 12) }
      }
      .contentShape(Rectangle())
    }.accessibilityLabel(c.title).contextMenu {
      Button(inbox.isPinned(c) ? prefs.text("取消置顶", "Unpin") : prefs.text("置顶", "Pin")) {
        inbox.togglePin(c)
      }
      Button(inbox.isMuted(c.id) ? prefs.text("开启提醒", "Unmute") : prefs.text("静音", "Mute")) {
        inbox.toggleMute(c.id)
      }
      Button(prefs.text("会话详情", "Chat details")) {
        inbox.choose(c)
        inbox.details = c
      }
    }
  }
}
