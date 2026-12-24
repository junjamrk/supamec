import Combine
import Foundation
import SupaMecAPI
import SwiftUI

struct SessionAssets: Decodable {
  let messages: [String: [String: String]]
  let catalog: [String: [String]]
  let bridge: String

  static let shared: SessionAssets? = {
    guard let url = SupaMecClientResources.bundle.url(forResource: "SessionResources", withExtension: "json"),
          let data = try? Data(contentsOf: url) else { return nil }
    return try? JSONDecoder().decode(SessionAssets.self, from: data)
  }()
}

public func sessionText(_ key: String, _ values: [String: String] = [:]) -> String {
  let language = L10n.isEnglish ? "en" : "zh"
  let template = SessionAssets.shared?.messages[language]?[key] ?? key
  return values.reduce(template) { text, pair in
    text.replacingOccurrences(of: "{\(pair.key)}", with: pair.value)
  }
}

/// A session's source as the owner reads it (web data/session-model.js sourceLabel): Core labels a source with the
/// account's display name, or else the platform's English name; the platform name is shown in the viewer's language.
public func sessionSourceLabel(_ source: SessionRecord.Source) -> String {
  let key = "source_platform_" + source.id
  let platform = sessionText(key)
  return source.label.lowercased() == source.id && platform != key ? platform : source.label
}

/// A session's source chip (web data/session-model.js): the platform or pack, and a group's member count when Core
/// sends it ("飞书 · 238 人").
public func sessionSourceBadge(_ row: SessionRecord) -> String? {
  let members = row.kind == .group ? row.memberCount.map {
    sessionText($0 == 1 ? "session_member_one" : "session_members", ["n": String($0)])
  } : nil
  let parts = [row.source.map(sessionSourceLabel) ?? row.packId, members].compactMap { $0 }.filter { !$0.isEmpty }
  return parts.isEmpty ? nil : parts.joined(separator: " · ")
}

public func sessionCatalogLabel(_ label: String) -> String {
  guard let pair = SessionAssets.shared?.catalog[label], pair.count == 2 else { return label }
  return pair[L10n.isEnglish ? 1 : 0]
}

public enum SessionDestination: Equatable, Sendable {
  case session(String)
  case desk
  case settings
  case market
  case briefings
  case execution(String)
}

public enum SessionBrainTab: String, CaseIterable, Sendable {
  case you, knowledge, skills, learning
}

public enum SessionSettingsTab: String, CaseIterable, Sendable {
  case models, sources, assistants, eager, more
}

public enum SessionSheet: Identifiable, Equatable, Sendable {
  case setup(String)
  /// Picks an assistant that is already here; `customAssistant` sets up a new one.
  case newAssistant
  case customAssistant
  case knowledge(String)
  case notes(String)
  case automation(String)
  public var id: String {
    switch self {
    case let .setup(id): return "setup:" + id
    case .newAssistant: return "new-assistant"
    case .customAssistant: return "custom-assistant"
    case let .knowledge(id): return "knowledge:" + id
    case let .notes(id): return "notes:" + id
    case let .automation(id): return "automation:" + id
    }
  }
}

@MainActor
final class ChiefDraft: ObservableObject {
  @Published var text = ""
  @Published var history: [DeskChiefMessage] = []
  @Published var local: [DeskChiefMessage] = []
  @Published var thinking = false
  @Published var progress: (id: String, text: String)?
  @Published var activeToolCalls: [ChiefStreamingToolCard] = []
  @Published var heartbeatSeconds = 0
  @Published var selfCheckAttempt = 0
  @Published var liveAppPreviews: [ChiefInlineAppPreviewItem] = []
  @Published var loadFailure: CoreError?
  var accessDenied: Bool { loadFailure == .identityChanged }
  var historyRequest = UUID()
  /// What was said here but not to the agent, such as a kept preference, stays between the answers around it.
  var messages: [DeskChiefMessage] {
    (history + local).enumerated().sorted { ($0.element.at, $0.offset) < ($1.element.at, $1.offset) }.map(\.element)
  }
  private let room: NativeRoomIdentity
  private let visibility: UUID

  init(_ context: SessionContext, session: SessionRecord) {
    room = NativeRoomIdentity(context, session)
    visibility = context.reader.receiptVisibility
  }

  func matches(_ context: SessionContext, session: SessionRecord) -> Bool {
    context.navigation.draft === self && room == NativeRoomIdentity(context, session) &&
      visibility == context.reader.receiptVisibility
  }

