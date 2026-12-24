import Combine
import Foundation
import SupaMecAPI

struct NativeRoomIdentity: Hashable {
  let connection: SessionConnection
  var owner: String { connection.owner }
  let id: String
  let kind: SessionRecord.Kind
  let packID: String?
  let surface: String
  let source: String?
  let streams: [String]?
  let remote: Bool?

  @MainActor init(_ context: SessionContext, _ session: SessionRecord) {
    connection = SessionConnection(context, owner: session.owner)
    id = session.id
    kind = session.kind
    packID = session.packId
    surface = session.surface
    source = session.source?.id
    streams = session.streams
    remote = session.remote
  }

  /// Core answers a session with streams from those streams, and a stream-less app with its pack's feed, whose stream
  /// is the workflow subject (core/api/routes/sessions.ts, core/sessions/applications.ts).
  func owns(_ message: SessionMessage) -> Bool {
    guard !message.id.isEmpty else { return false }
    if let streams { return streams.contains(message.stream) }
    guard kind == .app, let packID, !packID.isEmpty, surface == "builtin:feed" || surface == "builtin:review" else {
      return false
    }
    return message.author == packID && !message.isSelf
  }
}

struct NativeRoomDraft: Equatable {
  enum Origin: Hashable {
    case card(String, Int)
    case episode(String, String, Int, String?)
  }
  let origin: Origin
  let title: String
  let text: String
  var members: [DeskMemberVersion] = []
  var replyRevision: String?
  /// Distinct source messages behind a task's draft (web data/session-model.js `sources`).
  var sources = 0

  /// The delivery's id, or the task's: the web's `data-episode` on the draft editor.
  var id: String {
    switch origin {
    case let .card(id, _), let .episode(id, _, _, _): return id
    }
  }

  @MainActor static func task(_ ep: DeskEpisode, in detail: SessionDetail) -> Self? {
    guard ep.walReceipt == nil, detail.session.taskReceiptKey(for: ep) == nil else { return nil }
    let events = ep.members.flatMap { $0.history.flatMap { $0.evidence ?? [] } }.filter { $0.kind == "event" }
    return Self(origin: .episode(ep.id, ep.primary.id, ep.contextRev, ep.primary.actionVersion),
                title: ep.title, text: ep.plainDraftText, members: ep.memberVersions,
                replyRevision: detail.replyRevision, sources: Set(events.map(\.ref)).count)
  }
}

struct NativeRoomReview: Equatable {
  let id = UUID()
  let draft: SessionDelivery
  let original: SessionDelivery?
  let source: NativeRoomDraft?
  let replyRevision: String
  var episodeApproval: DeskPendingRedLineApproval?

  var prepared: Bool { draft.id != original?.id }
}

struct NativeRoomNotice {
  let key: String
  var text: String { sessionText(key) }
  let warning: Bool

  init(_ key: String, warning: Bool = true) {
    self.key = key
    self.warning = warning
  }
}

enum NativeRoomFailure: Error {
  case message(String)
}

@MainActor
final class NativeRoomModel: ObservableObject {
  let context: SessionContext
  let identity: NativeRoomIdentity
  let visibility = NativeRoomVisibility()

  @Published private(set) var detail: SessionDetail?
  @Published private(set) var failure: String?
  @Published private(set) var operation: Task<Void, Never>?
  @Published var notice: NativeRoomNotice?
  @Published var review: NativeRoomReview?
  @Published var undoPaused = true
  /// 自动发送按真实时间走，窗口不在前台也照常倒数，所以卡片自己记一个截止时刻。
  @Published private(set) var undoRemainingMs: Int?
  private var undoDeadline: ContinuousClock.Instant?
  @Published var handoff: NativeRoomHandoff?
  @Published var board: NativeRoomBoard?
  @Published var reply = ""
  @Published var question = "" {
    didSet {
      if !question.isEmpty && !privateMode { privateMode = true }
    }
  }
  @Published var instruction = ""
  @Published var privateMode = false
  struct PrivateReply: Equatable {
    let question: String
    let text: String
  }
  @Published var answer: PrivateReply?
  @Published var editedDraft: String?
  @Published var prompt = ""
  @Published var backgroundSpec = ""

