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
  let prepareConnection: () async throws -> Void
  @ObservedObject var prefs = DesktopPreferences.shared
  @Environment(\.accessibilityReduceMotion) var reduced
  @ObservedObject var actions: MessageActions
  @MainActor init(inbox: Inbox, prepareConnection: @escaping () async throws -> Void) {
    self.inbox = inbox
    self.prepareConnection = prepareConnection
    self.actions = inbox.messageActions
  }
  @State var panel: ChatPanel?
  @State var following = true
  @State var finding = false
  @State var groupSearch = false
  @State var filter = ""
  @State var retrying = false
  @State var loginAttempt = 0
  @FocusState var focusedSearch: Bool
  var motion: Animation? { reduced || prefs.reduceMotion ? nil : .easeOut(duration: 0.18) }
  var body: some View {
    HStack(spacing: 0) {
      let reduceAll = reduced || prefs.reduceMotion
      if !inbox.live, let reader = inbox.personalInbox {
        SuperAgentRuntimeDock(store: reader.superAgent, reduceMotion: reduceAll) {
          if inbox.identity != "me" { inbox.selectIdentity("me") }
        }
        SuperAgentSidebarHost(superAgent: reader.superAgent, reduceMotion: reduceAll, onExitMe: {
          if inbox.identity != "me" { inbox.selectIdentity("me") }
        }) {
          sidebar
        }
      } else {
        rail.frame(width: 84)
        sidebar.frame(width: 280)
      }
      let activeWorker = (!inbox.live && inbox.personalInbox != nil && inbox.identity != "me") ? DeskWorker(rawValue: inbox.identity) : nil
      let hideConversation = inbox.remindersOpen || activeWorker != nil
      let mainStage = ZStack {
        Group {
          if let error = inbox.serviceError {
            OfflinePage(
              detail: error, busy: retrying, retry: { Task { await retry() } },
              useLocal: { inbox.switchSource(live: false) })
          } else {
            conversation
          }
        }.opacity(hideConversation ? 0 : 1).disabled(hideConversation)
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
              return AnyView(MessageRow(message:message,sample:true,maxMessageWidth:width,api:inbox.api,actions:actions,
                accountID:nil,ownerName:inbox.ownerName,readOnlySource:true))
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
      if !inbox.live, let reader = inbox.personalInbox {
        SuperAgentStageHost(inbox: inbox, superAgent: reader.superAgent, reader: reader, reduceMotion: reduceAll) {
          mainStage
        }
      } else {
        mainStage
      }
    }
    .foregroundStyle(Theme.ink).preferredColorScheme(.light).background(.white).ignoresSafeArea()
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
      if !inbox.live, let reader = inbox.personalInbox {
        SuperAgentModalHost(inbox: inbox, superAgent: reader.superAgent, desk: reader.desk, reader: reader, reduceMotion: reduced || prefs.reduceMotion)
      }
    }
    .animation(motion, value: inbox.groupEditor?.id)
    .sheet(isPresented: $inbox.sheet, onDismiss: { inbox.closeSheet() }) { connectionSheet }
    .background {
      if !inbox.live, let reader = inbox.personalInbox {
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
  func retry() async {
    guard !retrying else { return }
    retrying = true
    defer { retrying = false }
    do {
      try await prepareConnection()
      if inbox.live {
        if inbox.connection == "busy" || inbox.connection == "expired" {
          inbox.openLogin()
          return
        }
        await inbox.refresh()
      } else {
        inbox.serviceError = nil
        await inbox.restore()
      }
    } catch { inbox.connectionError(error) }
  }
  func toggleFind() {
    withAnimation(motion) { finding.toggle() }
    filter = ""
    focusedSearch = finding
  }
  private var rail: some View {
    VStack(spacing: 0) {
      Color.clear.frame(height: 40)
      ScrollView(.vertical, showsIndicators: false) {
        VStack(spacing: 0) {
          let list =
            inbox.live
            ? [Identity(label: prefs.text("我", "Me"), icon: "me")] : inbox.demo.identities
          ForEach(list) { item in
            let owner = item.id == "me"
            let active = owner && inbox.live || !inbox.live && inbox.identity == item.id
            Button {
              if inbox.live {
                inbox.contacts = false
                inbox.query = ""
              } else {
                withAnimation(motion) { inbox.selectIdentity(item.id) }
              }
            } label: {
              VStack(spacing: 6) {
                Group {
                  if owner && inbox.live {
                    LiveAvatar(
                      api: inbox.api, kind: .me, id: inbox.ownerID ?? "", label: inbox.ownerName,
                      size: 44, accountID: inbox.ownerID)
                  } else if owner {
                    Avatar(key: nil, label: inbox.ownerName, size: 44)
                  } else {
                    Avatar(key: item.icon, label: item.label, size: 44)
                  }
                }.overlay {
                  if active {
                    Circle().stroke(.white, lineWidth: 2).padding(-1)
                    Circle().stroke(Theme.ink, lineWidth: 2).padding(-3)
                  }
                }
                Text(item.label).font(Theme.font(11, .semibold)).lineLimit(2)
              }.frame(width: 72).padding(.vertical, 6).contentShape(Rectangle())
                .overlay(alignment: .leading) {
                  if active {
                    Capsule().fill(Theme.ink).frame(width: 4, height: 32).offset(x: -6, y: -9)
                  }
                }
            }.padding(.bottom, 8)
          }
          Group {
            Button {
              openAgents()
            } label: {
              VStack(spacing: 5) {
                Text("+").font(Theme.font(23, .light)).frame(width: 44, height: 44)
                  .overlay(
                    Circle().strokeBorder(
                      Color(rgb: 0xa59da5), style: StrokeStyle(lineWidth: 1, dash: [3, 2])))
                Text(prefs.text("添加 Agent", "Add agent")).font(Theme.font(11.5, .medium))
              }.padding(.top, 10).frame(width: 83, height: 82, alignment: .top).contentShape(
                Rectangle())
            }
          }
        }
      }
      VStack(spacing: 12) {
        Button {
          withAnimation(motion) { inbox.contacts = true }
        } label: {
          VStack(spacing: 5) {
            Picture("find-people", 38, 39)
            Text(prefs.text("找联系人", "Find people")).font(Theme.font(11, .medium))
          }
        }.help(prefs.text("查找联系人", "Find people"))
        Rectangle().fill(Color.black.opacity(0.13)).frame(width: 40, height: 1)
        Button {
          NotificationCenter.default.post(name: .supamecOpenSettings, object: nil)
        } label: {
          Group {
            if inbox.live {
              LiveAvatar(
                api: inbox.api, kind: .me, id: inbox.ownerID ?? "", label: inbox.ownerName,
                size: 34, accountID: inbox.ownerID)
            } else {
              Avatar(key: nil, label: inbox.ownerName, size: 34)
            }
          }.frame(width: 44, height: 44)
        }.help(prefs.text("设置", "Settings")).accessibilityLabel(prefs.text("设置", "Settings"))
          .contextMenu {
            if !inbox.live, let reader = inbox.personalInbox {
              let askName = reader.superAgent.memory.profile.assistantName
              Button(prefs.text("问 \(askName) (⌘K)", "Ask \(askName) (⌘K)")) { reader.desk.paletteOpen = true }
              Button(prefs.text("本地演示 WAL 记录", "Local WAL log")) { reader.desk.walSheetOpen = true }
              Button(inbox.strictHideOnResign
                ? prefs.text("失焦时保持可见（关闭严格隐藏）", "Keep visible when unfocused")
                : prefs.text("失焦时自动隐藏会话", "Hide chats when unfocused")) {
                inbox.toggleStrictHideOnResign()
              }
              Divider()
            }
            Button(prefs.text("设置", "Settings")) {
              NotificationCenter.default.post(name: .supamecOpenSettings, object: nil)
            }
            Button(prefs.text("通道连接", "Channel connection")) { inbox.openLogin() }
          }
      }.padding(.bottom, 16)
    }.background(Theme.rail).overlay(alignment: .trailing) {
      Rectangle().fill(Color.black.opacity(0.05)).frame(width: 1)
    }
  }
  private var sidebar: some View {
    VStack(alignment: .leading, spacing: 0) {
      if !inbox.live, let reader = inbox.personalInbox {
        HStack(spacing: 6) {
          Picture("wordmark", 114, 29)
          Spacer(minLength: 4)
          SuperAgentBrandStatusView(inbox: reader, store: reader.superAgent, desk: reader.desk)
        }
        .padding(.leading, 20)
        .padding(.trailing, 14)
        .padding(.top, 20)
        .frame(height: 64, alignment: .top)
      } else {
        Picture("wordmark", 137, 35).padding(.leading, 24).padding(.top, 19).frame(
          height: 67, alignment: .top)
      }
      if inbox.live || inbox.personalInbox == nil {
      HStack(spacing: 2) {
        ForEach([false, true], id: \.self) { isContacts in
          Button {
            withAnimation(motion) { inbox.contacts = isContacts }
          } label: {
            Text(isContacts ? prefs.text("联系人", "Contacts") : prefs.text("会话", "Chats")).font(
              Theme.font(14, .semibold)
            ).frame(
              maxWidth: .infinity, maxHeight: .infinity
            )
            .background(
              inbox.contacts == isContacts ? Color.white : .clear,
              in: RoundedRectangle(cornerRadius: 9)
            )
            .contentShape(Rectangle())
          }
        }
      }.padding(3).frame(height: 38).background(
        Color(rgb: 0xf0edea), in: RoundedRectangle(cornerRadius: 12)
      )
      .padding(.horizontal, 18).padding(.bottom, 11)
      }
      if inbox.live && !inbox.contacts && groupSearch {
        HStack {
          TextField(prefs.text("搜索群组", "Find groups"), text: $inbox.query).onSubmit {
            Task { await inbox.search() }
          }
          Button(prefs.text("搜索", "Search")) { Task { await inbox.search() } }
        }.padding(.horizontal, 16).padding(.bottom, 8)
      }
      ScrollView {
        VStack(spacing: 0) {
          if inbox.contacts {
            PeoplePane(inbox: inbox).transition(.opacity)
          } else {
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
                  (inbox.live || inbox.accountFeed?.enabled == true)
                    ? prefs.text("创建本机群组", "Create local group")
                    : prefs.text("创建群组", "Create group"))
              }.padding(.horizontal, 3).padding(.bottom, 6)
            }
            if inbox.rooms.isEmpty && (!inbox.hasPersonalDesk || inbox.found != nil || inbox.listError) {
              if inbox.live && inbox.listing {
                LoadingRows(compact: true).padding(.vertical, 12)
              } else {
                hint(
                  inbox.found != nil
                    ? prefs.text("没有匹配的群", "No matching groups")
                    : inbox.listError
                      ? prefs.text("会话列表读取失败", "Couldn’t load chats")
                      : prefs.text("还没有会话", "No chats yet"))
              }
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
            if inbox.live {
              Button(prefs.text("刷新会话", "Refresh chats")) { Task { await inbox.refresh() } }
                .font(Theme.font(12)).foregroundStyle(Theme.muted).padding(.top, 12)
            }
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
        if inbox.live {
          LiveAvatar(
            api: inbox.api, kind: .chat, id: c.id, label: c.title, size: 42,
            accountID: inbox.ownerID)
        } else if let ids = inbox.local.members[c.id], ids.count == 1 {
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
