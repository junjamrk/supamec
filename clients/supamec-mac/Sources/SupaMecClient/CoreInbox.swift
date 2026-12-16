import Combine
import Foundation
import SupaMecAPI

struct CoreNotice: Decodable, Identifiable, Equatable {
  let id: String
  let owner: String?
  let decisionId: Int
  let watchId: String
  let deliveredAt: Int64
  let reason: String
  let evidenceRefs: [String]
  let knowledgeRefs: [String]
}
struct NoticePage: Decodable {
  let items: [CoreNotice]
  let nextCursor: String?
  let hasMore: Bool
  let sourceIssues: [SourceIssue]?
}
struct SourceIssue: Decodable, Hashable {
  let source: String
  let title: EvidenceLabel?
  let kind: String
  let scope: String?
  let openGaps: Int?
  func summary(english:Bool) -> String {
    switch kind {
    case "feed_offline": return english ? "Live feed disconnected" : "实时采集已断开"
    case "feed_catching_up": return english ? "Checking chat history" : "正在核对历史消息"
    case "local_unverified": return english ? "Local messages await server verification" : "本地消息待服务端核对"
    case "history_gap":
      let count=openGaps ?? 1
      return english ? "\(count) history \(count == 1 ? "gap" : "gaps") to recover" : "还有 \(count) 段历史待补"
    case "auth_missing_scope": return (english ? "Read permission required " : "缺少读取权限 ") + (scope ?? "")
    default: return english ? "Source unavailable" : "暂时无法查证"
    }
  }
}
struct CoreDecision: Decodable, Equatable {
  let id: Int
  let watchId: String
  let owner: String
  let project: String
  let choice: String
  let reason: String
  let asOf: Int64
  let nextCheckAt: Int64?
  let evidenceRefs: [String]
  let knowledgeRefs: [String]
  let messageAnchors: [SourceAnchor]?
  let observationRef: String?
  let discoveryRef: String?
}

extension CoreClient {
  /// An untyped call for views that keep hand-written models; prefer `send(CoreAPI.…)` for new code.
  public func requestData(
    _ segments: [String],
    query: [URLQueryItem] = [],
    method: String? = nil,
    body: Data? = nil,
    timeout: TimeInterval? = nil
  ) async throws -> (Data, HTTPURLResponse) {
    let verb = method.flatMap(CoreHTTPMethod.init(rawValue:)) ?? (body == nil ? .get : .post)
    do {
      return try await data(CoreRequest<JSONValue>(method: verb, path: segments, query: query, json: body), timeout: timeout)
    } catch CoreError.badStatus(409) where segments.starts(with: ["api", "account", "chats"]) {
      throw CoreError.chatPageExpired
    }
  }

  func request<T: Decodable>(
    _ segments: [String],
    query: [URLQueryItem] = [],
    body: Data? = nil,
    method: String? = nil,
    timeout: TimeInterval? = nil
  ) async throws -> T {
    let (data, _) = try await requestData(segments, query: query, method: method, body: body, timeout: timeout)
    do { return try CoreJSON.decode(T.self, from: data) } catch { throw CoreError.badResponse }
  }

  func listenForReceipts(_ onHint: @MainActor (Bool) -> Void) async throws {
    for try await envelope in try await events(CoreAPI.streamNotificationEvents(), timeout: 65, maxFrameBytes: 4096) {
      switch envelope.event {
      case .ready: await onHint(true)
      case .inboxChanged: await onHint(false)
      case .undocumented: break
      }
    }
    throw CoreError.unavailable
  }

  func receipt(_ link: PersonalReceiptLink) async throws -> CoreNotice {
    let item: CoreNotice = try await request(["api","notifications",link.id])
    guard item.id == link.id, item.decisionId == link.decisionID else { throw CoreError.badResponse }
    return item
  }

