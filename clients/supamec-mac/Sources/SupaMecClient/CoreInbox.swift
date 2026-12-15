import Combine
import Foundation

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

enum CoreReadError: LocalizedError, Equatable {
  case invalidOrigin, missingToken, forbidden, missing, identityChanged, unavailable, badResponse, badStatus(Int), chatAccess(String?), chatPageExpired
  var temporary: Bool {
    switch self {
    case .unavailable: return true
    case .badStatus(let status): return status >= 500
    default: return false
    }
  }
  var errorDescription: String? {
    switch self {
    case .invalidOrigin: return "Core 地址必须是本机回环地址。"
    case .missingToken: return "启动器需要提供 MEC_CORE_TOKEN。"
    case .forbidden: return "Core 未授权此访问。请核对启动器提供的令牌。"
    case .identityChanged: return "Core 身份已变化，请刷新个人提醒。"
    case .chatAccess(let scope): return scope.map { "当前通道缺少读取权限 " + $0 } ?? "当前账号身份无法读取此会话，请核对账号与权限。"
    case .chatPageExpired: return "会话翻页位置已失效，请刷新会话。"
    case .missing: return "这条记录当前不可见。"
    case .unavailable: return "无法连接本机 Core。"
    case .badResponse: return "Core 响应与当前客户端的读取协议不符。"
    case .badStatus(409): return "知识版本已经变化，请查看当前版本再编辑。"
    case .badStatus(let status): return "Core 返回 HTTP " + String(status) + "。"
    }
  }
}

final class LocalCoreDelegate: NSObject, URLSessionTaskDelegate {
  func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                  newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
    completionHandler(nil)
  }
}

public final class CoreReadClient {
  private let origin: URL
  public var baseURLString: String { origin.absoluteString }
  public var authToken: String { token }
  public var urlSessionConfiguration: URLSessionConfiguration { session.configuration }
  private let token: String
  private let session: URLSession

  static func loopbackOrigin(_ input: URL) -> URL? {
    guard var url = URLComponents(url: input, resolvingAgainstBaseURL: false),
          ["http", "https"].contains(url.scheme?.lowercased() ?? ""),
          ["127.0.0.1", "[::1]", "::1", "localhost"].contains(url.host?.lowercased() ?? ""),
          url.user == nil, url.password == nil, url.query == nil, url.fragment == nil,
          url.path.isEmpty || url.path == "/", url.port.map({ (1...65535).contains($0) }) ?? true
    else { return nil }
    // Avoid resolving even a loopback hostname through the system resolver.
    if url.host?.lowercased() == "localhost" { url.host = "127.0.0.1" }
    return url.url
  }

  public init(baseURL: URL, token: String, configuration: URLSessionConfiguration = .ephemeral) throws {
    guard let origin = Self.loopbackOrigin(baseURL) else { throw CoreReadError.invalidOrigin }
    guard !token.isEmpty, token.unicodeScalars.allSatisfy({ $0.value > 32 && $0.value < 127 })
    else { throw CoreReadError.missingToken }
    self.origin = origin
    self.token = token
    configuration.httpShouldSetCookies = false
    configuration.httpCookieStorage = nil
    configuration.urlCredentialStorage = nil
    configuration.urlCache = nil
    configuration.connectionProxyDictionary = [:]
    configuration.timeoutIntervalForRequest = 10
    session = URLSession(configuration: configuration, delegate: LocalCoreDelegate(), delegateQueue: nil)
  }
  deinit { session.invalidateAndCancel() }

  private func makeRequest(
    _ segments: [String],
    query: [URLQueryItem] = [],
    body: Data? = nil,
    method: String? = nil,
    accept: String = "application/json"
  ) throws -> URLRequest {
    guard var endpoint = URLComponents(url: origin, resolvingAgainstBaseURL: false) else { throw CoreReadError.invalidOrigin }
    let unreserved = CharacterSet(charactersIn: "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-._~")
    var encoded: [String] = []
    for segment in segments {
      guard !segment.isEmpty, segment != ".", segment != "..",
            let part = segment.addingPercentEncoding(withAllowedCharacters: unreserved) else { throw CoreReadError.badResponse }
      encoded.append(part)
    }
    endpoint.percentEncodedPath = "/" + encoded.joined(separator: "/")
    if !query.isEmpty {
      endpoint.queryItems = query
      endpoint.percentEncodedQuery = endpoint.percentEncodedQuery?.replacingOccurrences(of: "+", with: "%2B")
    }
    guard let url = endpoint.url else { throw CoreReadError.badResponse }
    var request = URLRequest(url: url)
    request.httpMethod = method ?? (body == nil ? "GET" : "POST")
    if let body {
      request.httpBody = body
      request.setValue("application/json", forHTTPHeaderField: "Content-Type")
    }
    request.setValue(token, forHTTPHeaderField: "X-MEC-Token")
    request.setValue(accept, forHTTPHeaderField: "Accept")
    return request
  }