  var interruptedAction: NativeRoomNotice?
  var dispatchAttempt: NativeRoomDispatchAttempt?
  var pulse: Task<Void, Never>?
  private var selected: SessionRecord?
  private var readerGeneration: UUID?
  private var editedSource: NativeRoomDraft?
  private var subscriptions = Set<AnyCancellable>()
  private var outboundOpen = false

  init(context: SessionContext, session: SessionRecord) {
    self.context = context
    identity = NativeRoomIdentity(context, session)
    let nav = context.navigation
    context.store.voice.sessionChanges.sink { [weak self] id in
      guard let self, selected != nil, [.person, .group, .connection].contains(identity.kind),
            id == nil || id == identity.id else { return }
      suspend()
    }.store(in: &subscriptions)
    nav.$selection.removeDuplicates().dropFirst().sink { [weak self] _ in
      self?.suspend(clearInput: true)
    }.store(in: &subscriptions)
    nav.$rows.map { rows in rows.first { $0.id == session.id } }
      .removeDuplicates().dropFirst().sink { [weak self] row in
        guard let self else { return }
        suspend(clearInput: row.map { NativeRoomIdentity(self.context, $0) } != identity)
      }.store(in: &subscriptions)
    nav.$failed.removeDuplicates().dropFirst().sink { [weak self] _ in
      self?.suspend(clearInput: true)
    }.store(in: &subscriptions)
    nav.$sheet.removeDuplicates().dropFirst().sink { [weak self] _ in
      self?.suspend()
    }.store(in: &subscriptions)
    context.desk.$privacyMasked.removeDuplicates().dropFirst().sink { [weak self] _ in
      self?.suspend(clearInput: true)
    }.store(in: &subscriptions)
    context.desk.$pause.map(\.blocked).removeDuplicates().dropFirst().sink { [weak self] _ in
      self?.suspend()
    }.store(in: &subscriptions)
    visibility.invalidate = { [weak self] in self?.suspend() }
  }

  var busy: Bool { operation != nil }
  var session: SessionRecord? { detail?.session }
  var canReply: Bool {
    guard let session, [.person, .group].contains(session.kind),
          session.canDeliver == true, session.streams?.count == 1,
          session.level != .observe, session.level?.undocumentedValue == nil else { return false }
    return session.remote != true && selected?.level != .observe && selected?.canDeliver != false
  }

  var canSend: Bool { canReply && outboundOpen && !context.desk.frozen }

  private var available: Bool {
    let nav = context.navigation
    guard let current = nav.current, nav.selection == .session(identity.id),
          !nav.failed, nav.sheet == nil, !context.desk.privacyMasked,
          NativeRoomIdentity(context, current) == identity else { return false }
    return visibility.readable
  }

  var current: Bool {
    available && selected == context.navigation.current && readerGeneration == context.reader.receiptVisibility
  }

  func checkCurrent() throws {
    try Task.checkCancellation()
    guard current else { throw CancellationError() }
  }

  func suspend(clearInput: Bool = false) {
    if let interruptedAction { notice = interruptedAction }
    interruptedAction = nil
    operation?.cancel()
    operation = nil
    pauseUndo()
    trackUndo(nil)
    selected = nil
    detail = nil
    board = nil
    review = nil
    failure = nil
    outboundOpen = false
    if clearInput || identity.connection != SessionConnection(context, owner: identity.owner) { resetInputs() }
  }

  private func resetInputs() {
    resetEditor()
    answer = nil
    question = ""
    privateMode = false
    reply = ""
    prompt = ""
    backgroundSpec = ""
    handoff = nil
    dispatchAttempt = nil
    notice = nil
  }

  func tick() {
    guard available else {
      if selected != nil { suspend() }
      return
    }
    if !current {
      if selected != nil { suspend(clearInput: true) }
      load()
    } else {
      tickCountdown()
      tickUndo()
    }
  }