  private func observationNumber(_ ref: String) throws -> String {
    let prefix = "observation/private/"
    guard ref.hasPrefix(prefix), let id = Int(ref.dropFirst(prefix.count)), id > 0,
          ref == prefix + String(id) else { throw CoreError.missing }
    return String(id)
  }
  private func validFields(_ detail: HistoricalObservation) -> Bool {
    detail.observedAt <= detail.checkedAt && (1...16).contains(detail.fields.count) &&
      Set(detail.fields.map(\.key)).count == detail.fields.count
  }
  func observation(_ ref: String, for item: LedgerItem, entry: LedgerItem.Entry) async throws -> HistoricalObservation {
    guard let owner=item.owner,let project=item.project,let entity=item.entityKey,item.history.contains(entry),
          entry.evidence?.contains(where:{ $0.kind=="observation" && $0.ref==ref }) == true else { throw CoreError.missing }
    let id=try observationNumber(ref)
    let detail:HistoricalObservation=try await request(["api","obligations",item.id,"observations",id])
    guard detail.owner==owner else { throw CoreError.identityChanged }
    let iso=ISO8601DateFormatter()
    iso.formatOptions=[.withInternetDateTime,.withFractionalSeconds]
    guard let at=iso.date(from:entry.occurredAt),detail.obligationId==item.id,detail.ref==ref,detail.entity==entity,
          detail.project==project,detail.capability==item.systemOfRecord,detail.decisionId==nil,detail.asOf==nil,detail.freshUntil==nil,
          detail.transitionAt==Int64((at.timeIntervalSince1970*1000).rounded()),detail.transitionAt==detail.observedAt,
          validFields(detail) else { throw CoreError.badResponse }
    return detail
  }

  func observation(_ ref: String, for decision: CoreDecision) async throws -> HistoricalObservation {
    guard ref == decision.observationRef, decision.evidenceRefs.contains(ref) else { throw CoreError.missing }
    let id=try observationNumber(ref)
    let detail: HistoricalObservation = try await request(["api","decisions",String(decision.id),"observations",id])
    guard detail.owner == decision.owner else { throw CoreError.identityChanged }
    guard detail.decisionId == decision.id, detail.ref == ref, detail.project == decision.project, detail.asOf == decision.asOf,
          detail.obligationId==nil,detail.transitionAt==nil,let until=detail.freshUntil,detail.checkedAt<=decision.asOf,
          until>=detail.observedAt,validFields(detail)
    else { throw CoreError.badResponse }
    return detail
  }

  func knowledge(_ id: String, revision: Int?) async throws -> KnowledgeDetail {
    let query = revision.map { [URLQueryItem(name: "revision", value: String($0))] } ?? []
    let detail: KnowledgeDetail = try await request(["api", "knowledge", id], query: query)
    guard detail.version.id == id, detail.version.revision > 0,
          revision == nil || revision == detail.version.revision else { throw CoreError.badResponse }
    if let excerpt = detail.excerpt {
      guard detail.version.source.kind == "document", !excerpt.heading.isEmpty, !excerpt.text.isEmpty,
            excerpt.startLine > 0, excerpt.endLine >= excerpt.startLine,
            detail.version.source.anchor == "L\(excerpt.startLine)-L\(excerpt.endLine)" else { throw CoreError.badResponse }
    }
    return detail
  }

  func correct(_ original: KnowledgeVersion, value: String, requestId: UUID) async throws -> KnowledgeReceipt {
    let body = try JSONEncoder().encode(KnowledgeEdit(baseRevision: original.revision, value: value, requestId: requestId))
    let receipt: KnowledgeReceipt = try await request(["api", "knowledge", original.id, "revisions"], body: body)
    guard original.revision < Int.max, receipt.version.id == original.id, receipt.version.revision == original.revision + 1,
          receipt.version.project == original.project, receipt.version.subject == original.subject,
          receipt.version.value == value else { throw CoreError.badResponse }
    return receipt
  }

