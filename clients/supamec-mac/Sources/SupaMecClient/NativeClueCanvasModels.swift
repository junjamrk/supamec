import Foundation
import SupaMecAPI
import SwiftUI

/// Production `/api/canvas`-backed Causal Clue Canvas state, cached topological layout,
/// causal line mutations, frame attach/detach/merge, and DAG Harness dispatch (`C5`, `C7`, `C8`, `G1`).
@MainActor
final class NativeClueCanvasModel: ObservableObject {
  static let cardWidth: CGFloat = 236
  static let cardHeight: CGFloat = 148
  static let zoomRange: ClosedRange<CGFloat> = 0.3...2.5

  enum DispatchOutcome: Equatable {
    case dispatched
    case redLineAckRequired
    case failed
  }

  enum SheetTarget: Identifiable {
    case cardDetail(TaskCanvas.Card)
    case connect(fromId: String, preselectedToId: String?)
    case lineDetail(TaskCanvas.Line)
    case mergeFrame(fromFrameId: String)
    case dispatchPlan(cardIds: [String], preselectedAssistantId: String?)

    var id: String {
      switch self {
      case .cardDetail(let c): return "card:" + c.id
      case .connect(let f, let t): return "connect:\(f):\(t ?? "")"
      case .lineDetail(let l): return "line:\(l.from):\(l.to):\(l.kind.rawValue)"
      case .mergeFrame(let f): return "merge:" + f
      case .dispatchPlan(let ids, _): return "dispatch:" + ids.joined(separator: ",")
      }
    }
  }

  struct FrameLayout: Identifiable, Equatable {
    let id: String
    let title: String
    let cardIds: [String]
    let rect: CGRect
    let paletteIndex: Int
  }

  struct LayoutSnapshot {
    let origins: [String: CGPoint]
    let frames: [FrameLayout]
    let visibleCards: [TaskCanvas.Card]
    let visibleLines: [TaskCanvas.Line]
    let incidentLinesByCard: [String: [TaskCanvas.Line]]
    let worldSize: CGSize
  }

  private struct LayoutCacheKey: Equatable {
    let version: String
    let sourceFilter: String
    let projectFilter: String
    let personFilter: String
    let readinessFilter: String
    let needsOwnerOnly: Bool
    let pins: [String: CGPoint]
  }

  @Published private(set) var canvas: TaskCanvas?
  @Published private(set) var pausedBecauseByCard: [String: [String]] = [:]
  @Published private(set) var frameIdByCard: [String: String] = [:]
  @Published private(set) var loading = false
  @Published var errorMessage: String?
  @Published var toastMessage: String?

  @Published var sourceFilter = ""
  @Published var projectFilter = ""
  @Published var personFilter = ""
  @Published var readinessFilter = ""
  @Published var needsOwnerOnly = false

  @Published var selectedCardIds: Set<String> = []
  @Published var pins: [String: CGPoint] = [:]
  @Published var zoom: CGFloat = 1.0
  @Published var sheet: SheetTarget?
  @Published private(set) var mutating = false

  private let pinsDefaultsPrefix = "supamec.mac.clueCanvas.pins."
  private var ownerKey = "local"
  private var client: CoreClient?
  private var unsavedPins = 0
  private var savingPins: Task<Void, Never>?
  private var cachedLayout: (key: LayoutCacheKey, snapshot: LayoutSnapshot)?

  static func decodeCanvasPayload(_ raw: JSONValue) throws -> (
    board: TaskCanvas,
    pausedByCard: [String: [String]],
    frameByCard: [String: String]
  ) {
    let board = try raw.decode(as: TaskCanvas.self)
    var paused: [String: [String]] = [:]
    var frames: [String: String] = [:]
    if case .array(let cards) = raw["cards"] {
      for item in cards {
        guard let id = item["id"]?.stringValue else { continue }
        if case .array(let reasons) = item["pausedBecause"] {
          let list = reasons.compactMap(\.stringValue).filter { !$0.isEmpty }
          if !list.isEmpty { paused[id] = list }
        }
        if let fid = item["frameId"]?.stringValue, !fid.isEmpty {
          frames[id] = fid
        }
      }
    }
    return (board, paused, frames)
  }

