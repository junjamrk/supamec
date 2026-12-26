import Foundation
import SupaMecAPI

struct NativeBrainData {
  var memory: [MemoryRecord]?
  var preferences: [LearnedPreference]?
  var pages: ListBrainPagesResponse?
  var skills: ListSkillsResponse?
  var feed: GetLearningFeedResponse?
  var readers: [AgentSpec]?
  var failed: Set<NativeBrainPart> = []

  var identity: MemoryRecord? {
    memory?.first { $0.section == .user && $0.key == "identity" }
  }

  private static func read<T: Decodable & Sendable>(
    _ request: CoreRequest<T>, client: CoreClient
  ) async -> Result<T, CoreError> {
    do { return .success(try await client.send(request)) }
    catch { return .failure(error as? CoreError ?? .badResponse) }
  }

  static func load(client: CoreClient, owner: String) async throws -> Self {
    async let records = read(CoreAPI.listMemory(), client: client)
    async let preferences = read(CoreAPI.listPreferences(), client: client)
    async let pages = read(CoreAPI.listBrainPages(), client: client)
    async let skills = read(CoreAPI.listSkills(), client: client)
    async let feed = read(CoreAPI.getLearningFeed(), client: client)
    async let specs = read(CoreAPI.listHarnessSpecs(), client: client)
    var data = Self()
    func value<T>(_ result: Result<T, CoreError>, _ part: NativeBrainPart) -> T? {
      switch result {
      case .success(let value): return value
      case .failure: data.failed.insert(part); return nil
      }
    }
    data.memory = value(await records, .memory)?.items.filter { $0.status == .active }
    data.preferences = value(await preferences, .preferences)?.preferences.filter { $0.retractedAt == nil }
    data.pages = value(await pages, .knowledge)
    data.skills = value(await skills, .skills)
    data.feed = value(await feed, .learning)
    data.readers = value(await specs, .readers)?.specs
    guard data.memory?.allSatisfy({ $0.owner == owner }) != false,
          data.readers?.allSatisfy({ $0.owner == owner }) != false else { throw CoreError.identityChanged }
    return data
  }
}

enum NativeBrainEdit: Equatable {
  case identity(MemoryRecord?)
  case record(MemoryRecord)
  case add

  var original: MemoryRecord? {
    switch self {
    case .add: return nil
    case .identity(let row): return row
    case .record(let row): return row
    }
  }

  func body(text: String) -> WriteMemoryBody {
    if let original {
      return WriteMemoryBody(section: original.section, project: original.project.isEmpty ? nil : original.project,
                             key: original.key, value: text, reason: "owner_mac_edit", brain: original.brain)
    }
    if case .identity = self {
      return WriteMemoryBody(section: .user, project: "global", key: "identity", value: text, reason: "owner_mac")
    }
    return WriteMemoryBody(section: .memory, project: "global", key: "mac." + UUID().uuidString,
                           value: text, reason: "owner_mac", brain: .work)
  }
}

enum NativeBrainPanel: Identifiable {
  case edit(NativeBrainEdit)
  case matches(SearchMemoryResponse)
  case library(String, [URL])

  var id: String {
    switch self {
    case .edit(let edit): return "edit:" + (edit.original?.id ?? "identity")
    case .matches(let result): return "search:" + result.query
    case .library(let session, _): return "library:" + session
    }
  }
}

@MainActor
final class NativeBrainModel: ObservableObject {
  enum Action {
    case reload, more
    case search(String)
    case save(NativeBrainEdit, String)
    case forget(MemoryRecord)
    case retract(LearnedPreference)
    case confirmProposal(LearningFeedItem)
    case undo(LearningFeedItem)
    case rollback(ListSkillsResponse.Item)
  }

  struct Job {
    let id = UUID()
    let action: Action
  }

  let context: SessionContext
  let owner: NativeBrainOwner
  @Published private(set) var data = NativeBrainData()
  @Published private(set) var job: Job? = Job(action: .reload)
  @Published var panel: NativeBrainPanel?
  @Published var input = ""
  @Published var error: String?
  @Published var notice: String?
  @Published var skillFilter: NativeSkillSource = .all
  private var reloadPending = false
  private var cursors = Set<String>()

  init(context: SessionContext, owner: NativeBrainOwner) {
    self.context = context
    self.owner = owner
  }

  var busy: Bool { job != nil }

  func present(_ panel: NativeBrainPanel) {
    error = nil
    notice = nil
    self.panel = panel
  }

  func start(_ action: Action) {
    guard !busy else {
      if case .reload = action { reloadPending = true }
      return
    }
    error = nil
    notice = nil
    job = Job(action: action)
  }

  func refreshIfIdle() {
    guard !busy, panel == nil, context.navigation.sheet == nil, error == nil,
          input.isEmpty, cursors.isEmpty else { return }
    job = Job(action: .reload)
  }