  func retryNavigation() {
    let nav = context.navigation
    guard !busy, visibility.active, nav.failed, nav.sheet == nil, !context.desk.privacyMasked,
          let row = nav.current, NativeRoomIdentity(context, row) == identity else { return }
    operation = Task {
      guard !Task.isCancelled else { return }
      await context.refresh()
      if !Task.isCancelled { operation = nil }
    }
  }

  func load() {
    guard available, !busy, let row = context.navigation.current else { return }
    if let readerGeneration, readerGeneration != context.reader.receiptVisibility { resetInputs() }
    selected = row
    readerGeneration = context.reader.receiptVisibility
    failure = nil
    pauseUndo()
    operation = Task {
      defer { if !Task.isCancelled { operation = nil } }
      do {
        try checkCurrent()
        let incoming = try await context.client.send(CoreAPI.getSession(sessionId: row.id))
        try checkCurrent()
        guard NativeRoomIdentity(context, incoming.session) == identity,
              !row.owner.isEmpty, !row.id.isEmpty,
              incoming.messages.allSatisfy(identity.owns),
              Set(incoming.messages.map(\.id)).count == incoming.messages.count else {
          throw CoreError.identityChanged
        }
        if let card = incoming.delivery {
          guard [.person, .group].contains(row.kind), card.state == .draft,
                !card.id.isEmpty, card.version > 0, [.needs, .suggest].contains(card.channel) else {
            throw CoreError.badResponse
          }
        }
        if incoming.session.kind == .worktree {
          do {
            let loaded = try await NativeRoomBoard.fetch(context, tree: incoming.session)
            try checkCurrent()
            if !backgroundSpec.isEmpty && (incoming.session.foregroundSpecId == backgroundSpec ||
              !loaded.assistants.contains(where: { $0.id == backgroundSpec })) {
              notice = NativeRoomNotice("mac_room_changed")
              backgroundSpec = ""
            }
            board = loaded
          } catch {
            try checkCurrent()
            board = nil
            notice = NativeRoomNotice("mac_room_boardFailed")
          }
        } else if incoming.session.canDeliver == true {
          do {
            outboundOpen = try await readOutboundState()
          } catch {
            try checkCurrent()
            outboundOpen = false
            notice = NativeRoomNotice("mac_room_stopFailed")
          }
        }
        try checkCurrent()
        detail = incoming
        trackUndo(incoming.delivery)
        if let source = editedSource, source != draft { resetEditor() }
        if incoming.delivery?.undo?.phase == .counting { visibility.deferPulse() }
      } catch {
        guard !Task.isCancelled, current else { return }
        detail = nil
        switch error as? CoreError {
        case .identityChanged, .forbidden, .chatAccess, .missing: resetInputs()
        default: break
        }
        failure = sessionText(error as? CoreError == .identityChanged ? "session_missing" : "tree_failed")
      }
    }
  }

  func readOutboundState() async throws -> Bool {
    let stop = try await context.client.send(CoreAPI.getOutboundStop())
    try checkCurrent()
    guard stop.owner == identity.owner, stop.stopped == stop.on else { throw CoreError.identityChanged }
    return !stop.stopped
  }

  func blockOutbound(_ key: String) {
    outboundOpen = false
    notice = NativeRoomNotice(key)
    pauseUndo()
  }

  func perform(_ fallback: String, _ action: @escaping @MainActor () async throws -> Void) {
    guard !busy, current, detail != nil else { return }
    pauseUndo()
    notice = nil
    operation = Task {
      defer {
        if !Task.isCancelled {
          interruptedAction = nil
          operation = nil
        }
      }
      do {
        try checkCurrent()
        try await action()
      } catch {
        guard !Task.isCancelled, current else { return }
        if case NativeRoomFailure.message(let key) = error {
          notice = NativeRoomNotice(key)
        } else if let core = error as? CoreError {
          switch core {
          case .badStatus(409): notice = NativeRoomNotice("mac_room_changed")
          case .forbidden, .chatAccess, .identityChanged, .missing:
            notice = NativeRoomNotice("session_locked")
          default: notice = NativeRoomNotice(fallback)
          }
        } else {
          notice = NativeRoomNotice(fallback)
        }
      }
    }
  }