  func isCurrent(_ context: SessionContext) -> Bool {
    guard !Task.isCancelled, !context.desk.privacyMasked, context.navigation === context.store.navigation,
          let chief = context.navigation.chief,
          !chief.owner.isEmpty, !chief.id.isEmpty, chief.surface == "builtin:chief",
          let client = context.store.transport.client, client.baseURL == context.client.baseURL,
          client.token == context.client.token else { return false }
    return matches(context, session: chief)
  }
}

@MainActor
public final class SessionNavigation: ObservableObject {
  @Published public private(set) var rows: [SessionRecord] = []
  @Published public private(set) var selection: SessionDestination?
  @Published public var brainTab: SessionBrainTab = .you
  @Published var marketOnSources = false
  @Published public var settingsTab: SessionSettingsTab = .models
  @Published public var sheet: SessionSheet?
  @Published public var chiefFocus: ChiefSurfaceFocusTarget?
  @Published public private(set) var failed = false
  @Published public private(set) var briefingAt: Int?
  @Published public private(set) var nextBriefingAt: Int?
  private var briefingRequest = UUID()
  @Published private(set) var defaults: GetAutonomyResponse.SessionDefaults?
  @Published private(set) var programs: [String: String] = [:]
  @Published private(set) var dockOrder: [String] = []
  let agents = NativeAgentConnection()
  @Published private(set) var probed: NativeAssistantPrograms?
  private var probedAt: Date?
  private var probedAgents: [String] = []
  @Published private(set) var invalidation = UUID()
  private var policyRequest = UUID()
  private var programRequest = UUID()
  private var importURLs: [URL] = []
  private var request = UUID()
  private var landing = UUID()
  private var client: CoreClient?
  private var previous: SessionDestination?
  private var owner: String?
  private var chiefModel: String?
  fileprivate var draft: ChiefDraft?
  var activeDraft: ChiefDraft? { draft }
  private var draftMask: AnyCancellable?
  var onClearChief: (() -> Void)?

  public init() {}

  public func modifyWithChief(_ target: ChiefSurfaceFocusTarget) {
    chiefFocus = target
    if let chiefRow = chief {
      open(chiefRow.id)
    }
  }

  func chiefDraft(_ context: SessionContext, session: SessionRecord) -> ChiefDraft {
    if let draft, draft.matches(context, session: session) { return draft }
    let input = ChiefDraft(context, session: session)
    draft = input
    draftMask = context.desk.$privacyMasked.filter { $0 }.sink { [weak self] _ in self?.draft = nil }
    return input
  }

  /// Every assistant work can go to, in runtime order: Core's assistant list order (web data/runtime-model.js buildRuntimeView).
  public var assistants: [SessionRecord] {
    let rank = Dictionary(dockOrder.enumerated().map { ($1, $0) }, uniquingKeysWith: { first, _ in first })
    return rows.filter { $0.kind == .assistant && $0.specId != nil }.enumerated().sorted { a, b in
      let left = rank[a.element.specId ?? ""] ?? Int.max, right = rank[b.element.specId ?? ""] ?? Int.max
      return left == right ? a.offset < b.offset : left < right
    }.map(\.element)
  }
  /// The assistants on the left: what the owner added, and any that is working or waiting on them.
  public var railAssistants: [SessionRecord] { assistants.filter { $0.listed != false } }
  /// The assistants that came with the product or with an agent on this Mac, and wait behind "add".
  var offeredAssistants: [SessionRecord] { assistants.filter { $0.listed == false } }
  /// The assistant a pending to-do suggests ("让 工程师 先看"): the first assistant whose program can run
  /// (web data/bootstrap.js defaultAgent, data/desk-model.js suggestedAgent). It may be one that is not on the left.
  public var suggestedAssistant: SessionRecord? { assistants.first(where: isReady) }
  /// Whether the assistant's program can run (web runtime-model.js auth): the probe's answer for its program, else
  /// an `acp:` program the probe does not list cannot run. The built-in loop calls a model with a saved key, so it cannot run
  /// on a subscription alone. Before the first probe answers, every program counts as ready.
  func isReady(_ row: SessionRecord) -> Bool {
    guard let spec = row.specId, let program = programs[spec] else { return true }
    if program == "internal" && !agents.hasKey { return false }
    guard let ready = probed else { return true }
    return ready.available(program)
  }
  public var chief: SessionRecord? { rows.first { $0.kind == .superagent } }
  public var current: SessionRecord? {
    if case let .session(id) = selection { return rows.first { $0.id == id } }
    return selection == nil ? chief : nil
  }

