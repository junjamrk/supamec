import AppKit
import SwiftUI
import SupaMecClient

struct GroupDestination: Identifiable {
  var chat: Chat?
  var id: String { chat?.id ?? "new" }
}

@MainActor
final class Inbox: ObservableObject {
  let localDisplayName: String
  let demo: DemoData
  // The Core launcher injects the private reader for this local owner workspace.
  @Published var personalInbox: CoreInbox? {
    didSet {
      listener.coreClient = personalInbox?.api
    }
  }
  @Published var accountFeed: AccountChatFeed?
  @Published private(set) var ledgerOpen = false
  @Published private(set) var remindersOpen = false
  var canOpenReminders: Bool { personalInbox != nil && identity == "me" }
  var hasPersonalDesk: Bool { personalInbox != nil }
  var strictHideOnResign: Bool { defaults.bool(forKey: "v2.strictHideOnResign") }
  func toggleStrictHideOnResign() {
    defaults.set(!strictHideOnResign, forKey: "v2.strictHideOnResign")
    objectWillChange.send()
  }
  func openReminders(persist: Bool = true, ledger: Bool = false) {
    guard canOpenReminders else { return }
    personalInbox?.resetSuperAgentToNormal()
    NSApp.keyWindow?.makeFirstResponder(nil)
    if persist {
      defaults.set(true, forKey: "v2.showPersonalReminders")
      defaults.set(ledger, forKey: "v2.showPersonalLedger")
    }
    ledgerOpen = ledger
    if isAccountRoom(selected) { accountFeed?.hideHistory(); details=nil }
    remindersOpen = true
  }
  func leaveReminders() {
    guard remindersOpen else { return }
    personalInbox?.closeDetail()
    defaults.set(false, forKey: "v2.showPersonalReminders")
    remindersOpen = false
    ledgerOpen = false
  }
  let messageActions: MessageActions
  let listener: RoomListener
  var ownerName: String { localDisplayName }
  func canEditMembers(_ chat: Chat) -> Bool {
    chat.id.hasPrefix("group-") && local.members[chat.id] != nil
  }
  @Published private(set) var local: LocalWorkspace {
    didSet {
      if let bytes = try? JSONEncoder().encode(local) {
        defaults.set(bytes, forKey: "localWorkspace.v1")
      }
    }
  }
  @Published var selected: String?
  @Published var identity = "me"
  @Published var details: Chat?
  @Published var groupEditor: GroupDestination?
  private let defaults: UserDefaults