  public func requestData(
    _ segments: [String],
    query: [URLQueryItem] = [],
    method: String? = nil,
    body: Data? = nil,
    timeout: TimeInterval? = nil,
    acceptCreated: Bool = true
  ) async throws -> (Data, HTTPURLResponse) {
    var req = try makeRequest(segments, query: query, body: body, method: method)
    if let timeout { req.timeoutInterval = timeout }
    let data: Data
    let response: URLResponse
    do { (data, response) = try await session.data(for: req) }
    catch { throw CoreReadError.unavailable }
    try validate(response, acceptCreated: acceptCreated)
    guard let http = response as? HTTPURLResponse else { throw CoreReadError.badResponse }
    return (data, http)
  }

  public struct SSEEvent: Sendable, Equatable {
    public let id: String?
    public let event: String?
    public let data: String
  }

  public func streamSSE(
    _ segments: [String],
    query: [URLQueryItem] = [],
    method: String? = nil,
    body: Data? = nil,
    lastEventId: String? = nil,
    timeout: TimeInterval = 90
  ) async throws -> (AsyncThrowingStream<SSEEvent, Error>, HTTPURLResponse) {
    var req = try makeRequest(segments, query: query, body: body, method: method, accept: "text/event-stream")
    req.timeoutInterval = timeout
    if let lastEventId, !lastEventId.isEmpty {
      req.setValue(lastEventId, forHTTPHeaderField: "Last-Event-ID")
    }
    let bytes: URLSession.AsyncBytes
    let response: URLResponse
    do { (bytes, response) = try await session.bytes(for: req) }
    catch { throw CoreReadError.unavailable }
    try validate(response, acceptCreated: true)
    guard let http = response as? HTTPURLResponse else { throw CoreReadError.badResponse }

    let stream = AsyncThrowingStream<SSEEvent, Error> { continuation in
      let task = Task {
        var lineBuffer: [UInt8] = []
        var currentEvent: String?
        var currentId: String?
        var dataLines: [String] = []

        func flushEvent() {
          guard currentId != nil || currentEvent != nil || !dataLines.isEmpty else { return }
          let payload = dataLines.joined(separator: "\n")
          continuation.yield(SSEEvent(id: currentId, event: currentEvent, data: payload))
          currentEvent = nil
          currentId = nil
          dataLines.removeAll(keepingCapacity: true)
        }

        do {
          for try await byte in bytes {
            try Task.checkCancellation()
            if byte == 0x0A { // LF
              if lineBuffer.last == 0x0D { lineBuffer.removeLast() }
              let line = String(decoding: lineBuffer, as: UTF8.self)
              lineBuffer.removeAll(keepingCapacity: true)
              if line.isEmpty {
                flushEvent()
              } else if line.hasPrefix(":") {
                continue
              } else if let colon = line.firstIndex(of: ":") {
                let field = String(line[..<colon])
                var val = String(line[line.index(after: colon)...])
                if val.hasPrefix(" ") { val.removeFirst() }
                switch field {
                case "event": currentEvent = val
                case "id": currentId = val
                case "data": dataLines.append(val)
                default: break
                }
              }
            } else {
              lineBuffer.append(byte)
            }
          }
          if !lineBuffer.isEmpty {
            if lineBuffer.last == 0x0D { lineBuffer.removeLast() }
            let line = String(decoding: lineBuffer, as: UTF8.self)
            if line.hasPrefix("data:") {
              var val = String(line.dropFirst(5))
              if val.hasPrefix(" ") { val.removeFirst() }
              dataLines.append(val)
            }
          }
          flushEvent()
          continuation.finish()
        } catch {
          continuation.finish(throwing: error)
        }
      }
      continuation.onTermination = { _ in
        task.cancel()
        bytes.task.cancel()
      }
    }
    return (stream, http)
  }

  public enum StreamOrJSONResponse {
    case sse(AsyncThrowingStream<SSEEvent, Error>)
    case json(Data)
  }

