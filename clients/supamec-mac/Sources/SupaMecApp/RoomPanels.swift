import AppKit
import SwiftUI

struct GroupEditor: View {
  @ObservedObject var inbox: Inbox
  @Environment(\.dismiss) private var dismiss
  @ObservedObject private var prefs = DesktopPreferences.shared
  let existing: Chat?
  var onClose: (() -> Void)?
  @State private var title: String
  @State private var people: Set<String>
  @State private var escapeMonitor: Any?
  @FocusState private var focused: Bool
  init(inbox: Inbox, existing: Chat? = nil, onClose: (() -> Void)? = nil) {
    self.inbox = inbox
    self.existing = existing
    self.onClose = onClose
    _title = State(initialValue: existing?.name ?? "")
    _people = State(initialValue: Set(existing.flatMap { inbox.local.members[$0.id] } ?? []))
  }
  private func close() {
    if let onClose { onClose() } else { dismiss() }
  }
  var body: some View {
    VStack(spacing: 0) {
      ZStack(alignment: .topTrailing) {
        Text(
          existing == nil ? prefs.text("创建群组", "Create group") : prefs.text("编辑群组", "Edit group")
        )
        .font(Theme.font(20, .bold)).padding(.top, 22).frame(maxWidth: .infinity)
        Button(action: close) {
          Image(systemName: "xmark").font(.system(size: 13, weight: .semibold))
            .frame(width: 32, height: 32).background(Color(rgb: 0xf5f5f7), in: Circle())
        }.keyboardShortcut(.cancelAction).accessibilityLabel(prefs.text("关闭", "Close"))
          .padding(.top, 16).padding(.trailing, 16)
      }
      VStack(alignment: .leading, spacing: 14) {
        TextField(prefs.text("群组名称", "Group name"), text: $title)
          .textFieldStyle(.plain).font(Theme.font(17, .semibold)).focused($focused)
          .padding(.horizontal, 16).frame(height: 48)
          .background(
            focused ? Color.white : Color(rgb: 0xf5f5f7), in: RoundedRectangle(cornerRadius: 14)
          )
          .overlay(
            RoundedRectangle(cornerRadius: 14).strokeBorder(
              focused ? Theme.ink : .clear, lineWidth: 1.5)
          )
          .onSubmit { if !clean.isEmpty { save() } }
        Text(prefs.text("成员", "Members")).font(Theme.font(11.5, .semibold)).foregroundStyle(
          Theme.muted)
        ForEach(inbox.people) { person in
          Button {
            if people.contains(person.id) {
              people.remove(person.id)
            } else {
              people.insert(person.id)
            }
          } label: {
            HStack(spacing: 10) {
              Avatar(key: person.icon, label: person.label, size: 28)
              Text(verbatim: person.label).font(Theme.font(14, .medium))
              Spacer()
              Image(systemName: people.contains(person.id) ? "checkmark.circle.fill" : "circle")
                .foregroundStyle(people.contains(person.id) ? Theme.ink : Theme.muted)
            }.contentShape(Rectangle())
          }
        }
        Text(prefs.text("群组和消息保存在这台 Mac 上。", "The group and its messages are saved on this Mac."))
          .font(Theme.font(12)).foregroundStyle(Theme.muted)
      }.padding(.horizontal, 24).padding(.top, 16)
      Button(action: save) {
        Text(existing == nil ? prefs.text("创建群组", "Create group") : prefs.text("保存", "Save"))
          .font(Theme.font(15, .semibold)).frame(maxWidth: .infinity).frame(height: 46)
          .foregroundStyle(clean.isEmpty ? Color(rgb: 0xa6a6ac) : .white)
          .background(clean.isEmpty ? Color(rgb: 0xe6e6ea) : Theme.ink, in: Capsule())
      }.disabled(clean.isEmpty).keyboardShortcut(.defaultAction).padding(.horizontal, 24)
        .padding(.top, 18).padding(.bottom, 22)
    }.foregroundStyle(Theme.ink).buttonStyle(.plain).frame(width: 400)
      .background {
        RoundedRectangle(cornerRadius: 24).fill(.white).shadow(
          color: .black.opacity(0.14), radius: 28, y: 12)
      }
      .onAppear {
        escapeMonitor = NSEvent.addLocalMonitorForEvents(matching: .keyDown) { event in
          guard event.keyCode == 53, event.window == NSApp.keyWindow,
            (event.window?.firstResponder as? NSTextView)?.hasMarkedText() != true
          else { return event }
          close()
          return nil
        }
      }
      .onDisappear {
        if let escapeMonitor { NSEvent.removeMonitor(escapeMonitor) }
        escapeMonitor = nil
      }
  }
  var clean: String { title.trimmingCharacters(in: .whitespacesAndNewlines) }
  func save() {
    guard !clean.isEmpty else { return }
    if let existing {
      inbox.saveGroup(existing.id, name: clean, members: Array(people))
    } else {
      inbox.makeGroup(clean, members: Array(people))
    }
    close()
  }
}

