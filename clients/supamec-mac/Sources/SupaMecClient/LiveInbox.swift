import Foundation

public struct PersonalReceiptLink: Equatable {
  public let id: String
  public let decisionID: Int

  public init?(id: String, decisionID: Int) {
    guard decisionID > 0, id.hasPrefix("notice/"), id.utf8.count == 71,
          id.dropFirst(7).utf8.allSatisfy({ (48...57).contains($0) || (97...102).contains($0) }) else { return nil }
    self.id = id
    self.decisionID = decisionID
  }
}

struct InboxEventParser {
  private var line: [UInt8] = []
  private var frameSize = 0
  private var event = ""
  private var hasData = false

  mutating func consume(_ byte: UInt8) throws -> Bool? {
    frameSize += 1
    guard frameSize <= 4096 else { throw CoreReadError.badResponse }
    guard byte == 10 else { line.append(byte); return nil }
    if line.last == 13 { line.removeLast() }
    defer { line.removeAll(keepingCapacity: true) }
    if line.isEmpty {
      defer { frameSize = 0; event = ""; hasData = false }
      guard hasData else { return nil }
      switch event {
      case "ready": return true
      case "inbox.changed": return false
      default: return nil
      }
    }
    let field = String(decoding: line, as: UTF8.self)
    if field.hasPrefix("event:") { event = String(field.dropFirst(6)).trimmingCharacters(in: .whitespaces) }
    if field.hasPrefix("data:") { hasData = true }
    return nil
  }
}

@MainActor
final class LiveInbox {
  private enum BannerFailure: Error { case retry }
  private weak var inbox: CoreInbox?
  private let api: CoreReadClient
  private let defaults: UserDefaults
  private let onReceipt: @MainActor (PersonalReceiptLink) async throws -> Void
  private let checkpoint = "v2.lastReceipt"
  private var listener: Task<Void, Never>?
  private var worker: Task<Void, Never>?
  private var retry: Task<Void, Never>?
  private var pending = false
  private var full = false
  private var stopped = false
  private var connected = false

  init(inbox: CoreInbox, defaults: UserDefaults, onReceipt: @escaping @MainActor (PersonalReceiptLink) async throws -> Void) {
    self.inbox = inbox
    api = inbox.api
    self.defaults = defaults
    self.onReceipt = onReceipt
  }

  func start() {
    guard listener == nil else { return }
    listener = Task {
      var delay: UInt64 = 1
      while !Task.isCancelled {
        let started = ContinuousClock.now
        do {
          try await api.listenForReceipts { [weak self] initial in
            self?.connected = true
            self?.schedule(full: initial)
          }
        } catch {
          guard !Task.isCancelled else { break }
          connected = false
          inbox?.liveFailure(error)
        }
        if started.duration(to: .now) > .seconds(30) { delay = 1 }
        try? await Task.sleep(nanoseconds: delay * 1_000_000_000)
        delay = min(30, delay * 2)
      }
    }
  }

  func stop() {
    stopped = true
    listener?.cancel()
    worker?.cancel()
    retry?.cancel()
    listener = nil
    worker = nil
    retry = nil
  }

  func refresh() async {
    schedule(full: true)
    await worker?.value
  }

  private func schedule(full requested: Bool) {
    guard !stopped else { return }
    pending = true
    full = full || requested
    guard worker == nil else { return }
    worker = Task {
      defer { worker = nil }
      while pending && !Task.isCancelled {
        let snapshot = full
        pending = false
        full = false
        do {
          try await reconcile(full: snapshot)
          if connected { inbox?.setLiveOffline(false) }
          retry?.cancel()
          retry = nil
        } catch {
          guard !Task.isCancelled else { return }
          if !(error is BannerFailure) { inbox?.liveFailure(error) }
          if retry == nil {
            retry = Task {
              try? await Task.sleep(nanoseconds: 5_000_000_000)
              guard !Task.isCancelled else { return }
              retry = nil
              schedule(full: true)
            }
          }
        }
      }
    }
  }

  private func pages(after start: String?) async throws -> (rows: [CoreNotice], issues: [SourceIssue]) {
    var rows: [CoreNotice] = []
    var seen = Set<String>()
    var cursor = start
    while true {
      try Task.checkCancellation()
      let page = try await api.notifications(after: cursor)
      for item in page.items {
        guard item.owner?.isEmpty == false, PersonalReceiptLink(id:item.id,decisionID:item.decisionId) != nil,
              item.id != start, seen.insert(item.id).inserted else { throw CoreReadError.badResponse }
        rows.append(item)
      }
      if !page.hasMore { return (rows,page.sourceIssues ?? []) }
      guard let next = page.nextCursor, next == page.items.last?.id, next != cursor else { throw CoreReadError.badResponse }
      cursor = next
    }
  }

  private func reconcile(full: Bool) async throws {
    guard let inbox else { return }
    let visibility = inbox.receiptVisibility
    // Missing means a first installation. An empty string means a previously observed empty inbox.
    let saved = defaults.string(forKey: checkpoint)
    let cursor = saved.flatMap { $0.isEmpty ? nil : $0 }
    var baseline = saved == nil
    let delta: (rows: [CoreNotice], issues: [SourceIssue])
    do { delta = try await pages(after: cursor) }
    catch CoreReadError.badStatus(400) where cursor != nil {
      baseline = true
      delta = try await pages(after: nil)
    }
    let replace = full || !inbox.loaded || inbox.selected != nil || cursor == nil || baseline
    let snapshot = replace && cursor != nil && !baseline ? try await pages(after: nil) : delta
    try Task.checkCancellation()
    guard visibility == inbox.receiptVisibility else {
      schedule(full: true)
      return
    }
    try inbox.applyLive(snapshot.rows, issues:snapshot.issues, replace:replace)
    let visible = Set(snapshot.rows.map(\.id))
    if !baseline {
      for item in delta.rows where visible.contains(item.id) {
        try Task.checkCancellation()
        if let link = PersonalReceiptLink(id:item.id,decisionID:item.decisionId) {
          do { try await onReceipt(link) } catch { throw BannerFailure.retry }
        }
        try Task.checkCancellation()
        defaults.set(item.id, forKey:checkpoint)
      }
    }
    defaults.set(delta.rows.last?.id ?? (baseline ? "" : (saved ?? "")), forKey:checkpoint)
  }
}