  func notifications(after: String?) async throws -> NoticePage {
    try await request(["api", "notifications"], query: after.map { [URLQueryItem(name: "after", value: $0)] } ?? [])
  }
  func source(_ anchor: SourceAnchor, for decision: CoreDecision, around: String?) async throws -> SourceWindow {
    guard decision.evidenceRefs.contains(anchor.citation), decision.messageAnchors?.contains(anchor) == true else { throw CoreError.missing }
    let result: SourceWindow
    if let proof = anchor.evidenceRef {
      let parts = proof.split(separator: "/")
      guard around == nil, parts.count == 2, parts[0] == "reply-check",
            let seq = Int(parts[1]), seq > 0, String(seq) == parts[1] else { throw CoreError.missing }
      result = try await request(["api","decisions",String(decision.id),"replies",String(seq)])
      guard result.before == nil, result.after == nil, result.items.count == 1 else { throw CoreError.badResponse }
    } else {
      result = try await request(["api","conversations",anchor.stream,"context"],
        query: [URLQueryItem(name:"event",value:anchor.event),URLQueryItem(name:"decision",value:String(decision.id))]
          + (around.map { [URLQueryItem(name:"around",value:$0)] } ?? []))
    }
    guard result.owner == decision.owner else { throw CoreError.identityChanged }
    let ordered = zip(result.items,result.items.dropFirst()).allSatisfy { a,b in
      a.at < b.at || (a.at == b.at && a.id.utf8.lexicographicallyPrecedes(b.id.utf8))
    }
    guard ordered, result.stream == anchor.stream, result.event == anchor.event, result.focus == (around ?? anchor.event),
          result.related.decisions.contains(decision.id),
          Set(result.items.map(\.id)).count == result.items.count,
          result.items.allSatisfy({ $0.stream == anchor.stream }), result.items.contains(where: { $0.id == result.focus })
    else { throw CoreError.badResponse }
    return result
  }
  func decision(for item: CoreNotice) async throws -> CoreDecision {
    guard item.decisionId > 0 else { throw CoreError.badResponse }
    let result: CoreDecision = try await request(["api", "decisions", String(item.decisionId)])
    guard result.id == item.decisionId, result.watchId == item.watchId else { throw CoreError.badResponse }
    if let owner = item.owner, result.owner != owner { throw CoreError.identityChanged }
    return result
  }
}

@MainActor
public final class CoreInbox: ObservableObject {
  public let api: CoreClient
  @Published private(set) var notices: [CoreNotice] = []
  @Published private(set) var selected: CoreNotice?
  @Published private(set) var decision: CoreDecision?
  @Published private(set) var sourceAnchor: SourceAnchor?
  @Published private(set) var sourceWindow: SourceWindow?
  @Published private(set) var sourceError: String?
  private var sourceGeneration = UUID()
  private var sourceRequest: Task<SourceWindow, Error>?
  @Published private(set) var listError: String?
  @Published public private(set) var liveOffline = false
  @Published private(set) var sourceIssues: [SourceIssue] = []
  @Published private(set) var detailError: String?
  @Published private(set) var loading = false
  @Published private(set) var loadingDetail = false
  @Published private(set) var hasMore = false
  private(set) var loaded = false
  private var owner: String?
  private var pages = 0
  private var visibilityGeneration = UUID()
  var receiptVisibility: UUID { visibilityGeneration }
  private var hiddenDecisions = Set<Int>()
  private var cursor: String?
  private var selectionGeneration = UUID()
  private var receiptClick = UUID()
  private var live: LiveInbox?

  let ledger: LedgerReader
  public lazy var desk: DeskStore = DeskStore(client: api, inbox: self)
  private var _superAgent: SuperAgentStore?
  public var superAgent: SuperAgentStore {
    if let existing = _superAgent { return existing }
    let created = SuperAgentStore(
      coreBaseURL: api.baseURL,
      bearerToken: api.token,
      urlSessionConfiguration: api.sessionConfiguration
    )
    created.voice.onCancelledOobSSE = { [weak self] dataStr in
      await self?.desk.handleCancelledOobSSE(dataString: dataStr)
    }
    _superAgent = created
    return created
  }
  var loadedSuperAgent: SuperAgentStore? { _superAgent }
  public var coreURLString: String { api.baseURL.absoluteString }
  public func resetSuperAgentToNormal() {
    if let sa = _superAgent, sa.route != .normal {
      sa.route = .normal
    }
  }
  public init(client: CoreClient) { api = client; ledger = LedgerReader(client) }

  public func refresh() async {
    if let live { await live.refresh() } else { await load(append: false) }
  }