  func load(using client: CoreClient, owner: String = "local") async {
    let shown = ownerKey == owner ? canvas?.version : nil
    ownerKey = owner
    self.client = client
    loading = true
    errorMessage = nil
    defer { loading = false }
    do {
      let raw = try await client.send(CoreRequest<JSONValue>(method: .get, path: ["api", "canvas"]))
      let decoded = try Self.decodeCanvasPayload(raw)
      // The owner changed the canvas while this was on its way, and has already been shown the result.
      guard !Task.isCancelled, !mutating, shown == nil || canvas?.version == shown else { return }
      applyDecodedCanvas(decoded)
      adoptPins(decoded.board)
      let valid = Set(decoded.board.cards.filter { $0.readiness == .ready || $0.readiness == .waiting }.map(\.id))
      selectedCardIds = selectedCardIds.intersection(valid)
    } catch {
      guard !Task.isCancelled else { return }
      errorMessage = error.localizedDescription
    }
  }

  private func applyDecodedCanvas(_ decoded: (board: TaskCanvas, pausedByCard: [String: [String]], frameByCard: [String: String])) {
    canvas = decoded.board
    pausedBecauseByCard = decoded.pausedByCard
    frameIdByCard = decoded.frameByCard
  }

  func clampZoom(_ value: CGFloat) -> CGFloat {
    min(Self.zoomRange.upperBound, max(Self.zoomRange.lowerBound, (value * 100).rounded() / 100))
  }

  func savePin(_ point: CGPoint, for cardId: String) {
    let placed = CGPoint(x: max(16, point.x), y: max(16, point.y))
    pins[cardId] = placed
    persistPins([cardId: placed])
  }

  func resetLayout() {
    pins.removeAll()
    zoom = 1.0
    persistPins([:], reset: true)
  }

  /// Card positions live in Core, so the web client and a reinstall draw the same canvas. A layout an earlier
  /// version kept in this Mac's preferences moves there once.
  private func adoptPins(_ board: TaskCanvas) {
    guard unsavedPins == 0 else { return }
    pins = board.positions.mapValues { CGPoint(x: $0.x, y: $0.y) }
    let key = pinsDefaultsPrefix + ownerKey
    guard let local = UserDefaults.standard.dictionary(forKey: key) as? [String: [Double]] else { return }
    UserDefaults.standard.removeObject(forKey: key)
    let earlier = local.filter { $0.value.count == 2 }.mapValues { CGPoint(x: $0[0], y: $0[1]) }
    if pins.isEmpty, !earlier.isEmpty {
      pins = earlier
      persistPins(earlier)
    }
  }

  private func persistPins(_ changed: [String: CGPoint], reset: Bool = false) {
    guard let client else { return }
    let body = ArrangeTaskCanvasBody(
      positions: changed.mapValues { .init(x: Double($0.x), y: Double($0.y)) }, reset: reset ? true : nil
    )
    unsavedPins += 1
    let earlier = savingPins
    savingPins = Task { [weak self] in
      await earlier?.value
      do { _ = try await client.send(CoreAPI.arrangeTaskCanvas(body)) }
      catch { self?.errorMessage = error.localizedDescription }
      self?.unsavedPins -= 1
    }
  }

  /// Waits until every move made so far has reached Core.
  func pinsSaved() async { await savingPins?.value }

  func personName(for card: TaskCanvas.Card) -> String {
    if let name = card.person?.name, !name.isEmpty { return name }
    return sessionText("none")
  }

  /// Active conflict lines touching `cardId` where neither endpoint is `.done`.
  func activeConflictLines(for cardId: String, in board: TaskCanvas) -> [TaskCanvas.Line] {
    let doneIds = Set(board.cards.filter { $0.state == .done || $0.readiness == .done }.map(\.id))
    guard !doneIds.contains(cardId) else { return [] }
    return board.lines.filter { line in
      line.kind == .conflict && (line.from == cardId || line.to == cardId) &&
        !doneIds.contains(line.from) && !doneIds.contains(line.to)
    }
  }