  public func requestStreamOrJSON(
    _ segments: [String],
    query: [URLQueryItem] = [],
    method: String = "POST",
    body: Data? = nil,
    timeout: TimeInterval = 60
  ) async throws -> StreamOrJSONResponse {
    var req = try makeRequest(segments, query: query, body: body, method: method, accept: "text/event-stream, application/json")
    req.timeoutInterval = timeout
    let bytes: URLSession.AsyncBytes
    let response: URLResponse
    do { (bytes, response) = try await session.bytes(for: req) }
    catch { throw CoreReadError.unavailable }
    try validate(response, acceptCreated: true)
    guard let http = response as? HTTPURLResponse else { throw CoreReadError.badResponse }
    let contentType = (http.value(forHTTPHeaderField: "Content-Type") ?? http.mimeType ?? "").lowercased()
    if !contentType.contains("text/event-stream") {
      var raw = Data()
      for try await byte in bytes {
        try Task.checkCancellation()
        raw.append(byte)
      }
      return .json(raw)
    }
    let stream = AsyncThrowingStream<SSEEvent, Error> { continuation in
      let task = Task {
        var lineBuffer: [UInt8] = []
        var currentEvent: String?
        var currentId: String?
        var dataLines: [String] = []
        func flushEvent() {
          guard currentId != nil || currentEvent != nil || !dataLines.isEmpty else { return }
          continuation.yield(SSEEvent(id: currentId, event: currentEvent, data: dataLines.joined(separator: "\n")))
          currentEvent = nil
          currentId = nil
          dataLines.removeAll(keepingCapacity: true)
        }
        do {
          for try await byte in bytes {
            try Task.checkCancellation()
            if byte == 0x0A {
              if lineBuffer.last == 0x0D { lineBuffer.removeLast() }
              let line = String(decoding: lineBuffer, as: UTF8.self)
              lineBuffer.removeAll(keepingCapacity: true)
              if line.isEmpty {
                flushEvent()
              } else if line.hasPrefix(":") {
                continue
              } else if let colon = line.firstIndex(of: ":") {
                let field = String(line[..<colon])
                var val = String(line[line.index(after: colon)...])
                if val.hasPrefix(" ") { val.removeFirst() }
                switch field {
                case "event": currentEvent = val
                case "id": currentId = val
                case "data": dataLines.append(val)
                default: break
                }
              }
            } else {
              lineBuffer.append(byte)
            }
          }
          flushEvent()
          continuation.finish()
        } catch {
          continuation.finish(throwing: error)
        }
      }
      continuation.onTermination = { _ in
        task.cancel()
        bytes.task.cancel()
      }
    }
    return .sse(stream)
  }

  func request<T: Decodable>(
    _ segments: [String],
    query: [URLQueryItem] = [],
    body: Data? = nil,
    method: String? = nil,
    timeout: TimeInterval? = nil,
    acceptCreated: Bool = false
  ) async throws -> T {
    var request = try makeRequest(segments, query: query, body: body, method: method)
    if let timeout { request.timeoutInterval = timeout }
    let data: Data
    let response: URLResponse
    do { (data, response) = try await session.data(for: request) }
    catch { throw CoreReadError.unavailable }
    if segments.starts(with:["api","account","chats"]), (response as? HTTPURLResponse)?.statusCode == 409 {
      throw CoreReadError.chatPageExpired
    }
    if segments.starts(with:["api","account","chats"]), (response as? HTTPURLResponse)?.statusCode == 403,
       let detail = try? JSONDecoder().decode([String:String].self,from:data),
       ["chat_access_required","account_access_changed"].contains(detail["error"] ?? "") {
      let scope = detail["scope"].flatMap { $0.range(of:"^im:[a-z_.:]{1,100}$",options:.regularExpression) != nil ? $0 : nil }
      throw CoreReadError.chatAccess(scope)
    }
    try validate(response, acceptCreated: acceptCreated)
    do { return try JSONDecoder().decode(T.self, from: data) } catch { throw CoreReadError.badResponse }
  }

  private func validate(_ response: URLResponse, acceptCreated: Bool = false) throws {
    guard let http = response as? HTTPURLResponse else { throw CoreReadError.badResponse }
    switch http.statusCode {
    case 200: break
    case 201 where acceptCreated: break
    case 401, 403: throw CoreReadError.forbidden
    case 404: throw CoreReadError.missing
    default: throw CoreReadError.badStatus(http.statusCode)
    }
  }

  func listenForReceipts(_ onHint: @MainActor (Bool) -> Void) async throws {
    var request = try makeRequest(["api","notifications","events"])
    request.timeoutInterval = 65
    request.setValue("text/event-stream", forHTTPHeaderField: "Accept")
    let (bytes, response) = try await session.bytes(for: request)
    defer { bytes.task.cancel() }
    try validate(response)
    guard response.mimeType == "text/event-stream" else { throw CoreReadError.badResponse }
    var parser = InboxEventParser()
    for try await byte in bytes {
      try Task.checkCancellation()
      if let initial = try parser.consume(byte) { await onHint(initial) }
    }
    throw CoreReadError.unavailable
  }