  func refresh() async throws {
    try checkCurrent()
    await context.refresh()
    try checkCurrent()
    suspend()
    tick()
  }

  func updateCard(_ delivery: SessionDelivery) {
    detail?.delivery = delivery.state == .draft ? delivery : nil
    trackUndo(detail?.delivery)
  }

  func trackUndo(_ card: SessionDelivery?) {
    guard let card, card.state == .draft, let undo = card.undo, undo.phase == .counting, undo.remainingMs > 0 else {
      undoDeadline = nil
      undoRemainingMs = nil
      return
    }
    undoDeadline = .now + .milliseconds(undo.remainingMs)
    undoRemainingMs = undo.remainingMs
  }

  /// 只在显示的秒数变了才发布，免得每 200 毫秒重画一次卡片。
  private func tickCountdown() {
    guard let undoDeadline else { return }
    let left = ContinuousClock.now.duration(to: undoDeadline).components
    let ms = max(0, Int(left.seconds) * 1000 + Int(left.attoseconds / 1_000_000_000_000_000))
    if undoRemainingMs.map({ ($0 + 999) / 1000 }) != (ms + 999) / 1000 { undoRemainingMs = ms }
  }

  var episodes: [DeskEpisode] {
    guard let session else { return [] }
    let ids = Set(session.episodeIds ?? [])
    let streams = Set(session.streams ?? [])
    return context.desk.episodes.filter { episode in
      guard episode.status == .pending, !context.desk.fadingOutIds.contains(episode.id) else { return false }
      return episode.members.contains { item in
        guard item.owner == session.owner else { return false }
        if ids.contains(item.id) { return true }
        return item.entityKey.map(streams.contains) == true || item.sourceNames?.keys.contains(where: streams.contains) == true
      }
    }
  }

  var episode: DeskEpisode? {
    guard let session, let stream = session.streams?.first, session.streams?.count == 1,
          session.kind != .connection, detail?.delivery == nil else { return nil }
    let ids = Set(session.episodeIds ?? [])
    return episodes.first { episode in
      guard !episode.members.isEmpty, episode.staleReason == nil, !episode.isAnsweredUnverified,
            episode.primary.owner == session.owner else { return false }
      return episode.members.allSatisfy { item in
        item.owner == session.owner && (ids.contains(item.id) || item.entityKey == stream || item.sourceNames?[stream] != nil)
      }
    }
  }

  /// The task the card in front of the owner is about: the one a delivery answers, or the task itself.
  var answering: DeskEpisode? {
    guard let message = detail?.delivery?.messageId else { return episode }
    return episodes.first { $0.members.allSatisfy { $0.history.contains { $0.evidence?.contains { $0.ref == message } == true } } }
  }

  var draft: NativeRoomDraft? {
    if let card = detail?.delivery {
      guard card.channel == .needs, card.undo == nil else { return nil }
      return NativeRoomDraft(origin: .card(card.id, card.version), title: sessionText("conv_draft"), text: card.text)
    }
    guard let detail, let episode else { return nil }
    return NativeRoomDraft.task(episode, in: detail)
  }

  func edit(_ text: String, source: NativeRoomDraft) {
    editedSource = source
    editedDraft = text
  }

  func draftText(_ source: NativeRoomDraft) -> String {
    editedSource == source ? editedDraft ?? source.text : source.text
  }

  func resetEditor() {
    instruction = ""
    editedSource = nil
    editedDraft = nil
  }

  func save(_ source: NativeRoomDraft) {
    guard current, !busy, let ep = episode, draft == source, context.desk.errorMessage == nil else {
      notice = NativeRoomNotice("mac_room_changed")
      return
    }
    context.desk.setCustomDraft(draftText(source), for: ep.id, feedback: sessionText("session_edited"))
    resetEditor()
    notice = NativeRoomNotice("session_edited", warning: false)
  }
}