  /// Human-readable non-wait hold reasons (`pausedBecause` conflict & unverified holds).
  func nonWaitHoldReasons(for card: TaskCanvas.Card, in board: TaskCanvas) -> [String] {
    let waitTitles = Set(card.waitingFor.compactMap { id in board.cards.first(where: { $0.id == id })?.title })
    let serverReasons = (pausedBecauseByCard[card.id] ?? []).filter { reason in
      !waitTitles.contains(where: { title in reason.contains("「\(title)」未完成") })
    }
    if !serverReasons.isEmpty { return serverReasons }
    var fallback: [String] = []
    for line in activeConflictLines(for: card.id, in: board) {
      let peerId = line.from == card.id ? line.to : line.from
      let peerTitle = board.cards.first(where: { $0.id == peerId })?.title ?? peerId
      fallback.append(peerTitle)
    }
    if card.unverifiedWait {
      fallback.append(sessionText("executionUnverified"))
    }
    return fallback
  }

  func visibleCards(in board: TaskCanvas) -> [TaskCanvas.Card] {
    board.cards.filter { card in
      if !sourceFilter.isEmpty && card.source != sourceFilter { return false }
      if !projectFilter.isEmpty && card.project != projectFilter { return false }
      if !personFilter.isEmpty && personName(for: card) != personFilter { return false }
      if !readinessFilter.isEmpty {
        switch readinessFilter {
        case "ready": if card.readiness != .ready { return false }
        case "waiting": if card.readiness != .waiting { return false }
        case "moved": if card.scheduleChanges.isEmpty { return false }
        case "done": if card.state != .done { return false }
        default: break
        }
      }
      if needsOwnerOnly && !board.needsOwner.contains(card.id) { return false }
      return true
    }
  }

  func topologicalSort(_ ids: [String], lines: [TaskCanvas.Line]) -> [String] {
    let set = Set(ids)
    var indegree = Dictionary(uniqueKeysWithValues: ids.map { ($0, 0) })
    var outgoing = Dictionary(uniqueKeysWithValues: ids.map { ($0, [String]()) })
    for line in lines where (line.kind == .wait || line.kind == .order) && set.contains(line.from) && set.contains(line.to) {
      if outgoing[line.from]?.contains(line.to) == false {
        outgoing[line.from, default: []].append(line.to)
        indegree[line.to, default: 0] += 1
      }
    }
    var queue = ids.filter { (indegree[$0] ?? 0) == 0 }
    var ordered: [String] = []
    var head = 0
    while head < queue.count {
      let cur = queue[head]
      head += 1
      ordered.append(cur)
      for next in outgoing[cur] ?? [] {
        indegree[next, default: 1] -= 1
        if indegree[next] == 0 { queue.append(next) }
      }
    }
    let orderedSet = Set(ordered)
    for id in ids where !orderedSet.contains(id) { ordered.append(id) }
    return ordered
  }