  func receipt(_ link: PersonalReceiptLink) async throws -> CoreNotice {
    let item: CoreNotice = try await request(["api","notifications",link.id])
    guard item.id == link.id, item.decisionId == link.decisionID else { throw CoreReadError.badResponse }
    return item
  }

  private func observationNumber(_ ref: String) throws -> String {
    let prefix = "observation/private/"
    guard ref.hasPrefix(prefix), let id = Int(ref.dropFirst(prefix.count)), id > 0,
          ref == prefix + String(id) else { throw CoreReadError.missing }
    return String(id)
  }
  private func validFields(_ detail: HistoricalObservation) -> Bool {
    detail.observedAt <= detail.checkedAt && (1...16).contains(detail.fields.count) &&
      Set(detail.fields.map(\.key)).count == detail.fields.count
  }
  func observation(_ ref: String, for item: LedgerItem, entry: LedgerItem.Entry) async throws -> HistoricalObservation {
    guard let owner=item.owner,let project=item.project,let entity=item.entityKey,item.history.contains(entry),
          entry.evidence?.contains(where:{ $0.kind=="observation" && $0.ref==ref }) == true else { throw CoreReadError.missing }
    let id=try observationNumber(ref)
    let detail:HistoricalObservation=try await request(["api","obligations",item.id,"observations",id])
    guard detail.owner==owner else { throw CoreReadError.identityChanged }
    let iso=ISO8601DateFormatter()
    iso.formatOptions=[.withInternetDateTime,.withFractionalSeconds]
    guard let at=iso.date(from:entry.occurredAt),detail.obligationId==item.id,detail.ref==ref,detail.entity==entity,
          detail.project==project,detail.capability==item.systemOfRecord,detail.decisionId==nil,detail.asOf==nil,detail.freshUntil==nil,
          detail.transitionAt==Int64((at.timeIntervalSince1970*1000).rounded()),detail.transitionAt==detail.observedAt,
          validFields(detail) else { throw CoreReadError.badResponse }
    return detail
  }

  func observation(_ ref: String, for decision: CoreDecision) async throws -> HistoricalObservation {
    guard ref == decision.observationRef, decision.evidenceRefs.contains(ref) else { throw CoreReadError.missing }
    let id=try observationNumber(ref)
    let detail: HistoricalObservation = try await request(["api","decisions",String(decision.id),"observations",id])
    guard detail.owner == decision.owner else { throw CoreReadError.identityChanged }
    guard detail.decisionId == decision.id, detail.ref == ref, detail.project == decision.project, detail.asOf == decision.asOf,
          detail.obligationId==nil,detail.transitionAt==nil,let until=detail.freshUntil,detail.checkedAt<=decision.asOf,
          until>=detail.observedAt,validFields(detail)
    else { throw CoreReadError.badResponse }
    return detail
  }

  func knowledge(_ id: String, revision: Int?) async throws -> KnowledgeDetail {
    let query = revision.map { [URLQueryItem(name: "revision", value: String($0))] } ?? []
    let detail: KnowledgeDetail = try await request(["api", "knowledge", id], query: query)
    guard detail.version.id == id, detail.version.revision > 0,
          revision == nil || revision == detail.version.revision else { throw CoreReadError.badResponse }
    if let excerpt = detail.excerpt {
      guard detail.version.source.kind == "document", !excerpt.heading.isEmpty, !excerpt.text.isEmpty,
            excerpt.startLine > 0, excerpt.endLine >= excerpt.startLine,
            detail.version.source.anchor == "L\(excerpt.startLine)-L\(excerpt.endLine)" else { throw CoreReadError.badResponse }
    }
    return detail
  }

  func correct(_ original: KnowledgeVersion, value: String, requestId: UUID) async throws -> KnowledgeReceipt {
    let body = try JSONEncoder().encode(KnowledgeEdit(baseRevision: original.revision, value: value, requestId: requestId))
    let receipt: KnowledgeReceipt = try await request(["api", "knowledge", original.id, "revisions"], body: body)
    guard original.revision < Int.max, receipt.version.id == original.id, receipt.version.revision == original.revision + 1,
          receipt.version.project == original.project, receipt.version.subject == original.subject,
          receipt.version.value == value else { throw CoreReadError.badResponse }
    return receipt
  }