  public func startLive(defaults: UserDefaults, onReceipt: @escaping @MainActor (PersonalReceiptLink) async throws -> Void) {
    guard live == nil else { return }
    let sync = LiveInbox(inbox: self, defaults: defaults, onReceipt: onReceipt)
    live = sync
    sync.start()
  }

  public func stopLive() { receiptClick = UUID(); live?.stop(); live = nil }

  // Called only after the owning workspace has validated the notification namespace.
  public func openReceipt(_ link: PersonalReceiptLink, navigate: @MainActor () -> Bool) async -> Bool {
    let ticket = selectionGeneration, click = UUID()
    receiptClick = click
    do {
      let item = try await api.receipt(link)
      let detail = try await api.decision(for: item)
      guard ticket == selectionGeneration, click == receiptClick, !Task.isCancelled else { return false }
      try verifyOwner([detail.owner])
      guard navigate() else { return false }
      clearSelection()
      if !notices.contains(item) { notices.insert(item, at: 0) }
      selected = item
      decision = detail
      return true
    } catch {
      guard ticket == selectionGeneration, click == receiptClick else { return false }
      if let reason = error as? CoreError {
        if reason == .forbidden || reason == .identityChanged { clearInbox(reason.localizedDescription) }
        if reason == .missing {
          visibilityGeneration = UUID()
          notices.removeAll { $0.id == link.id }
          if selected?.id == link.id { clearSelection(reason.localizedDescription) }
        }
      }
      return false
    }
  }

  func applyLive(_ rows: [CoreNotice], issues: [SourceIssue], replace: Bool) throws {
    try verifyOwner(rows.compactMap(\.owner))
    let next: [CoreNotice]
    if replace { next = Array(rows.reversed()) }
    else {
      let existing = Set(notices.map(\.id))
      next = rows.reversed().filter { !existing.contains($0.id) } + notices
    }
    if replace, let selected, !next.contains(selected) { clearSelection(CoreError.missing.localizedDescription) }
    if next != notices { notices = next }
    if issues != sourceIssues { sourceIssues = issues }
    if listError != nil { listError = nil }
    if hasMore { hasMore = false }
    loaded = true
  }

  func liveFailure(_ error: Error) {
    if let reason = error as? CoreError, [.forbidden,.identityChanged,.missing].contains(reason) {
      clearInbox(reason.localizedDescription)
    }
    setLiveOffline(true)
  }

  func setLiveOffline(_ offline: Bool) { if liveOffline != offline { liveOffline = offline } }
  func loadMore() async { if hasMore { await load(append: true) } }

  public func closeDetail() { clearSelection() }

  func closeSource() {
    sourceRequest?.cancel()
    sourceRequest = nil
    sourceGeneration = UUID()
    sourceWindow = nil
    sourceError = nil
    sourceAnchor = nil
  }
  func returnFromSource() async {
    decision = nil
    closeSource()
    guard let selected else { return }
    await select(selected)
  }
  func openSource(_ anchor: SourceAnchor, around: String? = nil) async {
    guard !loading, !loadingDetail, detailError == nil, let decision, decision.evidenceRefs.contains(anchor.citation),
          decision.messageAnchors?.contains(anchor) == true else { return }
    closeSource()
    sourceAnchor = anchor
    let turn = sourceGeneration
    let request = Task { try await api.source(anchor,for:decision,around:around) }
    sourceRequest = request
    defer { if sourceGeneration == turn { sourceRequest = nil } }
    do {
      let result = try await withTaskCancellationHandler(operation: { try await request.value }, onCancel: { request.cancel() })
      guard sourceGeneration == turn, self.decision?.id == decision.id else { return }
      guard !Task.isCancelled, !request.isCancelled else { closeSource(); return }
      sourceWindow = result
    } catch {
      guard sourceGeneration == turn else { return }
      guard !Task.isCancelled, !request.isCancelled else { closeSource(); return }
      if let failure = error as? CoreError, failure == .identityChanged || failure == .forbidden {
        clearInbox(failure.localizedDescription)
      } else { sourceError = error.localizedDescription }
    }
  }

  private func clearSelection(_ message: String? = nil) {
    closeSource()
    selectionGeneration = UUID()
    selected = nil
    decision = nil
    detailError = message
    loadingDetail = false
  }