  func layout(for board: TaskCanvas) -> LayoutSnapshot {
    let key = LayoutCacheKey(
      version: board.version,
      sourceFilter: sourceFilter,
      projectFilter: projectFilter,
      personFilter: personFilter,
      readinessFilter: readinessFilter,
      needsOwnerOnly: needsOwnerOnly,
      pins: pins
    )
    if let cached = cachedLayout, cached.key == key {
      return cached.snapshot
    }

    let visible = visibleCards(in: board)
    let visibleSet = Set(visible.map(\.id))
    var origins: [String: CGPoint] = [:]
    var cursorX: CGFloat = 36
    let startY: CGFloat = 56
    let stepX = Self.cardWidth + 56
    let stepY = Self.cardHeight + 34

    var framedSet = Set<String>()
    for frame in board.frames {
      let members = topologicalSort(frame.cards.filter { visibleSet.contains($0) }, lines: board.lines)
      guard !members.isEmpty else { continue }
      let memberSet = Set(members)
      framedSet.formUnion(memberSet)

      let frameWaitOrderLines = board.lines.filter {
        ($0.kind == .wait || $0.kind == .order) && memberSet.contains($0.from) && memberSet.contains($0.to)
      }
      var depth = Dictionary(uniqueKeysWithValues: members.map { ($0, 0) })
      for id in members {
        let baseDepth = depth[id] ?? 0
        for line in frameWaitOrderLines where line.from == id {
          depth[line.to] = max(depth[line.to] ?? 0, baseDepth + 1)
        }
      }
      var rowsAtCol: [Int: Int] = [:]
      var maxCol = 0
      for id in members {
        let col = min(4, depth[id] ?? 0)
        let row = rowsAtCol[col] ?? 0
        rowsAtCol[col] = row + 1
        maxCol = max(maxCol, col)
        origins[id] = pins[id] ?? CGPoint(x: cursorX + 24 + CGFloat(col) * stepX, y: startY + 38 + CGFloat(row) * stepY)
      }
      cursorX += CGFloat(maxCol + 1) * stepX + 84
    }

    let loose = topologicalSort(visible.map(\.id).filter { !framedSet.contains($0) }, lines: board.lines)
    for (idx, id) in loose.enumerated() {
      let col = idx % 3
      let row = idx / 3
      origins[id] = pins[id] ?? CGPoint(x: cursorX + CGFloat(col) * stepX, y: startY + 38 + CGFloat(row) * stepY)
    }

    var frameLayouts: [FrameLayout] = []
    for (idx, frame) in board.frames.enumerated() {
      let activeIds = frame.cards.filter { origins[$0] != nil }
      guard !activeIds.isEmpty else { continue }
      var minX = CGFloat.greatestFiniteMagnitude
      var minY = CGFloat.greatestFiniteMagnitude
      var maxX: CGFloat = 0
      var maxY: CGFloat = 0
      for id in activeIds {
        guard let pt = origins[id] else { continue }
        minX = min(minX, pt.x)
        minY = min(minY, pt.y)
        maxX = max(maxX, pt.x + Self.cardWidth)
        maxY = max(maxY, pt.y + Self.cardHeight)
      }
      let rect = CGRect(x: minX - 20, y: minY - 40, width: (maxX - minX) + 40, height: (maxY - minY) + 58)
      frameLayouts.append(FrameLayout(id: frame.id, title: frame.title, cardIds: activeIds, rect: rect, paletteIndex: idx % 3))
    }

    let visibleLines = board.lines.filter { origins[$0.from] != nil && origins[$0.to] != nil }
    var incident: [String: [TaskCanvas.Line]] = [:]
    for line in visibleLines {
      incident[line.from, default: []].append(line)
      if line.to != line.from {
        incident[line.to, default: []].append(line)
      }
    }

    var maxW: CGFloat = 1040
    var maxH: CGFloat = 620
    for pt in origins.values {
      maxW = max(maxW, pt.x + Self.cardWidth + 80)
      maxH = max(maxH, pt.y + Self.cardHeight + 120)
    }
    for f in frameLayouts {
      maxW = max(maxW, f.rect.maxX + 60)
      maxH = max(maxH, f.rect.maxY + 110)
    }

    let snap = LayoutSnapshot(
      origins: origins,
      frames: frameLayouts,
      visibleCards: visible,
      visibleLines: visibleLines,
      incidentLinesByCard: incident,
      worldSize: CGSize(width: maxW, height: maxH)
    )
    cachedLayout = (key, snap)
    return snap
  }

  func computeLayout(for board: TaskCanvas) -> (origins: [String: CGPoint], frames: [FrameLayout], worldSize: CGSize) {
    let snap = layout(for: board)
    return (snap.origins, snap.frames, snap.worldSize)
  }

  func mutate(_ actionPayload: [String: JSONValue], toast: String? = nil, using client: CoreClient) async {
    guard let board = canvas, !mutating else { return }
    mutating = true
    errorMessage = nil
    defer { mutating = false }
    var body = actionPayload
    body["baseVersion"] = .string(board.version)
    body["requestId"] = .string(UUID().uuidString.lowercased())

    do {
      let response = try await client.send(CoreRequest<JSONValue>(
        method: .post, path: ["api", "canvas", "actions"], body: JSONValue.object(body)
      ))
      if let decoded = try? Self.decodeCanvasPayload(response) {
        applyDecodedCanvas(decoded)
      } else {
        let fresh = try await client.send(CoreRequest<JSONValue>(method: .get, path: ["api", "canvas"]))
        applyDecodedCanvas(try Self.decodeCanvasPayload(fresh))
      }
      sheet = nil
      if let toast { showToast(toast) }
    } catch {
      errorMessage = error.localizedDescription
    }
  }