struct RoomInfo: View {
  @ObservedObject var inbox: Inbox
  let chat: Chat
  let onClose: () -> Void
  @ObservedObject private var prefs = DesktopPreferences.shared
  var body: some View {
    ScrollView {
      VStack(alignment: .leading, spacing: 14) {
        HStack {
          Text(prefs.text("会话详情", "Chat details")).font(Theme.font(15, .bold))
          Spacer()
          Button {
            onClose()
          } label: {
            Image(systemName: "xmark").font(.system(size: 13, weight: .semibold)).frame(
              width: 32, height: 32
            ).contentShape(Circle())
          }.keyboardShortcut(.cancelAction)
        }
        HStack(spacing: 12) {
          Avatar(key: chat.icon, label: chat.title, size: 48)
          VStack(alignment: .leading, spacing: 4) {
            Text(inbox.allRooms.first(where: { $0.id == chat.id })?.title ?? chat.title).font(
              Theme.font(17, .semibold))
            Text(inbox.isAccountRoom(chat.id) ? prefs.text("外部通道", "Channel") : prefs.text("本机工作区", "Local workspace"))
              .font(
                Theme.font(12)
              ).foregroundStyle(Theme.muted)
          }
        }
        Divider()
        Toggle(
          prefs.text("置顶会话", "Pin chat"),
          isOn: Binding(get: { inbox.isPinned(chat) }, set: { _ in inbox.togglePin(chat) }))
        Toggle(
          prefs.text("消息免打扰", "Mute notifications"),
          isOn: Binding(get: { inbox.isMuted(chat.id) }, set: { _ in inbox.toggleMute(chat.id) }))
        if let scope = inbox.commandScope(chat.id) {
          Divider()
          RoomListenerToggle(listener: inbox.listener, scope: scope)
        }
        if let members = inbox.local.members[chat.id] {
          Divider()
          Text(prefs.text("成员", "Members")).font(Theme.font(13, .semibold)).foregroundStyle(
            Theme.muted)
          ForEach(members, id: \.self) { id in
            let name =
              id == "me"
              ? prefs.text("我", "Me") : inbox.people.first(where: { $0.id == id })?.label ?? id
            HStack {
              Avatar(key: id, label: name, size: 36)
              Text(name)
            }
          }
          if chat.id.hasPrefix("group-") {
            Button(prefs.text("编辑群名和成员…", "Edit group name and members…")) {
              onClose()
              inbox.groupEditor = GroupDestination(chat: chat)
            }
            .foregroundStyle(Theme.agent)
          }
        }
      }.padding(.horizontal, 20).padding(.top, 14).padding(.bottom, 18).frame(
        maxWidth: .infinity, alignment: .leading)
    }
    .font(Theme.font(14)).toggleStyle(.switch).frame(width: 300)
    .background {
      Color(rgb: 0xfbfbfc).shadow(color: Color(rgb: 0x1e1446).opacity(0.08), radius: 15, x: -5)
    }
    .overlay(alignment: .leading) { Rectangle().fill(Theme.line).frame(width: 1) }
  }
}