  private func clearInbox(_ message: String) {
    visibilityGeneration = UUID()
    clearSelection(message)
    owner = nil
    hiddenDecisions.removeAll()
    notices = []
    sourceIssues = []
    pages = 0
    cursor = nil
    hasMore = false
    listError = message
  }

  private func verifyOwner(_ identities: [String]) throws {
    let observed = Set(identities)
    guard observed.count <= 1 else { throw CoreError.identityChanged }
    if let next = observed.first {
      guard !next.isEmpty, owner == nil || owner == next else { throw CoreError.identityChanged }
      owner = next
    }
  }

  private func load(append: Bool) async {
    guard !loading else { return }
    if !append { closeSource() }
    let generation = visibilityGeneration
    loading = true
    listError = nil
    defer { loading = false }
    do {
      // A delta cannot report removed rows. A refresh replaces the visible pages
      // from their first cursor, then revalidates the currently selected decision.
      var fetched = append ? Array(notices.reversed()) : []
      var seen = Set(fetched.map(\.id))
      var next = append ? cursor : nil
      var count = append ? pages : 0
      var more = false
      var issues: [SourceIssue] = []
      for _ in 0..<(append ? 1 : max(1, pages)) {
        let page = try await api.notifications(after: next)
        issues = page.sourceIssues ?? []
        guard generation == visibilityGeneration else { return }
        try verifyOwner(page.items.compactMap(\.owner))
        if page.hasMore && (page.nextCursor == nil || page.nextCursor == next) { throw CoreError.badResponse }
        for notice in page.items where seen.insert(notice.id).inserted {
          if hiddenDecisions.contains(notice.decisionId) {
            do {
              let detail = try await api.decision(for: notice)
              guard generation == visibilityGeneration else { return }
              try verifyOwner([detail.owner])
              hiddenDecisions.remove(notice.decisionId)
            } catch CoreError.missing { continue }
          }
          fetched.append(notice)
        }
        next = page.nextCursor
        more = page.hasMore
        count += 1
        if !more { break }
      }
      notices = Array(fetched.reversed())
      sourceIssues = issues
      cursor = next
      pages = count
      hasMore = more
      loaded = true
      if !append, let previous = selected {
        if let current = notices.first(where: { $0.id == previous.id && $0.decisionId == previous.decisionId && $0.watchId == previous.watchId }) {
          await select(current)
        } else { clearSelection(CoreError.missing.localizedDescription) }
      }
    } catch {
      guard generation == visibilityGeneration else { return }
      if let failure = error as? CoreError, [.forbidden, .missing, .identityChanged].contains(failure) {
        clearInbox(error.localizedDescription)
      } else {
        let message = notices.isEmpty ? error.localizedDescription : "提醒为上次读取的结果，本次未核验。" + error.localizedDescription
        listError = message
        if decision != nil { detailError = "判断依据为上次读取的结果，本次未核验。" }
      }
    }
  }

  func select(_ item: CoreNotice) async {
    guard notices.contains(where: { $0 == item }) else { return }
    closeSource()
    let generation = UUID()
    selectionGeneration = generation
    if selected?.decisionId != item.decisionId || selected?.watchId != item.watchId { decision = nil }
    selected = item
    detailError = nil
    loadingDetail = true
    defer { if selectionGeneration == generation { loadingDetail = false } }
    do {
      let detail = try await api.decision(for: item)
      guard selectionGeneration == generation else { return }
      try verifyOwner([detail.owner])
      decision = detail
    } catch {
      guard selectionGeneration == generation else { return }
      let failure = error as? CoreError
      if failure == .forbidden || failure == .identityChanged {
        clearInbox(error.localizedDescription)
      } else if failure == .missing {
        visibilityGeneration = UUID()
        hiddenDecisions.insert(item.decisionId)
        notices.removeAll { $0.decisionId == item.decisionId && $0.watchId == item.watchId }
        clearSelection(error.localizedDescription)
      } else if decision != nil && failure?.temporary == true {
        detailError = "判断依据为上次读取的结果，本次未核验。" + error.localizedDescription
      } else {
        decision = nil
        detailError = error.localizedDescription
      }
    }
  }
}
