import Foundation
import SupaMecAPI

struct NativeBriefingsSnapshot {
  struct Pending {
    let id: String
    let line: NativeAutomationResult.ReadingLine

    init(_ entry: NativeAutomationResult) throws {
      id = entry.id
      // The contract repeats the same union on a pending result and on a published line.
      let note = try entry.note.map { try CoreJSON.decode(NativeAutomationResult.ReadingLine.Note.self, from: CoreJSON.encode($0)) }
      line = .init(sessionId: entry.sessionId, title: nativeResultTitle(entry), text: entry.text, note: note)
    }
  }

  let briefings: [NativeAutomationResult]
  let pending: [Pending]
  let windows: [NativeBriefingWindow]
  let resultsFailed: Bool
  let ledgerFailed: Bool

  init(results: [NativeAutomationResult]?, windows: [NativeBriefingWindow]?) throws {
    let items = results ?? []
    let published = items.filter { $0.kind == .briefing && ($0.session || $0.briefing) }
    briefings = published
    pending = try items.prefix { $0.id != published.first?.id }
      .filter { $0.briefing && $0.kind != .briefing }.map(Pending.init)
    self.windows = windows ?? []
    resultsFailed = results == nil
    ledgerFailed = windows == nil
  }

  @MainActor
  static func load(_ scope: NativeAutomationScope) async throws -> NativeBriefingsSnapshot {
    try scope.check()
    let navigation = scope.context.navigation
    let version = navigation.startBriefingRequest()
    let client = scope.context.client
    async let publications = client.send(CoreAPI.listAutomationResults())
    async let ledger = client.send(CoreAPI.listBriefings())
    let published = try? await publications
    let windows: [NativeBriefingWindow]?
    do {
      windows = try await ledger.windows.map(NativeBriefingWindow.init)
    } catch {
      windows = nil
    }
    try scope.check()
    guard windows?.allSatisfy({ $0.entries.allSatisfy { $0.owner == scope.owner } }) != false else {
      throw CoreError.identityChanged
    }
    let snapshot = try Self(results: published?.items, windows: windows)
    navigation.receiveBriefing(version, at: snapshot.briefings.first?.at ?? snapshot.windows.first?.slot,
                                next: published?.nextBriefingAt)
    return snapshot
  }
}

struct NativeBriefingWindow {
  struct Entry {
    let owner: String
    let title: String
    let project: String
    let streams: [String]
    let obligationID: String?
    let entityKey: String?
    let sourceNames: [String: String]?
    let group: PersonalBriefingsResponse.Window.Item.Group?

    init(_ change: PersonalBriefingsResponse.Window.Item) {
      group = change.group
      let conclusion: String
      let english: String?
      switch change.item {
      case .option1(let item):
        (owner, project, streams, obligationID) = (item.owner, item.project, item.streams, item.id)
        (entityKey, sourceNames, conclusion, english) = (item.entityKey, item.sourceNames, item.conclusion, item.conclusionEn)
      case .option2(let item):
        (owner, project, streams, obligationID) = (item.owner, item.project, item.streams, item.id)
        (entityKey, sourceNames, conclusion, english) = (item.entityKey, item.sourceNames, item.conclusion, item.conclusionEn)
      case .option3(let item):
        (owner, project, streams, obligationID) = (item.owner, item.project, item.streams, item.id)
        (entityKey, sourceNames, conclusion, english) = (item.entityKey, item.sourceNames, item.conclusion, item.conclusionEn)
      }
      title = L10n.isEnglish ? english ?? conclusion : conclusion
    }

    init(_ watch: PersonalDecisionResponse) {
      owner = watch.owner
      title = watch.reason
      project = watch.project
      streams = watch.messageAnchors?.map(\.stream) ?? []
      obligationID = nil
      entityKey = nil
      sourceNames = nil
      group = nil
    }

    var label: String {
      switch group {
      case .added: return sessionText("mac_automation_added")
      case .completed: return sessionText("rtui_done")
      case .escalated: return sessionText("mac_automation_escalated")
      case .undocumented(let value): return value
      case nil: return sessionText("mac_automation_watch")
      }
    }
  }

  let slot: Int
  let since: Int
  let cut: Int
  let timeZone: String
  let entries: [Entry]

  init(_ window: PersonalBriefingsResponse.Window) {
    slot = window.slot
    since = window.since
    cut = window.cut
    timeZone = window.timeZone
    entries = window.items.map(Entry.init) + window.watches.map(Entry.init)
  }

  var interval: String {
    let zone = TimeZone(identifier: timeZone) ?? .current
    return [nativeAutomationStamp(since, zone: zone), nativeAutomationStamp(cut, zone: zone),
            TimeZone(identifier: timeZone) == nil ? zone.identifier : timeZone].joined(separator: " · ")
  }
}

struct NativeBriefingIndex {
  private var streams: [String: String] = [:]
  private var people: [String: Set<String>] = [:]
  private var episodes: [String: String] = [:]

  init(_ sessions: [SessionRecord]) {
    for session in sessions where [.person, .group, .connection].contains(session.kind) {
      for stream in session.streams ?? [] { streams[stream] = session.id }
      for episode in session.episodeIds ?? [] { episodes[episode] = session.id }
      if session.kind == .person {
        for author in session.authors ?? [] { people[author, default: []].insert(session.id) }
      }
    }
  }

  func session(for entry: NativeBriefingWindow.Entry) -> String? {
    let names = (entry.sourceNames ?? [:]).keys.sorted()
    let references = [entry.entityKey].compactMap { $0 } + names
    let channels = entry.streams + references.filter { $0.contains("/conversation/") }
    for channel in channels {
      if let id = streams[channel] { return id }
    }
    if let id = entry.obligationID, let linked = episodes[id] { return linked }
    guard channels.isEmpty else { return nil }
    let contacts = Set(names.filter { $0 != entry.owner }.flatMap { people[$0] ?? [] })
    return contacts.count == 1 ? contacts.first : nil
  }
}