  func notifications(after: String?) async throws -> NoticePage {
    try await request(["api", "notifications"], query: after.map { [URLQueryItem(name: "after", value: $0)] } ?? [])
  }
  func source(_ anchor: SourceAnchor, for decision: CoreDecision, around: String?) async throws -> SourceWindow {
    guard decision.evidenceRefs.contains(anchor.citation), decision.messageAnchors?.contains(anchor) == true else { throw CoreReadError.missing }
    let result: SourceWindow
    if let proof = anchor.evidenceRef {
      let parts = proof.split(separator: "/")
      guard around == nil, parts.count == 2, parts[0] == "reply-check",
            let seq = Int(parts[1]), seq > 0, String(seq) == parts[1] else { throw CoreReadError.missing }
      result = try await request(["api","decisions",String(decision.id),"replies",String(seq)])
      guard result.before == nil, result.after == nil, result.items.count == 1 else { throw CoreReadError.badResponse }
    } else {
      result = try await request(["api","conversations",anchor.stream,"context"],
        query: [URLQueryItem(name:"event",value:anchor.event),URLQueryItem(name:"decision",value:String(decision.id))]
          + (around.map { [URLQueryItem(name:"around",value:$0)] } ?? []))
    }
    guard result.owner == decision.owner else { throw CoreReadError.identityChanged }
    let ordered = zip(result.items,result.items.dropFirst()).allSatisfy { a,b in
      a.at < b.at || (a.at == b.at && a.id.utf8.lexicographicallyPrecedes(b.id.utf8))
    }
    guard ordered, result.stream == anchor.stream, result.event == anchor.event, result.focus == (around ?? anchor.event),
          result.related.decisions.contains(decision.id),
          Set(result.items.map(\.id)).count == result.items.count,
          result.items.allSatisfy({ $0.stream == anchor.stream }), result.items.contains(where: { $0.id == result.focus })
    else { throw CoreReadError.badResponse }
    return result
  }
  func decision(for item: CoreNotice) async throws -> CoreDecision {
    guard item.decisionId > 0 else { throw CoreReadError.badResponse }
    let result: CoreDecision = try await request(["api", "decisions", String(item.decisionId)])
    guard result.id == item.decisionId, result.watchId == item.watchId else { throw CoreReadError.badResponse }
    if let owner = item.owner, result.owner != owner { throw CoreReadError.identityChanged }
    return result
  }
}

@MainActor
public final class CoreInbox: ObservableObject {
  public let api: CoreReadClient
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
      coreBaseURL: URL(string: api.baseURLString),
      bearerToken: api.authToken,
      urlSessionConfiguration: api.urlSessionConfiguration
    )
    created.voice.onCancelledOobSSE = { [weak self] dataStr in
      await self?.desk.handleCancelledOobSSE(dataString: dataStr)
    }
    _superAgent = created
    return created
  }
  var loadedSuperAgent: SuperAgentStore? { _superAgent }
  public var coreURLString: String { api.baseURLString }
  public func resetSuperAgentToNormal() {
    if let sa = _superAgent, sa.route != .normal {
      sa.route = .normal
    }
  }
  public init(client: CoreReadClient) { api = client; ledger = LedgerReader(client) }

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
      if let reason = error as? CoreReadError {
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
    if replace, let selected, !next.contains(selected) { clearSelection(CoreReadError.missing.localizedDescription) }
    if next != notices { notices = next }
    if issues != sourceIssues { sourceIssues = issues }
    if listError != nil { listError = nil }
    if hasMore { hasMore = false }
    loaded = true
  }

  func liveFailure(_ error: Error) {
    if let reason = error as? CoreReadError, [.forbidden,.identityChanged,.missing].contains(reason) {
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
      if let failure = error as? CoreReadError, failure == .identityChanged || failure == .forbidden {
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
    guard observed.count <= 1 else { throw CoreReadError.identityChanged }
    if let next = observed.first {
      guard !next.isEmpty, owner == nil || owner == next else { throw CoreReadError.identityChanged }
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
        if page.hasMore && (page.nextCursor == nil || page.nextCursor == next) { throw CoreReadError.badResponse }
        for notice in page.items where seen.insert(notice.id).inserted {
          if hiddenDecisions.contains(notice.decisionId) {
            do {
              let detail = try await api.decision(for: notice)
              guard generation == visibilityGeneration else { return }
              try verifyOwner([detail.owner])
              hiddenDecisions.remove(notice.decisionId)
            } catch CoreReadError.missing { continue }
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
        } else { clearSelection(CoreReadError.missing.localizedDescription) }
      }
    } catch {
      guard generation == visibilityGeneration else { return }
      if let failure = error as? CoreReadError, [.forbidden, .missing, .identityChanged].contains(failure) {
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
      let failure = error as? CoreReadError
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
