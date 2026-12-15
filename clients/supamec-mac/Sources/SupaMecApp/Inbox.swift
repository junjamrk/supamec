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
  var canOpenReminders: Bool { personalInbox != nil && !live && identity == "me" && !contacts }
  var hasPersonalDesk: Bool { personalInbox != nil && !live && !contacts }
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
  let api: AccountControls
  let messageActions: MessageActions
  let listener: RoomListener
  @Published private(set) var ownerID: String?
  @Published private var accountName = ""
  var ownerName: String {
    live && !accountName.isEmpty
      ? accountName : (live ? DesktopPreferences.shared.text("我", "Me") : localDisplayName)
  }
  func canEditMembers(_ chat: Chat) -> Bool {
    !live && chat.id.hasPrefix("group-") && local.members[chat.id] != nil
  }
  @Published private(set) var live = false
  @Published private(set) var local: LocalWorkspace {
    didSet {
      if let bytes = try? JSONEncoder().encode(local) {
        defaults.set(bytes, forKey: "localWorkspace.v1")
      }
    }
  }
  @Published private(set) var listing = false
  @Published private(set) var listError = false
  @Published private(set) var failedHistory = Set<String>()
  @Published var serviceError: String?
  @Published var selected: String?
  @Published var identity = "me"
  @Published var contacts = false { didSet {
    if contacts { personalInbox?.resetSuperAgentToNormal(); leaveReminders(); accountFeed?.hideHistory(); if isAccountRoom(details?.id) { details=nil } }
    else if oldValue && isAccountRoom(selected) { Task { await readSelectedAccountRoom() } }
  } }
  @Published private(set) var liveChats: [Chat] = []
  @Published private(set) var messages: [String: [Message]] = [:]
  @Published private(set) var found: [Chat]?
  @Published var query = "" {
    didSet {
      if query != oldValue {
        searchID = UUID()
        found = nil
      }
    }
  }
  @Published var details: Chat?
  @Published var groupEditor: GroupDestination?
  @Published var sheet = false
  @Published private(set) var login: AccountStatus?
  @Published private(set) var code: NSImage?
  @Published private(set) var loginNote = ""
  @Published private(set) var loginBusy = false
  @Published private(set) var loginFailedToLoad = false
  @Published private(set) var connection = "idle"
  @Published private(set) var note = ""
  @Published private(set) var loading: Set<String> = []
  @Published private(set) var exhausted: Set<String> = []
  private let defaults: UserDefaults
  private var epoch = UUID()
  private var searchID = UUID()
  private var stream: Task<Void, Never>?
  private var queued = Set<String>()
  private var synced: [String: Int] = [:]
  private var before: [String: Int] = [:]
  private var paging = Set<String>()
  private var loginID = UUID()
  private var waitingForLogin = false

  init(
    demo: DemoData, api: AccountControls, defaults: UserDefaults = .standard,
    localDisplayName: String = NSFullUserName(), attachmentDirectory: URL? = nil
  ) {
    messageActions = MessageActions(defaults: defaults, storage: attachmentDirectory)
    self.localDisplayName = localDisplayName
    self.demo = demo
    self.api = api
    listener = RoomListener(defaults: defaults)
    self.defaults = defaults
    local =
      defaults.data(forKey: "localWorkspace.v1").flatMap {
        try? JSONDecoder().decode(LocalWorkspace.self, from: $0)
      } ?? LocalWorkspace()
    selected = local.lastRoom ?? demo.chats.first?.id
  }
  var allRooms: [Chat] { live ? liveChats : accountRooms + local.chats + demo.chats }
  var rooms: [Chat] {
    var list = live ? found ?? liveChats : allRooms
    if !live, identity != "me" {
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
      if !live {
        if let m = local.added[c.id]?.last {
          c.preview = m.preview
          c.time = m.timeLabel
        }
        if local.read.contains(c.id) { c.unread = 0 }
      }
      if c.pinned == true { pinned.append(c) } else { other.append(c) }
    }
    return pinned + other
  }
  var room: Chat? { allRooms.first { $0.id == selected } }
  var timeline: [Message] {
    guard let selected else { return [] }
    if isAccountRoom(selected) { return accountTimeline }
    if live { return messages[selected] ?? [] }
    let original = demo.messages.filter { $0.chatId == selected && !local.recalled.contains($0.id) }
    return Message.merge(original, local.added[selected] ?? [])
  }
  private func settingKey(_ id: String) -> String { (live ? "lark/" : "local/") + id }
  func isPinned(_ chat: Chat) -> Bool { local.pins[settingKey(chat.id)] ?? chat.pinned ?? false }
  func isMuted(_ id: String) -> Bool {
    local.mutes[settingKey(id)] ?? (!live && ["pair", "news"].contains(id))
  }
  func togglePin(_ chat: Chat) { local.pins[settingKey(chat.id)] = !isPinned(chat) }
  func toggleMute(_ id: String) { local.mutes[settingKey(id)] = !isMuted(id) }
  func makeGroup(_ name: String, members: [String]) {
    let label = name.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !label.isEmpty else { return }
    if live { switchSource(live: false) }
    let chat = Chat(id: "group-" + UUID().uuidString, name: label, icon: "group-seed")
    local.chats.insert(chat, at: 0)
    local.members[chat.id] = Array(Set(members + ["me"])).sorted()
    selectIdentity("me")
    choose(chat)
    contacts = false
  }
  func saveGroup(_ id: String, name: String, members: [String]) {
    let label = name.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !label.isEmpty,
      let i = local.chats.firstIndex(where: { $0.id == id && id.hasPrefix("group-") })
    else { return }
    local.chats[i].name = label
    local.members[id] = Array(Set(members + ["me"])).sorted()
  }
  func openPerson(_ person: Identity) {
    guard !live else { return }
    let id = person.icon == "W" ? "wes" : "direct-" + person.icon
    let chat = allRooms.first { $0.id == id } ?? Chat(id: id, name: person.label, icon: person.icon)
    if !allRooms.contains(where: { $0.id == id }) {
      local.chats.insert(chat, at: 0)
      local.members[id] = ["me", person.icon]
    }
    selectIdentity("me")
    choose(chat)
    contacts = false
  }
  var people: [Identity] {
    var ids: Set<String> = []
    return (demo.identities + demo.messages.map { Identity(label: $0.name, icon: $0.sender) })
      .filter { $0.icon != "me" && ids.insert($0.icon).inserted }
  }
  func commit(_ change: ChatMutation) {
    switch change {
    case .upsert(let remote, var m):
      guard !isAccountRoom(m.chatId) else { return }
      guard !remote || live else { return }
      let prior =
        remote
        ? messages[m.chatId] ?? []
        : (local.added[m.chatId] ?? []) + demo.messages.filter { $0.chatId == m.chatId }
      if m.position == 0 {
        m.position =
          prior.first(where: { $0.id == m.id })?.position
          ?? ((prior.map { $0.position }.max() ?? 0) + 1)
      }
      if remote {
        receive(m)
      } else {
        local.added[m.chatId] = Message.merge(local.added[m.chatId] ?? [], [m])
        observeCommand(m, remote: false)
      }
    case .recall(let remote, let chatId, let id):
      guard !isAccountRoom(chatId) else { return }
      if remote && live {
        messages[chatId]?.removeAll { $0.id == id }
        if let i = liveChats.firstIndex(where: { $0.id == chatId }) {
          liveChats[i].preview = messages[chatId]?.last?.preview
        }
      }
      if !remote {
        local.added[chatId]?.removeAll { $0.id == id }
        local.recalled.insert(id)
      }
    }
  }
  func commandScope(_ chatID: String) -> String? {
    if isAccountRoom(chatID) { return nil }
    if !live { return "local/" + chatID }
    return ownerID.map { "lark/" + $0 + "/" + chatID }
  }
  func postAgent(_ agent: String, _ job: String, _ output: String, to room: String) {
    let id = "agent-" + job
    if local.added[room]?.contains(where: { $0.id == id }) == true { return }
    let name = agent == "claude" ? "Claude Code" : "Codex"
    let m = Message(
      id: id, chatId: room, sender: agent, name: name, own: false, text: output, type: "text",
      position: 0, time: Date().timeIntervalSince1970 * 1000, role: "Local agent")
    commit(.upsert(live: false, message: m))
  }
  func observeCommand(_ message: Message, remote: Bool) {
    guard message.own, remote == live, let scope = commandScope(message.chatId),
      !remote || (ownerID != nil && message.sender == ownerID)
    else { return }
    listener.handle(message, key: scope) { [weak self] agent, job, output in
      if !remote { self?.postAgent(agent, job, output, to: message.chatId) }
    }
  }
  func resumeRoomJob(_ room: String) {
    let remote = live
    guard let scope = commandScope(room) else { return }
    listener.resume(scope) { [weak self] agent, job, output in
      if !remote { self?.postAgent(agent, job, output, to: room) }
    }
  }
  var sourceLabel: String {
    guard live else { return "本机工作区" }
    switch connection {
    case "listening": return "通道 · 接收中"
    case "busy": return "通道 · 监听占用"
    case "expired": return "通道 · 需登录"
    default: return "通道 · 连接中"
    }
  }
  func restore() async {
    let preferLive = defaults.object(forKey: "liveSource") as? Bool ?? true
    guard preferLive else { return }
    do { if try await api.status().signedIn { switchSource(live: true) } } catch {
      connectionError(error)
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
    contacts = false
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
    if live, !liveChats.contains(where: { $0.id == chat.id }) { liveChats.insert(chat, at: 0) }
    found = nil
    query = ""
    if selected != chat.id { accountFeed?.hideHistory(); details=nil }
    selected = chat.id
    if isAccountRoom(chat.id) { Task { await readSelectedAccountRoom() } }
    if !live {
      local.lastRoom = chat.id
      local.read.insert(chat.id)
    }
    note = ""
    if let i = liveChats.firstIndex(where: { $0.id == chat.id }) { liveChats[i].unread = 0 }
    if live { Task { await sync(chat.id) } }
  }
  func search() async {
    let q = query.trimmingCharacters(in: .whitespacesAndNewlines)
    let ticket = UUID()
    searchID = ticket
    guard !q.isEmpty, live else {
      found = nil
      return
    }
    do {
      let hits = try await api.groups(q)
      guard live, searchID == ticket else { return }
      found = hits
      note = ""
    } catch { if live && searchID == ticket { note = "群搜索失败，请稍后重试。" } }
  }

  func connectionError(_ error: Error) {
    loginFailedToLoad = true
    loginNote = error.localizedDescription
    if !sheet { serviceError = error.localizedDescription }
  }
  func openLogin() {
    loginID = UUID()
    login = nil
    loginFailedToLoad = false
    code = nil
    loginNote = "正在检查通道账号…"
    sheet = true
  }
  func pollLogin() async {
    let ticket = loginID
    while !Task.isCancelled && sheet && ticket == loginID {
      do {
        let state = try await api.status()
        guard !Task.isCancelled, sheet, ticket == loginID else { return }
        login = state
        loginFailedToLoad = false
        if state.signedIn && state.feed != "expired" && waitingForLogin {
          switchSource(live: true)
          return
        }
        if state.loginPending {
          waitingForLogin = true
          loginNote = "用对应通道手机 App 扫码并确认。"
          if let data = try? await api.qr(), !Task.isCancelled, sheet, ticket == loginID {
            code = NSImage(data: data)
          }
        } else {
          code = nil
          if state.loginFailed { waitingForLogin = false }
          loginNote =
            state.loginFailed
            ? "扫码未完成，可以重新获取二维码。"
            : state.signedIn && state.feed != "expired"
              ? "账号已登录，可打开通道消息流。" : "连接后可以搜索群组、查看历史并接收新消息。"
        }
      } catch {
        if !Task.isCancelled { connectionError(error) }
        return
      }
      try? await Task.sleep(nanoseconds: 1_600_000_000)
    }
  }
  func loginAction() async {
    if login?.signedIn == true && login?.feed != "expired" {
      switchSource(live: true)
      return
    }
    guard !loginBusy else { return }
    loginBusy = true
    defer { loginBusy = false }
    do {
      try await api.login()
      waitingForLogin = true
      loginNote = "正在获取二维码…"
    } catch { loginNote = error.localizedDescription }
  }
  func closeSheet() {
    sheet = false
    loginID = UUID()
    code = nil
    waitingForLogin = false
  }
  func switchSource(live next: Bool) {
    if next, personalInbox != nil { loginNote = CoreHostWorkspace.connectionError.localizedDescription; return }
    leaveReminders()
    closeSheet()
    stream?.cancel()
    stream = nil
    epoch = UUID()
    ownerID = nil
    accountName = ""
    live = next
    serviceError = nil
    listing = next
    listError = false
    failedHistory = []
    identity = "me"
    contacts = false
    query = ""
    found = nil
    note = ""
    liveChats = []
    messages = [:]
    synced = [:]
    queued = []
    before = [:]
    paging = []
    loading = []
    exhausted = []
    selected = next ? nil : (local.lastRoom ?? demo.chats.first?.id)
    connection = "idle"
    defaults.set(next, forKey: "liveSource")
    if next {
      let stamp = epoch
      stream = Task { await listen(stamp) }
    }
  }
  func reconnect() {
    guard live else { return }
    stream?.cancel()
    epoch = UUID()
    let stamp = epoch
    queued.removeAll()
    loading.removeAll()
    paging.removeAll()
    stream = Task { await listen(stamp) }
  }
  func stop() {
    stream?.cancel()
    stream = nil
    epoch = UUID()
  }
  private func listen(_ stamp: UUID) async {
    var delay: UInt64 = 1
    while live && epoch == stamp && !Task.isCancelled {
      connection = "connecting"
      let account = try? await api.status()
      guard live && epoch == stamp && !Task.isCancelled else { return }
      ownerID = account?.userId
      if let id = ownerID, accountName.isEmpty {
        Task {
          if let profile = try? await api.avatarProfile(accountID: id), self.epoch == stamp,
            self.ownerID == id
          {
            accountName = profile
          }
        }
      }
      Task { await refresh() }
      do {
        try await api.events { [weak self] event in
          guard let self, self.epoch == stamp, self.live else { return }
          switch event.type {
          case "resync": Task { await self.refresh() }
          case "status":
            self.connection =
              (try? JSONDecoder().decode([String: String].self, from: event.data))?["status"]
              ?? "connecting"
            if self.connection == "listening" { delay = 1 }
          case "message":
            if let m = try? JSONDecoder().decode(Message.self, from: event.data) { self.receive(m) }
          default: break
          }
        }
      } catch { if Task.isCancelled { return } }
      guard epoch == stamp && !Task.isCancelled else { return }
      connection = "retry"
      try? await Task.sleep(nanoseconds: delay * 1_000_000_000)
      delay = min(30, delay * 2)
    }
  }
  private var listTicket = UUID()
  func refresh() async {
    let stamp = epoch
    guard live else { return }
    let ticket = UUID()
    listTicket = ticket
    listing = true
    defer { if epoch == stamp && listTicket == ticket { listing = false } }
    do {
      let list = try await api.chats()
      guard epoch == stamp else { return }
      listError = false
      note = ""
      listing = false
      for c in list {
        if let i = liveChats.firstIndex(where: { $0.id == c.id }) {
          if !c.name.isEmpty { liveChats[i].name = c.name }
          if let date = c.previewTime, date >= (liveChats[i].previewTime ?? 0),
            date >= (messages[c.id]?.last?.time ?? 0)
          {
            liveChats[i].preview = c.preview
            liveChats[i].previewTime = date
            liveChats[i].time = nil
          }
        } else {
          liveChats.append(c)
        }
      }
      if selected == nil { selected = liveChats.first?.id }
      if let id = selected { await sync(id) }
    } catch {
      if epoch == stamp {
        listError = true
        note = "会话列表暂时不可用，可以手动刷新。"
      }
    }
  }
  private func receive(_ m: Message) {
    let id = m.chatId
    observeCommand(m, remote: true)
    let previous = messages[id] ?? []
    let duplicate = previous.contains { $0.id == m.id }
    let priorMax = previous.last?.position
    messages[id] = Message.merge(previous, [m])
    let i = liveChats.firstIndex { $0.id == id }
    var c = i.map { liveChats.remove(at: $0) } ?? Chat(id: id, name: "")
    c.preview = messages[id]?.last?.preview
    c.time = messages[id]?.last?.timeLabel
    if selected != id && !m.own && !duplicate { c.unread = (c.unread ?? 0) + 1 }
    liveChats.insert(c, at: 0)
    if !m.own && !duplicate && !isMuted(id) {
      NotificationCenter.default.post(name: .supamecIncomingMessage, object: m)
    }
    if selected == nil {
      choose(c)
    } else if selected == id, let priorMax, m.position > priorMax + 1 {
      Task { await sync(id) }
    }
    if i == nil { Task { await refresh() } }
  }
  func sync(_ id: String) async {
    guard live else { return }
    if loading.contains(id) {
      queued.insert(id)
      return
    }
    loading.insert(id)
    let stamp = epoch
    defer {
      if epoch == stamp {
        loading.remove(id)
        if queued.remove(id) != nil { Task { await self.sync(id) } }
      }
    }
    do {
      let page = try await api.history(id)
      guard epoch == stamp else { return }
      if page.remote || !page.messages.isEmpty {
        failedHistory.remove(id)
      } else {
        failedHistory.insert(id)
      }
      if let last = synced[id], let first = page.remoteFirst, first > last + 1 {
        for position in stride(from: last + 1, to: first, by: 80) {
          let batch = try await api.history(id, start: position)
          guard epoch == stamp else { return }
          messages[id] = Message.merge(messages[id] ?? [], batch.messages)
        }
      }
      messages[id] = Message.merge(messages[id] ?? [], page.messages)
      if page.remote, let high = page.remoteLast, high > 0 {
        synced[id] = max(synced[id] ?? 0, high)
      }
      if let last = messages[id]?.last, let i = liveChats.firstIndex(where: { $0.id == id }) {
        liveChats[i].preview = last.preview
        liveChats[i].time = last.timeLabel
      }
      if selected == id {
        note =
          page.remote ? (page.anchored == true ? "已按本机最后记录的位置读取飞书历史。" : "") : "已显示本机记录，远端历史暂时不可用。"
      }
    } catch {
      if epoch == stamp && selected == id {
        failedHistory.insert(id)
        note = "历史读取失败，点刷新重试。"
      }
    }
  }
  func older() async {
    guard let id = selected, !paging.contains(id),
      let first = before[id] ?? messages[id]?.first(where: { $0.position > 0 })?.position
    else { return }
    let start = max(1, first - 80)
    let stamp = epoch
    paging.insert(id)
    defer { if stamp == epoch { paging.remove(id) } }
    do {
      let page = try await api.history(id, start: start)
      guard epoch == stamp else { return }
      messages[id] = Message.merge(messages[id] ?? [], page.messages)
      before[id] = start
      if start == 1 { exhausted.insert(id) }
    } catch { if epoch == stamp { note = "较早的历史暂时不可用。" } }
  }
}