  /// A code session opens on its foreground assistant's newest top-level execution, the web's code page (07 §3, web
  /// workspace-ui.js openSession); with no execution it opens on its worktree room, which is also where back leads.
  public func open(_ id: String) {
    guard let row = rows.first(where: { $0.id == id }) else { return }
    guard row.kind == .worktree, let client, let runs = row.runIds, !runs.isEmpty else { return select(.session(id)) }
    let stamp = UUID()
    landing = stamp
    let from = selection
    Task {
      let data = try? await client.send(CoreAPI.listHarnessRuns())
      guard landing == stamp, selection == from, sheet == nil,
            rows.contains(where: { $0.id == id && $0.owner == row.owner }) else { return }
      let owned = Set((data?.runs ?? []).filter { $0.owner == row.owner && runs.contains($0.runId) }.map(\.runId))
      let foreground = data?.sessions.filter { owned.contains($0.runId) && $0.parentSessionId == nil }
        .max { $0.updatedAt < $1.updatedAt }
      if let foreground { showExecution(foreground.sessionId) } else { select(.session(id)) }
    }
  }
  public func showChief() { select(chief.map { .session($0.id) }) }
  public func showDesk() { select(.desk) }
  public func showBriefings() { select(.briefings) }
  public func showBrain(_ tab: SessionBrainTab = .you) {
    brainTab = tab
    if let row = rows.first(where: { $0.kind == .brain }) { open(row.id) }
  }
  /// `sources` opens the market on what can be connected instead of on everything.
  public func showMarket(sources: Bool = false) {
    marketOnSources = sources
    select(.market)
  }
  public func showSettings(_ tab: SessionSettingsTab = .models) {
    settingsTab = tab
    select(.settings)
  }
  public func showAssistant(_ specId: String) {
    if let row = rows.first(where: { $0.specId == specId }) { open(row.id) }
  }
  public func showExecution(_ id: String) {
    if case .execution = selection {} else { previous = selection }
    select(.execution(id))
  }
  /// Back from an execution goes where the web's header icon does: the chief's conversation for the chief's own
  /// executions, else the worktree room holding the run, else the assistant's page.
  public func backFromExecution(runID: String? = nil, specID: String? = nil) {
    let origin = previous
    previous = nil
    if let specID, specID == chief?.specId { return showChief() }
    if let runID, let tree = rows.first(where: { $0.kind == .worktree && $0.runIds?.contains(runID) == true }) {
      return select(.session(tree.id))
    }
    if let specID, let row = rows.first(where: { $0.kind == .assistant && $0.specId == specID }) {
      return select(.session(row.id))
    }
    if case let .session(id) = origin, !rows.contains(where: { $0.id == id }) { return select(nil) }
    select(origin)
  }
  /// The chief hears about the chat the owner comes from.
  private func focusChief(on next: SessionDestination?) {
    var room: SessionRecord?
    if case let .session(id) = next { room = rows.first { $0.id == id } }
    guard next != nil, room?.kind != .superagent, chiefFocus?.editAppRequested != true else { return }
    chiefFocus = room.flatMap {
      guard $0.kind == .person || $0.kind == .group else { return nil }
      return ChiefSurfaceFocusTarget(kind: "session", targetId: $0.id, title: String($0.title.prefix(120)), editAppRequested: false)
    }
  }
  private func select(_ next: SessionDestination?) {
    focusChief(on: next)
    if selection != next { sheet = nil; selection = next }
  }

  /// Opens a session's own page even for a code session, whose `open` lands on an execution.
  public func openRoom(_ id: String) {
    if rows.contains(where: { $0.id == id }) { select(.session(id)) }
  }

  func openLibrary(_ id: String, files: [URL]) {
    guard !files.isEmpty, files.allSatisfy(\.isFileURL),
          rows.contains(where: { $0.id == id }), sheet == nil else { return }
    openRoom(id)
    importURLs = files
    sheet = .knowledge(id)
  }

  func files(for id: String) -> [URL] {
    guard current?.id == id, sheet == .knowledge(id) else { return [] }
    return importURLs
  }

  func finishImport() { importURLs = [] }

  func invalidate() { invalidation = UUID() }

  func refreshPolicy(_ client: CoreClient) async {
    let stamp = UUID()
    policyRequest = stamp
    let value = try? await client.send(CoreAPI.getAutonomy()).sessionDefaults
    if policyRequest == stamp, !Task.isCancelled, defaults != value { defaults = value }
  }