  static func isRedLineDispatchError(_ error: Error) -> Bool {
    guard case CoreError.server(let status, let message, _) = error, status == 409 else {
      return false
    }
    let lower = message.lowercased()
    let cues = ["敏感", "承诺", "金额", "红线", "red line", "red_line", "sensitive", "commitment"]
    return cues.contains { lower.contains($0) }
  }

  @discardableResult
  func dispatchCards(
    _ cardIds: [String],
    assistantId: String,
    acknowledgedRedLines: Bool,
    using client: CoreClient,
    onOpenSession: (String) -> Void
  ) async -> DispatchOutcome {
    guard let board = canvas, !mutating, !cardIds.isEmpty, !assistantId.isEmpty else { return .failed }
    mutating = true
    errorMessage = nil
    defer { mutating = false }
    let ordered = topologicalSort(cardIds, lines: board.lines)
    do {
      let body = DispatchTaskCanvasBody(
        requestId: UUID().uuidString.lowercased(),
        baseVersion: board.version,
        cards: ordered.map(DispatchTaskCanvasBody.Card.string),
        assistantId: assistantId,
        acknowledgedRedLines: acknowledgedRedLines
      )
      let response = try await client.send(CoreAPI.dispatchTaskCanvas(body), timeout: 90, serverMessages: true)
      selectedCardIds.removeAll()
      sheet = nil
      if let fresh = try? await client.send(CoreRequest<JSONValue>(method: .get, path: ["api", "canvas"])),
         let decoded = try? Self.decodeCanvasPayload(fresh) {
        applyDecodedCanvas(decoded)
      }
      if let firstSession = response.tasks.first?.sessionId, !firstSession.isEmpty {
        onOpenSession(firstSession)
      }
      return .dispatched
    } catch {
      errorMessage = error.localizedDescription
      return Self.isRedLineDispatchError(error) ? .redLineAckRequired : .failed
    }
  }

  private func showToast(_ text: String) {
    toastMessage = text
    Task { @MainActor in
      try? await Task.sleep(for: .seconds(3))
      if toastMessage == text { toastMessage = nil }
    }
  }
}

/// Visible `"因「前件」未完成而暂缓"` & conflict/unverified hold banner with 1-click remove line (`C5`, `C6`),
/// usable in both Conversation rooms and Desk detail views.
@MainActor
struct NativeGatedHoldBannerView: View {
  let targetObligationIds: [String]
  let client: CoreClient
  /// Finishing the earlier matter releases this one, so the banner reloads when Core reports a change.
  var changes = 0
  let onChanged: () async -> Void

  private struct ReloadKey: Equatable {
    let ids: [String]
    let changes: Int
  }

  @State private var board: TaskCanvas?
  @State private var pausedByCard: [String: [String]] = [:]
  @State private var unlinking = false
  @State private var errorMessage: String?

  private struct HoldItem: Identifiable {
    let id: String
    let message: String
    let unlinkSpec: (from: String, to: String, kind: String)?
  }

  var body: some View {
    let items = holdItems
    if !items.isEmpty || errorMessage != nil {
      VStack(alignment: .leading, spacing: 6) {
        ForEach(items) { item in
          HStack(spacing: 10) {
            Image(systemName: "pause.circle.fill").foregroundStyle(Color(rgb: 0xe04f33))
            Text(verbatim: item.message)
              .font(Theme.font(12.5, .bold))
              .foregroundStyle(Theme.ink)
            Spacer(minLength: 6)
            if let spec = item.unlinkSpec {
              Button(sessionText("clue_remove_line")) {
                Task { await unlink(from: spec.from, to: spec.to, kind: spec.kind) }
              }
              .buttonStyle(.bordered)
              .controlSize(.small)
              .disabled(unlinking)
            }
          }
          .padding(.horizontal, 12)
          .padding(.vertical, 8)
          .background(Color(rgb: 0xe04f33).opacity(0.14), in: RoundedRectangle(cornerRadius: 11))
          .overlay(RoundedRectangle(cornerRadius: 11).stroke(Color(rgb: 0xe04f33), lineWidth: 1.2))
        }
        if let errorMessage {
          NativeMarketFailure(message: errorMessage)
        }
      }
      .task(id: ReloadKey(ids: targetObligationIds, changes: changes)) { await reload() }
    } else {
      Color.clear.frame(height: 0)
        .task(id: ReloadKey(ids: targetObligationIds, changes: changes)) { await reload() }
    }
  }

