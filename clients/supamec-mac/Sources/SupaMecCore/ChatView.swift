import AppKit
import CoreText
import SwiftUI
import SupaMecClient

extension Color {
  init(rgb: Int) {
    self.init(
      .sRGB, red: Double(rgb >> 16) / 255, green: Double((rgb >> 8) & 255) / 255,
      blue: Double(rgb & 255) / 255, opacity: 1)
  }
}
enum Theme {
  static var bg: Color { Color(rgb: WorkbenchThemeStore.shared.active.bgHex) }
  static var surface: Color { Color(rgb: WorkbenchThemeStore.shared.active.surfaceHex) }
  static var ink: Color { Color(rgb: WorkbenchThemeStore.shared.active.inkHex) }
  static var muted: Color { Color(rgb: WorkbenchThemeStore.shared.active.mutedHex) }
  static var line: Color { Color(rgb: WorkbenchThemeStore.shared.active.lineHex) }
  static var agent: Color { Color(rgb: WorkbenchThemeStore.shared.active.agentHex) }
  static var purple: Color { Color(rgb: WorkbenchThemeStore.shared.active.badgeBgHex) }
  static var green: Color { Color(rgb: WorkbenchThemeStore.shared.active.greenHex) }
  static var rail: LinearGradient {
    LinearGradient(
      colors: WorkbenchThemeStore.shared.active.railStops.map { Color(rgb: $0) },
      startPoint: .top, endPoint: .bottom)
  }
  static var sidebar: LinearGradient {
    LinearGradient(
      colors: WorkbenchThemeStore.shared.active.sidebarStops.map { Color(rgb: $0) },
      startPoint: .top, endPoint: .bottom)
  }
  static func registerFont() {
    CTFontManagerRegisterFontsForURL(Assets.file("figtree", ext: "ttf") as CFURL, .process, nil)
  }
  private static let fontCache = NSCache<NSString, NSFont>()
  static func nativeFont(_ size: CGFloat, _ weight: Font.Weight = .regular) -> NSFont {
    let value =
      weight == .bold
      ? 700 : weight == .semibold ? 600 : weight == .medium ? 500 : weight == .light ? 300 : 400
    let key = (String(Double(size)) + "-" + String(value)) as NSString
    if let cached = fontCache.object(forKey: key) { return cached }
    let descriptor = NSFontDescriptor(fontAttributes: [
      .name: "Figtree-Light", .variation: [NSNumber(value: 0x7767_6874): NSNumber(value: value)],
    ])
    let font = NSFont(descriptor: descriptor, size: size) ?? .systemFont(ofSize: size)
    fontCache.setObject(font, forKey: key)
    return font
  }
  static func font(_ size: CGFloat, _ weight: Font.Weight = .regular) -> Font {
    Font(nativeFont(size, weight))
  }
}
struct Picture: View {
  let key: String
  let width: CGFloat
  let height: CGFloat
  init(_ key: String, _ width: CGFloat, _ height: CGFloat? = nil) {
    self.key = key
    self.width = width
    self.height = height ?? width
  }
  private static let cache = NSCache<NSString, NSImage>()
  static func image(_ key: String) -> NSImage? {
    if let found = cache.object(forKey: key as NSString) { return found }
    guard let img = NSImage(contentsOf: Assets.file(key)) else { return nil }
    cache.setObject(img, forKey: key as NSString)
    return img
  }
  var body: some View {
    Group {
      if let image = Self.image(key) {
        Image(nsImage: image).resizable().interpolation(.high)
      } else {
        Color.clear
      }
    }.frame(width: width, height: height).accessibilityHidden(true)
  }
}
struct Avatar: View {
  let key: String?
  let label: String
  let size: CGFloat
  static func initialColor(_ label: String) -> Color {
    let colors = [0x905b20, 0x17634e, 0x475d88, 0xa64532, 0x765387, 0x905e51]
    let sum = label.utf8.reduce(UInt32(0)) { $0 &* 31 &+ UInt32($1) }
    return Color(rgb: colors[Int(sum % UInt32(colors.count))])
  }
  var body: some View {
    if let key, key != "W", Picture.image(key) != nil {
      Picture(key, size).clipShape(Circle())
    } else {
      Text(String(label.prefix(1)).uppercased()).font(Theme.font(size * 0.42, .semibold))
        .foregroundStyle(.white)
        .frame(width: size, height: size).background(
          key == "W" ? Theme.green : Self.initialColor(label), in: Circle()
        ).accessibilityHidden(
          true)
    }
  }
}
struct Badge: View {
  let text: String
  let foreground: Color
  let background: Color
  var body: some View {
    Text(text).font(Theme.font(11, .semibold)).foregroundStyle(foreground).padding(.horizontal, 7)
      .frame(height: 19).background(background, in: Capsule()).fixedSize()
  }
}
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
  @ObservedObject private var prefs = DesktopPreferences.shared
  @Environment(\.accessibilityReduceMotion) private var reduced
  @ObservedObject private var actions: MessageActions
  @MainActor init(inbox: Inbox, prepareConnection: @escaping () async throws -> Void) {
    self.inbox = inbox
    self.prepareConnection = prepareConnection
    self.actions = inbox.messageActions
  }
  @State private var panel: ChatPanel?
  @State private var following = true
  @State private var finding = false
  @State private var groupSearch = false
  @State private var filter = ""
  @State private var retrying = false
  @State private var loginAttempt = 0
  @FocusState private var focusedSearch: Bool
  private var motion: Animation? { reduced || prefs.reduceMotion ? nil : .easeOut(duration: 0.18) }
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
  private func openAgents(_ prompt: String = "") {
    let runtimeFilter = inbox.identity == "me" ? nil : "local:\(inbox.identity)"
    panel = .cockpit(prompt, runtimeFilter)
  }
  private func retry() async {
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
  private func toggleFind() {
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
              Button(prefs.text("问 Personal Agent (⌘K)", "Ask Personal Agent (⌘K)")) { reader.desk.paletteOpen = true }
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
  private func hint(_ text: String) -> some View {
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
  private var conversation: some View {
    VStack(alignment: .leading, spacing: 0) {
      HStack(spacing: 11) {
        VStack(alignment: .leading, spacing: 5) {
          Text(inbox.room?.title ?? prefs.text("外部消息", "Channel messages")).font(
            Theme.font(19, .semibold)
          ).tracking(-0.35).lineLimit(1)
          Text(subtitle).font(Theme.font(14)).foregroundStyle(Theme.muted).lineLimit(1)
        }
        Spacer(minLength: 6)
        if let room = inbox.room {
          Button {
            if inbox.canEditMembers(room) {
              inbox.groupEditor = GroupDestination(chat: room)
            } else {
              inbox.details = inbox.details?.id == room.id ? nil : room
            }
          } label: {
            HStack(spacing: 6) {
              Image(systemName: inbox.canEditMembers(room) ? "plus" : "info.circle").font(
                .system(size: 13, weight: .medium))
              Text(
                inbox.canEditMembers(room)
                  ? prefs.text("添加成员", "Add members") : prefs.text("会话详情", "Chat details")
              ).font(Theme.font(14, .semibold))
            }.padding(.horizontal, 15).frame(height: 38).background(
              Color(rgb: 0xf4f4f4), in: Capsule())
          }
        }
        Menu {
          Button(prefs.text("查找消息", "Find in chat")) { toggleFind() }.keyboardShortcut(
            "f", modifiers: .command)
          if inbox.live {
            Button(prefs.text("搜索群组", "Find groups")) {
              inbox.contacts = false
              groupSearch.toggle()
            }
          }
          Button(prefs.text("Agent 驾驶舱", "Agent Cockpit")) { openAgents() }
          if let room = inbox.room {
            Button(prefs.text("会话详情", "Chat details")) {
              inbox.details = inbox.details?.id == room.id ? nil : room
            }
          }
          Divider()
          Button(prefs.text("工作区与通道连接", "Workspace & channel connection")) { inbox.openLogin() }
          Button(prefs.text("设置", "Settings")) {
            NotificationCenter.default.post(name: .supamecOpenSettings, object: nil)
          }
        } label: {
          Image(systemName: "ellipsis").font(.system(size: 18, weight: .semibold)).frame(
            width: 38, height: 38
          )
          .background(Color(rgb: 0xf4f4f4), in: Circle())
        }.menuStyle(.borderlessButton).menuIndicator(.hidden).frame(width: 38, height: 38)
          .background(Color(rgb: 0xf4f4f4), in: Circle()).accessibilityLabel(
            prefs.text("更多操作", "More actions"))
      }.padding(.horizontal, 24).frame(height: 88).overlay(alignment: .bottom) {
        Rectangle().fill(Theme.line).frame(height: 1)
      }
      if finding {
        HStack {
          Image(systemName: "magnifyingglass").foregroundStyle(Theme.muted)
          TextField(prefs.text("查找已加载的消息", "Find in loaded messages"), text: $filter).focused(
            $focusedSearch
          ).textFieldStyle(.plain)
          if !filter.isEmpty {
            Text(String(visible.count)).font(.caption).foregroundStyle(Theme.muted)
          }
          Button {
            toggleFind()
          } label: {
            Image(systemName: "xmark.circle.fill").foregroundStyle(Theme.muted)
          }.keyboardShortcut(.escape)
        }.padding(.horizontal, 24).padding(.vertical, 10).background(Color(rgb: 0xf7f6fa))
          .transition(.opacity)
      }
      transcript.id(inbox.selected)
      if inbox.live && !statusNote.isEmpty && !inbox.timeline.isEmpty {
        HStack {
          Text(statusNote)
          Spacer()
          Button(prefs.text("重试", "Retry")) { Task { await retry() } }
        }
        .font(Theme.font(12)).padding(8).background(Color(rgb: 0xfaf8f2))
      }
      if let chat = inbox.room {
        if let scope = inbox.commandScope(chat.id) {
          RoomJobStrip(
            listener: inbox.listener, scope: scope, live: inbox.live,
            insert: { result in
              let old = actions.draft(chat.id, inbox.live).text
              actions.setText(old.isEmpty ? result : old + "\n" + result, chat.id, inbox.live)
            }, inspect: { openAgents() }
          ).onAppear { inbox.resumeRoomJob(chat.id) }
        }
        ComposerView(
          actions: actions, chat: chat, live: inbox.live, api: inbox.api,
          draftOnly: inbox.isAccountRoom(chat.id), localPeople: inbox.people.filter {
            inbox.local.members[chat.id]?.contains($0.id) == true
          }, ownerName: inbox.ownerName, ownerID: inbox.ownerID, commit: inbox.commit
        )
        .id((inbox.live ? "lark:" : "local:") + chat.id)
      }
    }.frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading).background(.white)
      .overlay(alignment: .trailing) {
        if let room = inbox.details, !inbox.isAccountRoom(room.id) || inbox.accountRooms.contains(where:{$0.id==room.id}) {
          RoomInfo(inbox: inbox, chat: room, onClose: { inbox.details = nil })
            .padding(.top, 88).transition(.move(edge: .trailing).combined(with: .opacity))
        }
      }.animation(
        reduced || prefs.reduceMotion ? nil : .easeOut(duration: 0.22), value: inbox.details?.id)
  }
  private var subtitle: String {
    if inbox.isAccountRoom(inbox.selected) { return prefs.text("外部通道 · 可阅读与保存草稿","Channel · history and drafts") }
    if inbox.live { return prefs.text("外部通道 · 消息与文件", "Channel · messages and files") }
    if let id = inbox.selected, let people = inbox.local.members[id] {
      let agents = people.filter { ["supamec", "codex", "claude", "chatgpt", "manus", "hermes"].contains($0) }
        .count
      let humans = people.count - agents
      return prefs.text(
        "\(agents) 个 Agent · \(humans) 人",
        "\(agents) " + (agents == 1 ? "agent" : "agents") + " · " + String(humans)
          + (humans == 1 ? " person" : " people"))
    }
    if inbox.selected == "seed" { return "4 agents · 3 people" }
    return prefs.text("本机工作区", "Local workspace")
  }
  private var visible: [Message] {
    filter.isEmpty
      ? inbox.timeline
      : inbox.timeline.filter {
        $0.body.localizedCaseInsensitiveContains(filter)
          || $0.title.localizedCaseInsensitiveContains(filter)
      }
  }
  @ViewBuilder private var transcript: some View {
    if inbox.selectedAccountRoom != nil,let feed=inbox.accountFeed,feed.historyError != nil {
      VStack { Text(verbatim:feed.historyError ?? "").font(Theme.font(13)).foregroundStyle(Theme.muted)
        Button(prefs.text("重试", "Retry")) { Task { await inbox.readSelectedAccountRoom() } }
      }.frame(maxWidth:.infinity,maxHeight:.infinity)
    } else if inbox.selectedAccountRoom != nil, inbox.accountFeed?.loadingHistory == true, inbox.timeline.isEmpty {
      LoadingRows(compact:false).padding(24).frame(maxWidth:.infinity,maxHeight:.infinity,alignment:.topLeading)
    } else if inbox.timeline.isEmpty
      && (inbox.listError && inbox.room == nil
        || inbox.live
          && (["retry", "busy", "expired"].contains(inbox.connection)
            || inbox.selected.map { inbox.failedHistory.contains($0) } == true))
    {
      OfflinePage(
        detail: statusNote.isEmpty
          ? prefs.text("请检查网络后重试。", "Check your connection and try again.") : statusNote,
        busy: retrying, retry: { Task { await retry() } },
        useLocal: { inbox.switchSource(live: false) })
    } else if inbox.timeline.isEmpty && inbox.live && inbox.listing && inbox.rooms.isEmpty {
      SupaMecBootPage()
    } else if inbox.timeline.isEmpty && inbox.live
      && (inbox.listing || inbox.selected.map { inbox.loading.contains($0) } == true)
    {
      LoadingRows(compact: false).padding(24).frame(
        maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
    } else if visible.isEmpty && showInvitation && filter.isEmpty {
      ScrollView { inviteBanner.padding(.top, 12) }
    } else if visible.isEmpty {
      EmptyPane(
        icon: filter.isEmpty ? "bubble.left.and.bubble.right" : "text.magnifyingglass",
        title: filter.isEmpty
          ? prefs.text("还没有消息", "No messages yet") : prefs.text("没有匹配的消息", "No matches"),
        detail: filter.isEmpty
          ? (inbox.room == nil
            ? prefs.text("选一个会话，或从联系人开始。", "Choose a chat or open a contact.")
            : inbox.isAccountRoom(inbox.selected) ? prefs.text("此会话当前没有可读的历史消息。","There are no visible messages in this chat.")
              : prefs.text("发送第一条消息，开始这段对话。", "Send the first message to start this conversation."))
          : prefs.text("试试其他关键词或发言人。", "Try another word or sender."))
    } else {
      GeometryReader { transcriptGeometry in
        ScrollViewReader { proxy in
          ScrollView {
            let lastVisible = visible.last?.id
            LazyVStack(alignment: .leading, spacing: 0) {
              if inbox.selectedAccountRoom != nil, inbox.accountFeed?.hasOlderMessages == true {
                Button(prefs.text("加载较早的消息", "Load earlier messages")) { Task { await inbox.readSelectedAccountRoom(older:true) } }
                  .font(Theme.font(12)).foregroundStyle(Theme.agent).disabled(inbox.accountFeed?.loadingHistory == true)
              } else if inbox.live, let id = inbox.selected, (inbox.timeline.first?.position ?? 0) > 1,
                !inbox.exhausted.contains(id)
              {
                Button(prefs.text("加载较早的消息", "Load earlier messages")) {
                  Task { await inbox.older() }
                }.font(Theme.font(12)).foregroundStyle(Theme.agent)
              }
              if showInvitation && filter.isEmpty { inviteBanner.padding(.bottom, 15.5) }
              ForEach(visible) { m in
                MessageRow(
                  message: m, sample: !inbox.live,
                  maxMessageWidth: max(160, (transcriptGeometry.size.width - 48) * 0.88),
                  api: inbox.api, actions: actions, accountID: inbox.ownerID,
                  ownerName: inbox.ownerName,
                  reply: { actions.beginReply(m, live: inbox.live, inThread: false) },
                  zoom: { panel = .chart },
                  openAttachment: {
                    Task {
                      await actions.attachment(m, live: inbox.live, api: inbox.api, preview: true)
                    }
                  }, readOnlySource: inbox.isAccountRoom(m.chatId)
                )
                .id(m.id).contextMenu {
                  if inbox.isAccountRoom(m.chatId) {
                    Button(prefs.text("复制消息","Copy message")) {
                      NSPasteboard.general.clearContents()
                      NSPasteboard.general.setString(m.text,forType:.string)
                    }
                  } else {
                    MessageActionMenu(actions:actions,message:m,live:inbox.live,api:inbox.api,
                      rooms:inbox.allRooms.filter { !inbox.isAccountRoom($0.id) },commit:inbox.commit)
                    Divider()
                    Button(prefs.text("交给本机 Agent…", "Open in local agent…")) { openAgents(m.body) }
                  }
                }.padding(.bottom, m.id == lastVisible ? 0 : 15.5).transition(.opacity)
              }
              Color.clear.frame(height: 1).id("end-of-stream").onAppear { following = true }
                .onDisappear { following = false }
            }.padding(.horizontal, 24).padding(.top, 12).padding(.bottom, 6)
          }.onChange(of: inbox.timeline.last?.id) { _ in
            if filter.isEmpty && (following || inbox.timeline.last?.own == true) {
              withAnimation(motion) { proxy.scrollTo("end-of-stream", anchor: .bottom) }
            }
          }.onAppear {
            if !inbox.timeline.isEmpty && (inbox.live || inbox.selected != "seed") {
              proxy.scrollTo("end-of-stream", anchor: .bottom)
            }
          }
        }
      }
    }
  }
  private var showInvitation: Bool {
    guard !inbox.live, let room = inbox.room else { return false }
    return inbox.canEditMembers(room) && inbox.local.members[room.id] == ["me"]
  }
  private var inviteBanner: some View {
    VStack(spacing: 0) {
      Picture("invite-friends", 278, 114).padding(.top, 9).padding(.bottom, 56)
      Text(prefs.text("邀请拥有 Agent 的朋友", "Invite a friend who has agents")).font(
        Theme.font(24, .medium)
      ).tracking(-0.45)
      Text(
        prefs.text(
          "添加成员后，你就可以在这个本机群组中与他们的 Agent 对话，一起讨论和处理工作。",
          "Add members to this local group. Once they join, you can chat with their agents and work together here."
        )
      )
      .font(Theme.font(15.5)).foregroundStyle(Theme.muted).multilineTextAlignment(.center)
      .lineSpacing(4).frame(
        maxWidth: 510
      ).padding(.top, 9)
      Button {
        if let room = inbox.room { inbox.groupEditor = GroupDestination(chat: room) }
      } label: {
        Label(prefs.text("添加成员", "Add members"), systemImage: "person.badge.plus").padding(
          .horizontal, 23
        ).frame(height: 46).background(Theme.ink, in: Capsule()).foregroundStyle(.white)
      }.font(Theme.font(15.5, .medium)).padding(.top, 20)
    }.padding(.bottom, 12).frame(maxWidth: .infinity)
  }

  private var statusNote: String {
    switch inbox.connection {
    case "busy":
      return prefs.text(
        "此账号的监听器正在其他进程中使用。释放后可重新连接。",
        "Another process is listening on this account. Reconnect when it is free.")
    case "expired":
      return prefs.text("通道登录已失效，请点右上角重新扫码。", "Sign in again to continue receiving channel messages.")
    case "retry":
      return prefs.text(
        "正在重连，恢复后会补取会话历史。", "Reconnecting. Chat history will sync when the connection recovers.")
    default: return inbox.note
    }
  }
  private var connectionSheet: some View {
    VStack(alignment: .leading, spacing: 16) {
      HStack {
        Text(prefs.text("通道消息流", "Channel connection")).font(Theme.font(21, .bold))
        Spacer()
        Button {
          inbox.closeSheet()
        } label: {
          Image(systemName: "xmark.circle.fill").foregroundStyle(Theme.muted)
        }
      }
      Text(inbox.loginNote).font(Theme.font(14)).fixedSize(horizontal: false, vertical: true)
      if inbox.loginFailedToLoad {
        Button(prefs.text("重新连接", "Try again")) {
          inbox.openLogin()
          loginAttempt += 1
        }.buttonStyle(.bordered)
      } else if inbox.login == nil || (inbox.login?.loginPending == true && inbox.code == nil)
        || inbox.loginBusy
      {
        HStack {
          ProgressView().controlSize(.small)
          Text(prefs.text("正在连接…", "Connecting…")).font(.caption)
        }
      }
      if let code = inbox.code {
        HStack {
          Spacer()
          Image(nsImage: code).interpolation(.none).resizable().scaledToFit().frame(
            width: 210, height: 210)
          Spacer()
        }
      }
      HStack {
        Button(prefs.text("打开本机工作区", "Open local workspace")) { inbox.switchSource(live: false) }
        Spacer()
        Button {
          Task { await inbox.loginAction() }
        } label: {
          Text(
            inbox.login?.loginPending == true
              ? prefs.text("等待扫码", "Waiting for scan")
              : inbox.login?.signedIn == true && inbox.login?.feed != "expired"
                ? prefs.text("打开消息通道", "Open Channel") : prefs.text("获取登录二维码", "Get sign-in code")
          )
          .padding(.vertical, 8).padding(.horizontal, 15).foregroundStyle(.white).background(
            Theme.ink, in: Capsule())
        }.disabled(inbox.login == nil || inbox.loginBusy || inbox.login?.loginPending == true)
      }.font(Theme.font(13, .semibold))
    }.padding(24).frame(width: 380).background(Theme.rail).foregroundStyle(Theme.ink).buttonStyle(
      .plain
    )
    .task(id: loginAttempt) {
      do {
        try await prepareConnection()
        await inbox.pollLogin()
      } catch { inbox.connectionError(error) }
    }
  }
}

struct Bubble: Shape {
  var own = false
  func path(in r: CGRect) -> Path {
    let big = min(16, r.height / 2, r.width / 2)
    let small = min(6, big)
    var p = Path()
    p.move(to: CGPoint(x: small, y: 0))
    p.addLine(to: CGPoint(x: r.maxX - big, y: 0))
    p.addQuadCurve(to: CGPoint(x: r.maxX, y: big), control: CGPoint(x: r.maxX, y: 0))
    p.addLine(to: CGPoint(x: r.maxX, y: r.maxY - big))
    p.addQuadCurve(to: CGPoint(x: r.maxX - big, y: r.maxY), control: CGPoint(x: r.maxX, y: r.maxY))
    p.addLine(to: CGPoint(x: big, y: r.maxY))
    p.addQuadCurve(to: CGPoint(x: 0, y: r.maxY - big), control: CGPoint(x: 0, y: r.maxY))
    p.addLine(to: CGPoint(x: 0, y: small))
    p.addQuadCurve(to: CGPoint(x: small, y: 0), control: .zero)
    p.closeSubpath()
    return own ? p.applying(CGAffineTransform(a: -1, b: 0, c: 0, d: 1, tx: r.width, ty: 0)) : p
  }
}
struct MessageRow: View {
  let message: Message
  let sample: Bool
  let maxMessageWidth: CGFloat
  let api: Backend
  @ObservedObject var actions: MessageActions
  let accountID: String?
  let ownerName: String
  @State private var hover = false
  @State private var expanded = false
  var reply: () -> Void = {}
  var zoom: () -> Void = {}
  var openAttachment: () -> Void = {}
  var readOnlySource = false
  @ObservedObject private var prefs = DesktopPreferences.shared
  private var human: Bool { message.role == "Human" || message.own }
  private var author: some View {
    HStack(spacing: 8) {
      Text(message.own ? ownerName : message.title).font(Theme.font(14, .semibold)).lineLimit(1)
      if let role = message.own ? prefs.text("你", "You") : message.role {
        Badge(
          text: role, foreground: human ? .white : Theme.agent,
          background: message.own ? Theme.ink : human ? Theme.green : Theme.purple)
      }
      Text(message.timeLabel).font(Theme.font(12.5)).foregroundStyle(Theme.muted).fixedSize()
      if !readOnlySource && !message.own && (sample || hover) {
        Button(action: reply) {
          Label(prefs.text("回复", "Reply"), systemImage: "arrowshape.turn.up.left")
        }
        .foregroundStyle(Theme.muted).font(Theme.font(12, .medium))
      }
      if message.decoration == "mention" {
        Badge(
          text: "Mentions you", foreground: Color(rgb: 0x865a09), background: Color(rgb: 0xfff2cd))
      }
    }.frame(minHeight: 19)
  }
  @ViewBuilder private var face: some View {
    if sample {
      Avatar(
        key: message.own ? nil : message.sender, label: message.own ? ownerName : message.title,
        size: 36)
    } else {
      LiveAvatar(
        api: api, kind: message.own ? .me : .user,
        id: message.own ? accountID ?? "" : message.sender,
        label: message.own ? ownerName : message.title, size: 36, accountID: accountID)
    }
  }
  private var messageText: Text {
    let body = readOnlySource ? message.text : message.body
    if message.decoration == "mention", body.hasPrefix("@Greg Holt") {
      return Text("@Greg Holt").foregroundColor(Theme.green).fontWeight(.semibold)
        + Text(String(body.dropFirst(10)))
    }
    return Text(verbatim: body)
  }
  var body: some View {
    HStack(alignment: .top, spacing: 11) {
      if !message.own { face }
      VStack(alignment: message.own ? .trailing : .leading, spacing: 3) {
        author
        bubble
        if let quote = message.replyExcerpt, !quote.isEmpty {
          Label(quote, systemImage: "arrowshape.turn.up.left").font(Theme.font(12)).foregroundStyle(
            Theme.muted
          ).lineLimit(2).padding(.top, 3)
        }
        if message.decoration == "chart" {
          Button(action: zoom) {
            Picture("chart", 250, 129).clipShape(RoundedRectangle(cornerRadius: 16)).shadow(
              color: .black.opacity(0.055), radius: 7, y: 4
            ).padding(.top, 4)
          }.help(prefs.text("查看图片", "View image"))
        }
      }
      if message.own { face }
    }.frame(maxWidth: maxMessageWidth, alignment: message.own ? .trailing : .leading).frame(
      maxWidth: .infinity, alignment: message.own ? .trailing : .leading
    ).onHover { hover = $0 }
  }
  @ViewBuilder private var bubble: some View {
    if !readOnlySource, let content = message.richContent {
      RichMessageContent(
        message: message, content: content, live: !sample, api: api, actions: actions,
        accountID: accountID)
    } else if MessageActions.canDownload(message) && message.decoration != "chart" {
      Button(action: openAttachment) {
        HStack(spacing: 12) {
          Image(systemName: attachmentIcon).font(.system(size: 22, weight: .medium))
            .foregroundStyle(Theme.agent)
            .frame(width: 44, height: 44).background(
              Color.white, in: RoundedRectangle(cornerRadius: 10))
          VStack(alignment: .leading, spacing: 4) {
            Text(message.sdkAttachmentFilename ?? attachmentTitle).font(Theme.font(14, .semibold))
              .lineLimit(1).truncationMode(.middle)
            Text(prefs.text("预览附件", "Preview attachment")).font(Theme.font(12)).foregroundStyle(
              Theme.muted)
          }
          Image(systemName: "arrow.up.left.and.arrow.down.right").font(.caption2).foregroundStyle(
            Theme.muted)
        }.padding(10).background(Color(rgb: 0xf6f5f8), in: Bubble())
      }
    } else {
      let fold =
        !prefs.expandLongMessages
        && (message.body.count > 1000 || message.body.components(separatedBy: "\n").count > 18)
      VStack(alignment: .leading, spacing: 4) {
        messageText.font(Theme.font(prefs.messageFontSize)).foregroundStyle(Theme.ink)
          .lineLimit(fold && !expanded ? 12 : nil)
          .textSelection(.enabled)
          .fixedSize(horizontal: false, vertical: true).frame(minHeight: 22, alignment: .leading)
        if fold {
          Button(expanded ? prefs.text("收起", "Show less") : prefs.text("展开全文", "Show more")) {
            expanded.toggle()
          }.font(Theme.font(12, .semibold)).foregroundStyle(Theme.agent)
        }
      }.padding(.horizontal, 14).padding(.vertical, 9)
        .background(
          human ? Color(rgb: 0xe3f3ec) : Color(rgb: 0xf5f5f7), in: Bubble(own: message.own))
    }
  }
  private var attachmentIcon: String {
    switch message.type.lowercased() {
    case "image", "sticker", "图片": return "photo"
    case "audio", "语音": return "waveform"
    case "media", "video", "视频": return "film"
    default: return "doc"
    }
  }
  private var attachmentTitle: String {
    switch attachmentIcon {
    case "photo": return prefs.text("图片", "Image")
    case "waveform": return prefs.text("语音", "Audio")
    case "film": return prefs.text("视频", "Video")
    default: return prefs.text("文件", "File")
    }
  }
}