  func perform(_ current: Job) async {
    let origin = context.navigation.brainTab
    defer {
      if job?.id == current.id {
        job = reloadPending ? Job(action: .reload) : nil
        reloadPending = false
      }
    }
    do {
      try owner.check(context)
      switch current.action {
      case .reload:
        try await reload()
        return
      case .search(let query):
        let result = try await context.client.send(CoreAPI.searchMemory(q: query), timeout: 60)
        try owner.check(context)
        guard result.claims.allSatisfy({ $0.claim.owner == owner.id }),
              result.anchors.allSatisfy({ $0.anchor.owner == owner.id }),
              result.conflicts.allSatisfy({ $0.claims.allSatisfy { $0.claim.owner == owner.id } }) else {
          throw CoreError.identityChanged
        }
        guard context.navigation.brainTab == origin, panel == nil, context.navigation.sheet == nil else { return }
        present(.matches(result))
        return
      case .more:
        try await appendPage()
        return
      case .save(let edit, let text):
        let queued = try await save(edit, text: text)
        try owner.check(context)
        if edit == .add {
          input = ""
          if context.navigation.brainTab == origin { context.navigation.brainTab = .you }
        } else {
          panel = nil
        }
        notice = sessionText(queued ? "brain_queued" : "computer_saved")
      case .forget(let row):
        try await validate(.record(row))
        try owner.check(context)
        let undone = try await context.client.send(CoreAPI.undoMemory(memoryId: row.id), serverMessages: true).record
        guard undone.owner == owner.id, undone.id == row.id else { throw CoreError.badResponse }
      case .retract(let row):
        let updated = try await context.client.send(CoreAPI.retractPreference(preferenceId: row.preferenceId)).preference
        guard updated.preferenceId == row.preferenceId, updated.retractedAt != nil else { throw CoreError.badResponse }
      case .confirmProposal(let item):
        try owner.check(context)
        let result = try await context.client.send(CoreAPI.confirmLearningProposal(id: item.id))
        guard result.id == item.id, result.ok else { throw CoreError.badResponse }
      case .undo(let item):
        try await undo(item)
      case .rollback(let skill):
        let item = try await publication(for: skill)
        try await undo(item)
      }
      try owner.check(context)
      if notice == nil { notice = sessionText("computer_saved") }
      await context.refresh()
      try await reload()
    } catch {
      guard !Task.isCancelled else { return }
      if (error as? CoreError) == .identityChanged { data = NativeBrainData() }
      self.error = NativeBrainProblem.message(error)
      switch current.action {
      case .reload, .search, .more: break
      default:
        if (error as? CoreError) != .identityChanged { reloadPending = true }
      }
    }
  }

  private func reload() async throws {
    try owner.check(context)
    let snapshot = try await NativeBrainData.load(client: context.client, owner: owner.id)
    try owner.check(context)
    cursors = []
    data = snapshot
  }

  private func validate(_ edit: NativeBrainEdit) async throws {
    if case .add = edit { return }
    let rows = try await context.client.send(CoreAPI.listMemory()).items
    try owner.check(context)
    if let original = edit.original {
      guard original.owner == owner.id, !original.key.isEmpty,
            rows.contains(where: {
              $0.owner == owner.id && $0.id == original.id && $0.status == .active &&
                $0.revision == original.revision && $0.value == original.value &&
                $0.section == original.section && $0.key == original.key && $0.project == original.project
            }) else { throw NativeBrainProblem("brain_stale") }
    } else if rows.contains(where: { $0.status == .active && $0.section == .user && $0.key == "identity" }) {
      throw NativeBrainProblem("brain_stale")
    }
  }

  private func save(_ edit: NativeBrainEdit, text: String) async throws -> Bool {
    try await validate(edit)
    try owner.check(context)
    let body = edit.body(text: text)
    switch try await context.client.send(CoreAPI.writeMemory(body)) {
    case .memoryWriteApplied(let response):
      guard response.applied, response.record.owner == owner.id, response.record.section == body.section,
            response.record.key == body.key, response.record.project == (body.project ?? "global") else {
        throw CoreError.badResponse
      }
      return false
    case .memoryWriteQueued(let response):
      guard !response.applied else { throw CoreError.badResponse }
      return true
    }
  }

  private func appendPage() async throws {
    guard var feed = data.feed, let cursor = feed.nextCursor else { return }
    let page = try await context.client.send(CoreAPI.getLearningFeed(cursor: cursor))
    try owner.check(context)
    if let next = page.nextCursor, next == cursor || cursors.contains(next) { throw CoreError.badResponse }
    var seen = Set(feed.items.map(\.id))
    feed.items.append(contentsOf: page.items.filter { seen.insert($0.id).inserted })
    feed.nextCursor = page.nextCursor
    cursors.insert(cursor)
    data.feed = feed
  }

  func publication(in items: [LearningFeedItem], for skill: ListSkillsResponse.Item) -> LearningFeedItem? {
    items.first { $0.skillSlug == skill.name && $0.generationId == skill.revision }
  }

  private func publication(for skill: ListSkillsResponse.Item) async throws -> LearningFeedItem {
    var feed = data.feed
    var visited = Set<String>()
    while let page = feed {
      if let item = publication(in: page.items, for: skill) { return item }
      guard let cursor = page.nextCursor, visited.insert(cursor).inserted else { break }
      try owner.check(context)
      feed = try await context.client.send(CoreAPI.getLearningFeed(limit: 200, cursor: cursor))
    }
    throw NativeBrainProblem("brain_no_undo")
  }

  private func undo(_ row: LearningFeedItem) async throws {
    try owner.check(context)
    guard row.canUndo else { throw NativeBrainProblem("brain_no_undo") }
    let result = try await context.client.send(CoreAPI.undoLearningFeedItem(id: row.id), timeout: 60)
    guard result.id == row.id, result.ok else { throw CoreError.badResponse }
  }
}