  private var holdItems: [HoldItem] {
    guard let board else { return [] }
    let targetSet = Set(targetObligationIds)
    let doneIds = Set(board.cards.filter { $0.state == .done || $0.readiness == .done }.map(\.id))
    var list: [HoldItem] = []

    for card in board.cards where targetSet.contains(card.id) && !doneIds.contains(card.id) {
      let waitTitles = Set(card.waitingFor.compactMap { id in board.cards.first(where: { $0.id == id })?.title })
      for fromId in card.waitingFor {
        let title = board.cards.first(where: { $0.id == fromId })?.title ?? sessionText("macDeskPrerequisite")
        list.append(HoldItem(
          id: "wait:\(fromId)->\(card.id)",
          message: sessionText("clue_hold_banner", ["title": title]),
          unlinkSpec: (fromId, card.id, "wait")
        ))
      }

      var handledConflicts = Set<String>()
      for line in board.lines where line.kind == .conflict && (line.from == card.id || line.to == card.id) {
        guard !doneIds.contains(line.from), !doneIds.contains(line.to) else { continue }
        let peerId = line.from == card.id ? line.to : line.from
        let peerTitle = board.cards.first(where: { $0.id == peerId })?.title ?? peerId
        handledConflicts.insert(peerTitle)
        list.append(HoldItem(
          id: "conflict:\(line.from)<->\(line.to):\(card.id)",
          message: sessionText("clue_hold_conflict", ["reason": peerTitle]),
          unlinkSpec: (line.from, line.to, "conflict")
        ))
      }

      for reason in pausedByCard[card.id] ?? [] {
        let coveredByWait = waitTitles.contains { reason.contains("「\($0)」未完成") }
        let coveredByConflict = handledConflicts.contains { reason.contains("「\($0)」冲突") }
        if !coveredByWait && !coveredByConflict {
          list.append(HoldItem(
            id: "paused:\(card.id):\(reason)",
            message: sessionText("clue_hold_conflict", ["reason": reason]),
            unlinkSpec: nil
          ))
        }
      }

      if card.unverifiedWait && (pausedByCard[card.id] ?? []).isEmpty {
        list.append(HoldItem(
          id: "unverified:\(card.id)",
          message: sessionText("clue_hold_conflict", ["reason": sessionText("executionUnverified")]),
          unlinkSpec: nil
        ))
      }
    }
    return list
  }

  private func reload() async {
    guard !targetObligationIds.isEmpty else {
      board = nil
      pausedByCard = [:]
      return
    }
    if let raw = try? await client.send(CoreRequest<JSONValue>(method: .get, path: ["api", "canvas"])),
       let decoded = try? NativeClueCanvasModel.decodeCanvasPayload(raw) {
      board = decoded.board
      pausedByCard = decoded.pausedByCard
    }
  }

  private func unlink(from: String, to: String, kind: String) async {
    guard let ver = board?.version, !unlinking else { return }
    unlinking = true
    defer { unlinking = false }
    let payload: JSONValue = .object([
      "action": .string("unlink"),
      "from": .string(from),
      "to": .string(to),
      "kind": .string(kind),
      "baseVersion": .string(ver),
      "requestId": .string(UUID().uuidString.lowercased()),
    ])
    do {
      _ = try await client.send(
        CoreRequest<JSONValue>(method: .post, path: ["api", "canvas", "actions"], body: payload),
        serverMessages: true
      )
      errorMessage = nil
      await reload()
      await onChanged()
    } catch {
      errorMessage = error.localizedDescription
    }
  }
}