  func refreshPrograms(_ client: CoreClient) async {
    let stamp = UUID()
    programRequest = stamp
    guard let owner, let reply = try? await client.send(CoreAPI.listHarnessSpecs()),
          programRequest == stamp, !Task.isCancelled else { return }
    var available: [String: String] = [:]
    for spec in reply.specs where spec.owner == owner { available[spec.specId] = spec.runtimeId }
    if let id = chief?.specId {
      let model = reply.specs.first { $0.owner == owner && $0.specId == id }?.model
      if chiefModel != nil && (chiefModel != model || programs[id] != available[id]) { draft?.text = "" }
      chiefModel = model
    }
    if programs != available { programs = available }
    let order = reply.specs.filter { $0.owner == owner && $0.enabled == true && $0.specId != chief?.specId }.map(\.specId)
    if dockOrder != order { dockOrder = order }
    let running = agents.ready
    guard probedAgents != running || probedAt.map({ Date().timeIntervalSince($0) > 60 }) ?? true,
          let probe = try? await client.send(CoreAPI.probeRuntimes(), timeout: 45),
          programRequest == stamp, !Task.isCancelled else { return }
    probedAt = Date()
    probedAgents = running
    let ready = NativeAssistantPrograms(probe: probe)
    if probed != ready { probed = ready }
  }

  func startBriefingRequest() -> UUID {
    briefingRequest = UUID()
    return briefingRequest
  }

  func receiveBriefing(_ request: UUID, at timestamp: Int?, next: Int?) {
    guard request == briefingRequest else { return }
    if timestamp != briefingAt { briefingAt = timestamp }
    if next != nextBriefingAt { nextBriefingAt = next }
  }

  public func clear() {
    agents.clear()
    chiefFocus = nil
    onClearChief?()
    draft = nil
    draftMask = nil
    chiefModel = nil
    briefingAt = nil
    nextBriefingAt = nil
    briefingRequest = UUID()
    policyRequest = UUID()
    programRequest = UUID()
    finishImport()
    programs = [:]
    dockOrder = []
    probed = nil
    probedAt = nil
    defaults = nil
    request = UUID()
    owner = nil
    sheet = nil
    previous = nil
    selection = nil
    rows = []
    failed = false
  }

  public func reload(_ client: CoreClient) async {
    if let prev = self.client, prev.baseURL != client.baseURL || prev.token != client.token {
      clear()
    }
    self.client = client
    let version = UUID()
    request = version
    do {
      let updated = try await client.send(CoreAPI.listSessions()).sessions
      guard version == request, !Task.isCancelled else { return }
      let owners = Set(updated.map(\.owner))
      guard let next = owners.first, owners.count == 1, Set(updated.map(\.id)).count == updated.count,
            updated.filter({ $0.kind == .superagent }).count == 1 else {
        clear()
        failed = true
        return
      }
      if owner != nil && owner != next { clear() }
      owner = next
      let nextChief = updated.first { $0.kind == .superagent }
      if let chief, chief.id != nextChief?.id || chief.specId != nextChief?.specId {
        chiefFocus = nil
        onClearChief?()
        draft = nil
        chiefModel = nil
      }
      if rows != updated { rows = updated }
      if failed { failed = false }
      if selection == nil || (current == nil && selectionIsSession) { showChief() }
    } catch {
      if version == request, !Task.isCancelled { failed = true }
    }
  }

  private var selectionIsSession: Bool {
    if case .session = selection { return true }
    return false
  }
}

struct SessionConnection: Hashable {
  let client: ObjectIdentifier
  let navigation: ObjectIdentifier
  let connection: UUID
  let owner: String

  @MainActor init(_ context: SessionContext, owner: String) {
    client = ObjectIdentifier(context.client)
    navigation = ObjectIdentifier(context.navigation)
    connection = context.store.transport.configurationID
    self.owner = owner
  }

  @MainActor func check(_ context: SessionContext, destination: SessionDestination, writing: Bool) throws {
    try Task.checkCancellation()
    let nav = context.navigation
    let transport = context.store.transport
    guard nav.selection == destination, nav.chief?.owner == owner, !owner.isEmpty,
          self == SessionConnection(context, owner: owner),
          transport.client?.baseURL == context.client.baseURL, transport.client?.token == context.client.token,
          !writing || !nav.failed else { throw CoreError.identityChanged }
  }
}

@MainActor
public struct SessionContext {
  public let reader: CoreInbox
  public let navigation: SessionNavigation
  public var client: CoreClient { reader.api }
  public var store: SuperAgentStore { reader.superAgent }
  public var desk: DeskStore { reader.desk }

  public init(reader: CoreInbox, navigation: SessionNavigation) {
    self.reader = reader
    self.navigation = navigation
  }

  public func refresh() async { await navigation.reload(client) }
  public func openEpisode(_ id: String) {
    desk.selectedId = id
    desk.subView = .queue
    navigation.showDesk()
  }
}