  init(
    demo: DemoData, defaults: UserDefaults = .standard,
    localDisplayName: String = NSFullUserName(), attachmentDirectory: URL? = nil
  ) {
    messageActions = MessageActions(defaults: defaults, storage: attachmentDirectory)
    self.localDisplayName = localDisplayName
    self.demo = demo
    listener = RoomListener(defaults: defaults)
    self.defaults = defaults
    local =
      defaults.data(forKey: "localWorkspace.v1").flatMap {
        try? JSONDecoder().decode(LocalWorkspace.self, from: $0)
      } ?? LocalWorkspace()
    selected = local.lastRoom ?? demo.chats.first?.id
  }
  var allRooms: [Chat] { accountRooms + local.chats + demo.chats }
  var rooms: [Chat] {
    var list = allRooms
    if identity != "me" {
      let ids = [
        "chatgpt": ["seed", "pair", "launch", "news"], "claude": ["seed", "launch", "hiring"],
        "codex": ["q4", "news", "hiring"],
      ]
      let allowed = ids[identity] ?? []
      list = list.filter {
        allowed.contains($0.id) || local.members[$0.id]?.contains(identity) == true
      }
    }
    var pinned: [Chat] = []
    var other: [Chat] = []
    for source in list {
      var c = source
      c.pinned = isPinned(c)
      if let m = local.added[c.id]?.last {
        c.preview = m.preview
        c.time = m.timeLabel
      }
      if local.read.contains(c.id) { c.unread = 0 }
      if c.pinned == true { pinned.append(c) } else { other.append(c) }
    }
    return pinned + other
  }
  var room: Chat? { allRooms.first { $0.id == selected } }
  var timeline: [Message] {
    guard let selected else { return [] }
    if isAccountRoom(selected) { return accountTimeline }
    let original = demo.messages.filter { $0.chatId == selected && !local.recalled.contains($0.id) }
    return Message.merge(original, local.added[selected] ?? [])
  }
  private func settingKey(_ id: String) -> String { "local/" + id }
  func isPinned(_ chat: Chat) -> Bool { local.pins[settingKey(chat.id)] ?? chat.pinned ?? false }
  func isMuted(_ id: String) -> Bool {
    local.mutes[settingKey(id)] ?? ["pair", "news"].contains(id)
  }
  func togglePin(_ chat: Chat) { local.pins[settingKey(chat.id)] = !isPinned(chat) }
  func toggleMute(_ id: String) { local.mutes[settingKey(id)] = !isMuted(id) }
  func makeGroup(_ name: String, members: [String]) {
    let label = name.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !label.isEmpty else { return }
    let chat = Chat(id: "group-" + UUID().uuidString, name: label, icon: "group-seed")
    local.chats.insert(chat, at: 0)
    local.members[chat.id] = Array(Set(members + ["me"])).sorted()
    selectIdentity("me")
    choose(chat)
  }
  func saveGroup(_ id: String, name: String, members: [String]) {
    let label = name.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !label.isEmpty,
      let i = local.chats.firstIndex(where: { $0.id == id && id.hasPrefix("group-") })
    else { return }
    local.chats[i].name = label
    local.members[id] = Array(Set(members + ["me"])).sorted()
  }
  var people: [Identity] {
    var ids: Set<String> = []
    return (demo.identities + demo.messages.map { Identity(label: $0.name, icon: $0.sender) })
      .filter { $0.icon != "me" && ids.insert($0.icon).inserted }
  }
  func commit(_ change: ChatMutation) {
    switch change {
    case .upsert(var m):
      guard !isAccountRoom(m.chatId) else { return }
      if m.position == 0 {
        let prior = (local.added[m.chatId] ?? []) + demo.messages.filter { $0.chatId == m.chatId }
        m.position =
          prior.first(where: { $0.id == m.id })?.position
          ?? ((prior.map { $0.position }.max() ?? 0) + 1)
      }
      local.added[m.chatId] = Message.merge(local.added[m.chatId] ?? [], [m])
      observeCommand(m)
    case .recall(let chatId, let id):
      guard !isAccountRoom(chatId) else { return }
      local.added[chatId]?.removeAll { $0.id == id }
      local.recalled.insert(id)
    }
  }
  /// Agent commands typed into a local room run through Core; account rooms are read-only here.
  func commandScope(_ chatID: String) -> String? {
    isAccountRoom(chatID) ? nil : "local/" + chatID
  }
  func postAgent(_ agent: String, _ job: String, _ output: String, to room: String) {
    let id = "agent-" + job
    if local.added[room]?.contains(where: { $0.id == id }) == true { return }
    let name = agent == "claude" ? "Claude Code" : "Codex"
    let m = Message(
      id: id, chatId: room, sender: agent, name: name, own: false, text: output, type: "text",
      position: 0, time: Date().timeIntervalSince1970 * 1000, role: "Local agent")
    commit(.upsert(m))
  }
  func observeCommand(_ message: Message) {
    guard message.own, let scope = commandScope(message.chatId) else { return }
    listener.handle(message, key: scope) { [weak self] agent, job, output in
      self?.postAgent(agent, job, output, to: message.chatId)
    }
  }
  func resumeRoomJob(_ room: String) {
    guard let scope = commandScope(room) else { return }
    listener.resume(scope) { [weak self] agent, job, output in
      self?.postAgent(agent, job, output, to: room)
    }
  }
  func selectIdentity(_ id: String) {
    let returningToOwner = identity != "me" && id == "me"
    if id != "me" {
      personalInbox?.closeDetail()
      remindersOpen = false
      ledgerOpen = false
    } else if !returningToOwner {
      leaveReminders()
    }
    if identity != id { accountFeed?.hideHistory(); if isAccountRoom(details?.id) { details=nil } }
    identity = id
    if returningToOwner, canOpenReminders, defaults.object(forKey: "v2.showPersonalReminders") as? Bool ?? true {
      let showLedger = defaults.object(forKey: "v2.showPersonalLedger") as? Bool ?? true
      openReminders(persist: false, ledger: showLedger)
      return
    }
    if !rooms.contains(where: { $0.id == selected }) { selected = rooms.first?.id }
    if isAccountRoom(selected) { Task { await readSelectedAccountRoom() } }
  }
  func choose(_ chat: Chat) {
    personalInbox?.resetSuperAgentToNormal()
    leaveReminders()
    if selected != chat.id { accountFeed?.hideHistory(); details=nil }
    selected = chat.id
    if isAccountRoom(chat.id) { Task { await readSelectedAccountRoom() } }
    local.lastRoom = chat.id
    local.read.insert(chat.id)
  }
}
