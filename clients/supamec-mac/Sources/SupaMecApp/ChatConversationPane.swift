import AppKit
import CoreText
import SwiftUI
import SupaMecClient

extension ChatView {
  var conversation: some View {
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
      let agents = people.filter { ["codex", "claude", "chatgpt", "manus", "hermes"].contains($0) }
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
    } else if inbox.timeline.isEmpty && inbox.live
      && (inbox.listing || inbox.selected.map { inbox.loading.contains($0) } == true)
    {
      if inbox.rooms.isEmpty {
        SupaMecBootPage()
      } else {
        LoadingRows(compact: false).padding(24).frame(
          maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
      }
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
  var connectionSheet: some View {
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
