import Foundation
import SupaMecAPI

/// The desk view model, built from the same Core reads as the web (clients/supamec-web/public/data/desk-model.js):
/// ledger obligations, with pending chat requests from one person in one conversation grouped into one task.
/// Every label is resolved in the current language; DeskStore projects again when the language changes.
enum DeskProjection {
  private static let hour: Double = 3600

  static func parseISO(_ raw: String?) -> Date? {
    guard let raw else { return nil }
    let f = ISO8601DateFormatter()
    f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    if let d = f.date(from: raw) { return d }
    let plain = ISO8601DateFormatter()
    plain.formatOptions = [.withInternetDateTime]
    return plain.date(from: raw)
  }

  /// toLocaleString with numeric month and day, 24-hour time, as the web's shortTime.
  static func shortTime(_ date: Date) -> String {
    let f = DateFormatter()
    f.locale = Locale(identifier: "en_US_POSIX")
    f.dateFormat = L10n.isEnglish ? "M/d, HH:mm" : "M/d HH:mm"
    return f.string(from: date)
  }

  static func isValidRef(_ raw: String, kind: String? = nil) -> Bool {
    let parts = raw.split(separator: "/", omittingEmptySubsequences: false)
    guard parts.count == 4, parts[0].hasPrefix("ref:"), parts[0].count > 4, !parts[1].isEmpty, !parts[3].isEmpty else {
      return false
    }
    if parts.contains(where: { $0.contains(where: { $0.isWhitespace }) }) { return false }
    let refKind = String(parts[2])
    if let kind { return refKind == kind }
    return ["conversation", "message", "participant", "entity"].contains(refKind)
  }

  // A tie keeps the order returned by the ledger, as on the web (desk-model.js rankPending).
  static func rankPending(_ list: [DeskEpisode], mode: DeskSortMode) -> [DeskEpisode] {
    func weight(_ item: DeskEpisode) -> Int {
      if item.mergedCount > 1 { return 0 }
      if mode == .quick { return item.room != nil || item.systemOfRecord == "chat" ? 1 : 2 }
      return item.knowledge != nil ? 1 : 2
    }
    func before(_ a: DeskEpisode, _ b: DeskEpisode) -> Bool? {
      if (a.staleReason != nil) != (b.staleReason != nil) { return a.staleReason != nil }
      if mode == .deadline { return a.ageHours == b.ageHours ? nil : a.ageHours > b.ageHours }
      if (a.job?.status == .done) != (b.job?.status == .done) { return a.job?.status == .done }
      return weight(a) == weight(b) ? nil : weight(a) < weight(b)
    }
    return list.enumerated().sorted { lhs, rhs in
      before(lhs.element, rhs.element) ?? (lhs.offset < rhs.offset)
    }.map(\.element)
  }

  struct Snapshot {
    let episodes: [DeskEpisode]
    let edges: [DeskEdge]
    let mergedSaved: Int
  }

  static func build(
    page: LedgerPage,
    knowledgeById: [String: DeskKnowledgeSummary],
    noticeKnowledgeByObligation: [String: String],
    overlay: DeskOverlay,
    runs: [HarnessRun],
    harnessSessions: [HarnessSession],
    rooms: [SessionRecord],
    clues: [ClueSummary],
    now: Date = Date()
  ) -> Snapshot {
    let index = RoomIndex(rooms)
    let episodes = cluster(page).map { group in
      episode(group, now: now, overlay: overlay, room: index.room(for: group.items[0]),
              knowledge: noticeKnowledgeByObligation[group.items[0].id].flatMap { knowledgeById[$0] },
              runs: runs, harnessSessions: harnessSessions)
    }
    let pendingSet = episodes.filter { $0.coreBucket == .pendingMe }.count
    return Snapshot(episodes: episodes, edges: edges(episodes, clues: clues),
                    mergedSaved: max(0, page.pending_me.count - pendingSet))
  }

  // MARK: - Grouping

  private struct Group {
    let bucket: DeskCoreBucket
    let person: String
    var items: [LedgerItem]
  }

  private static func refKind(_ ref: String) -> String? {
    let parts = ref.split(separator: "/", omittingEmptySubsequences: false)
    guard parts.count == 4, parts[0].hasPrefix("ref:"), parts[0].count > 4, !parts[1].isEmpty, !parts[3].isEmpty,
          !parts[2].isEmpty, parts[2].allSatisfy({ ("a"..."z").contains($0) }) else { return nil }
    return String(parts[2])
  }

  private static func sourceTitle(_ item: LedgerItem) -> String? {
    guard let title = item.sourceTitle?.text(L10n.isEnglish), !title.isEmpty else { return nil }
    return title
  }

  private static func source(_ item: LedgerItem) -> String { sourceTitle(item) ?? item.systemOfRecord }

  static func conclusion(_ item: LedgerItem) -> String {
    if L10n.isEnglish, let en = item.conclusionEn, !en.isEmpty { return en }
    return item.conclusion
  }

  /// The counterpart's display name from the private ledger fields, never invented.
  private static func person(_ item: LedgerItem) -> String {
    if let name = item.counterparty?.name, !name.isEmpty { return name }
    if let waiting = item.waitingFor, !waiting.isEmpty { return waiting }
    let names = (item.sourceNames ?? [:]).sorted { $0.key < $1.key }
    if let participant = names.first(where: { refKind($0.key) == "participant" && $0.key != item.owner }) {
      return participant.value
    }
    if let conversation = names.first(where: { refKind($0.key) == "conversation" }) { return conversation.value }
    if let title = sourceTitle(item) { return title }
    return item.systemOfRecord.isEmpty ? sessionText("desk_collaborator") : item.systemOfRecord
  }

  private static func cluster(_ page: LedgerPage) -> [Group] {
    let buckets: [(DeskCoreBucket, [LedgerItem])] = [
      (.pendingMe, page.pending_me), (.waitingOther, page.waiting_other), (.snoozed, page.snoozed ?? []),
      (.doneToday, page.done_today), (.life, page.life),
    ]
    var order: [String] = []
    var groups: [String: Group] = [:]
    for (bucket, items) in buckets {
      for item in items {
        let participants = (item.sourceNames ?? [:]).keys.filter { refKind($0) == "participant" && $0 != item.owner }
        let participant = item.counterparty.map(\.ref).flatMap { $0.isEmpty ? nil : $0 }
          ?? (participants.count == 1 ? participants.first : nil)
        let key: String
        if bucket == .pendingMe, item.systemOfRecord == "chat", let streams = item.streams, streams.count == 1,
           let participant {
          key = [item.owner ?? "", item.project ?? "", participant, streams[0]].joined(separator: "\u{0}")
        } else {
          key = "single:" + item.id
        }
        if groups[key] == nil {
          order.append(key)
          groups[key] = Group(bucket: bucket, person: person(item), items: [])
        }
        groups[key]?.items.append(item)
      }
    }
    return order.compactMap { groups[$0] }
  }

  // MARK: - Episode

  private struct RoomIndex {
    var streams: [String: SessionRecord] = [:]
    var people: [String: SessionRecord] = [:]
    var episodes: [String: SessionRecord] = [:]

    init(_ rooms: [SessionRecord]) {
      for room in rooms {
        if room.kind == .person { for author in room.authors ?? [] { people[author] = room } }
        guard [.person, .group, .connection].contains(room.kind) else { continue }
        for stream in room.streams ?? [] { streams[stream] = room }
        for id in room.episodeIds ?? [] { episodes[id] = room }
      }
    }

    /// web data/session-model.js sessionFor
    func room(for item: LedgerItem) -> SessionRecord? {
      let refs = (item.sourceNames ?? [:]).keys.sorted()
      let channels = (item.streams ?? []) + ([item.entityKey].compactMap { $0 } + refs).filter { $0.contains("/conversation/") }
      for ref in channels { if let room = streams[ref] { return room } }
      let linked = episodes[item.id]
      if linked != nil || !channels.isEmpty { return linked }
      let found = Set(refs.filter { $0 != item.owner }.compactMap { people[$0]?.id })
      guard found.count == 1, let id = found.first else { return nil }
      return people.values.first { $0.id == id }
    }
  }

  private static func startedAt(_ item: LedgerItem, _ now: Date) -> Date {
    parseISO(item.pendingSince ?? item.history.first?.occurredAt) ?? now
  }

  private static func ageHours(_ item: LedgerItem, _ now: Date) -> Int {
    max(1, Int((now.timeIntervalSince(startedAt(item, now)) / hour).rounded()))
  }

  private static func evidence(_ entry: LedgerItem.Entry?) -> (observation: String?, message: String?, number: String?) {
    let ev = entry?.evidence?.first { ["observation", "event", "reply"].contains($0.kind) } ?? entry?.evidence?.first
    let observation = ev?.kind == "observation" ? ev?.ref : nil
    let number = observation.flatMap { ref -> String? in
      let prefix = "observation/private/"
      guard ref.hasPrefix(prefix) else { return nil }
      let digits = String(ref.dropFirst(prefix.count))
      return !digits.isEmpty && digits.first != "0" && digits.allSatisfy(\.isNumber) ? digits : nil
    }
    let message = ev.flatMap { $0.kind == "event" || $0.kind == "reply" ? $0.ref : nil }
    return (number == nil ? nil : observation, message, number)
  }

  private static func job(for primaryId: String, runs: [HarnessRun], sessions: [HarnessSession]) -> DeskJob? {
    guard let run = runs.filter({ $0.originRef == primaryId }).max(by: { $0.updatedAt < $1.updatedAt }) else { return nil }
    let session = sessions.filter { $0.runId == run.runId }.max { $0.depth < $1.depth }
    let summary = session?.summary.flatMap { $0.isEmpty ? nil : $0 } ?? run.blockedReason ?? run.title
    // An approval pauses a run. Only active work should animate or suppress other suggestions.
    let status: DeskJob.Status = run.state == .stopped ? .done : run.state == .blocked ? .blocked : .running
    return DeskJob(runId: run.runId, agent: session?.agentSpecId ?? session?.runtimeId ?? "agent",
                   status: status, summary: summary, sessionId: session?.sessionId)
  }

  private static let idCharacters = CharacterSet.alphanumerics.union(CharacterSet(charactersIn: "-_.!~*'()"))

  private static func episode(
    _ group: Group, now: Date, overlay: DeskOverlay, room: SessionRecord?, knowledge: DeskKnowledgeSummary?,
    runs: [HarnessRun], harnessSessions: [HarnessSession]
  ) -> DeskEpisode {
    let items = group.items.enumerated().sorted { lhs, rhs in
      let a = startedAt(lhs.element, now), b = startedAt(rhs.element, now)
      return a == b ? lhs.offset < rhs.offset : a < b
    }.map(\.element)
    let primary = items[0]
    let person = group.person
    let project = primary.project.flatMap { $0.isEmpty ? nil : $0 } ?? sessionText("desk_default_project")
    let id = "ep_" + (primary.id.addingPercentEncoding(withAllowedCharacters: idCharacters) ?? primary.id)
    let age = ageHours(primary, now)
    let merged = items.count
    let status: DeskEpisodeStatus = group.bucket == .pendingMe ? .pending : group.bucket == .doneToday ? .done : .watching
    let job = job(for: primary.id, runs: runs, sessions: harnessSessions)
    let replyKey = room?.taskReceiptKey(owner: primary.owner, members: items)
    let title = merged > 1
      ? "\(project) · \(person)" + sessionText("desk_title_grouped", ["n": String(merged)])
      : "\(project) · \(conclusion(primary))"
    let stageLabel: String
    if group.bucket == .snoozed { stageLabel = sessionText("macDeskSnoozed") }
    else if job?.status == .running { stageLabel = sessionText("desk_stage_working") }
    else if job?.status == .done { stageLabel = sessionText("desk_stage_ready") }
    else if status == .pending { stageLabel = sessionText("macDeskPending") }
    else if status == .done { stageLabel = sessionText("desk_stage_done") }
    else { stageLabel = sessionText("desk_stage_waiting") }
    let ownerLabel: String
    switch status {
    case .done: ownerLabel = sessionText("desk_owner_done")
    case .watching:
      ownerLabel = group.bucket == .snoozed ? sessionText("desk_owner_snoozed")
        : sessionText("desk_owner_person", ["person": person])
    case .pending: ownerLabel = sessionText("desk_owner_me")
    }
    let tag: String
    if group.bucket == .snoozed {
      tag = parseISO(primary.until?.time).map { sessionText("desk_tag_until", ["time": shortTime($0)]) }
        ?? sessionText("macDeskSnoozed")
    } else if merged > 1 {
      tag = sessionText("desk_tag_grouped", ["n": String(merged), "hours": String(age)])
    } else {
      tag = "\(source(primary)) · \(age)h"
    }
    var badges = [primary.systemOfRecord == "chat" ? sessionText("desk_badge_chat", ["n": String(merged)]) : source(primary)]
    if let knowledge {
      badges.append(sessionText("desk_badge_rule", ["hours": knowledge.hoursLabel, "rev": String(knowledge.revision)]))
    }
    if let freshness = primary.freshness, !freshness.isEmpty, freshness != "FRESH" { badges.append(freshness) }

    let wiki: [DeskWikiLine] = items.map { item in
      let latest = item.history.last
      let entry = item.history.last { $0.evidence?.isEmpty == false } ?? latest
      let ev = evidence(entry)
      var reason = latest?.reason ?? conclusion(item)
      while let last = reason.last, last == "。" || last == "." { reason.removeLast() }
      let text = item.systemOfRecord == "chat"
        ? sessionText("desk_wiki_chat", ["person": person, "hours": String(ageHours(item, now)),
                                         "title": conclusion(item), "reason": reason])
        : sessionText("desk_wiki_record", ["title": conclusion(item), "source": source(item),
                                           "at": shortTime(parseISO(latest?.occurredAt) ?? now), "reason": reason])
      let label = ev.number.map { "observation #\($0)" } ?? ev.message?.components(separatedBy: "/").last
        ?? primary.systemOfRecord
      return DeskWikiLine(id: item.id, text: text, refLabel: label, item: item, entry: entry,
                          observationRef: ev.observation, messageRef: ev.message)
    }

    let timeline: [DeskTimelineRow] = items.flatMap { item in
      item.history.enumerated().map { index, entry in
        let ev = evidence(entry)
        let kind = entry.state == "done" ? "desk_timeline_done" : ev.observation != nil ? "desk_timeline_verified"
          : "desk_timeline_message"
        return DeskTimelineRow(
          id: "\(item.id)-\(index)", at: parseISO(entry.occurredAt) ?? now, actor: person, kind: sessionText(kind),
          text: merged > 1 ? "\(conclusion(item))：\(entry.reason)" : entry.reason,
          item: item, entry: entry, observationRef: ev.observation, messageRef: ev.message)
      }
    }.enumerated().sorted { lhs, rhs in
      lhs.element.at == rhs.element.at ? lhs.offset < rhs.offset : lhs.element.at < rhs.element.at
    }.map(\.element)

    let urgency: Double = status == .done ? 0.08 : status == .watching ? 0.3
      : min(0.98, max(0.35, Double(age) / (knowledge?.hours ?? 48) * 0.9))
    var episode = DeskEpisode(
      id: id, title: title, project: project, person: person, ownerLabel: ownerLabel, status: status,
      coreBucket: group.bucket, stageLabel: stageLabel, tag: tag, ageHours: age, urgency: urgency, mergedCount: merged,
      primary: primary, members: items, systemOfRecord: primary.systemOfRecord,
      streams: Set(items.flatMap { $0.streams ?? [] }), subBadges: badges, knowledge: knowledge, wiki: wiki,
      draftSegments: replyKey == nil && status == .pending ? draft(items, person: person, knowledge: knowledge) : nil,
      customDraft: overlay.customDrafts[id], targetLabel: sessionText("macDeskTo", ["name": room?.title ?? person]),
      staleReason: overlay.staleReasons[id], contextRev: overlay.contextRevs[id] ?? 1,
      walReceipt: nil, feedback: overlay.feedback[id], timeline: timeline, job: job, room: room,
      driftWarning: overlay.driftWarnings[id])
    if let wal = overlay.walReceipts.first(where: { $0.episodeId == id && $0.members == episode.memberVersions }) {
      let sent = sessionText("macDeskSent")
      episode.walReceipt = wal
      // Only the ledger can close a task.
      if status == .pending {
        episode.tag = wal.provenanceBadge ?? sent
        episode.draftSegments = nil
      }
      episode.timeline.append(DeskTimelineRow(id: wal.id, at: wal.recordedAt, actor: wal.targetLabel, kind: sent,
        text: wal.text, item: nil, entry: nil, observationRef: nil, messageRef: nil))
    }
    return episode
  }

  /// web desk-model.js draftFor
  private static func draft(_ items: [LedgerItem], person: String, knowledge: DeskKnowledgeSummary?) -> [DeskDraftSegment] {
    let primary = items[0]
    let first = evidence(primary.history.first)
    let topics = items.map { sessionText("desk_draft_topic", ["text": conclusion($0)]) }
      .joined(separator: sessionText("desk_draft_and"))
    let cite = DeskCitation(
      id: "msg-primary", kind: sessionText("desk_cite_message"), label: "\(person) · \(items.count)",
      detail: items.map { $0.history.first?.reason ?? $0.conclusion }.joined(separator: " / "), knowledge: nil,
      obligationItem: primary, historyEntry: primary.history.first, observationRef: first.observation,
      messageRef: first.message)
    var segments = [
      DeskDraftSegment(id: "greeting", text: sessionText("desk_draft_greeting", ["person": person]), citation: nil),
      DeskDraftSegment(id: "topics", text: topics, citation: cite),
    ]
    if let knowledge {
      segments.append(.init(id: "per", text: sessionText("desk_draft_per"), citation: nil))
      segments.append(.init(
        id: "kw", text: sessionText("desk_draft_hours", ["hours": knowledge.hoursLabel]),
        citation: DeskCitation(
          id: "kw", kind: sessionText("desk_cite_knowledge"), label: "\(knowledge.id)@v\(knowledge.revision)",
          detail: knowledge.excerpt?.text ?? "\(knowledge.hoursLabel)h", knowledge: knowledge, obligationItem: nil,
          historyEntry: nil, observationRef: nil, messageRef: nil)))
    }
    segments.append(.init(id: "close", text: sessionText("desk_draft_close"), citation: nil))
    return segments
  }

  // MARK: - Edges

  /// Clues that join two tasks become solid edges; clue blocking relations become watch edges (web edgesFrom).
  private static func edges(_ episodes: [DeskEpisode], clues: [ClueSummary]) -> [DeskEdge] {
    var edges: [DeskEdge] = []
    var seen: Set<Set<String>> = []
    func push(_ edge: DeskEdge) {
      guard edge.from != edge.to, seen.insert([edge.from, edge.to]).inserted else { return }
      edges.append(edge)
    }
    func members(of clue: ClueSummary) -> [DeskEpisode] {
      let loops = Set(clue.openLoops.map(\.loopId))
      let streams = Set(clue.streams)
      let anchors = Set(clue.anchors)
      return episodes.filter { ep in
        ep.members.contains { m in
          loops.contains(m.id) || (m.streams ?? []).contains(where: streams.contains)
            || m.entityKey.map(anchors.contains) == true
        }
      }
    }
    let byClue = Dictionary(uniqueKeysWithValues: clues.map { ($0.id, members(of: $0).map(\.id)) })
    for clue in clues {
      let ids = byClue[clue.id] ?? []
      for (index, to) in ids.enumerated().dropFirst() {
        push(DeskEdge(id: "clue-\(clue.id)-\(index)", from: ids[0], to: to, kind: .solid, label: clue.title))
      }
      for relation in clue.relations where relation.kind == .blocks {
        guard let from = ids.first, let to = byClue[relation.clueId]?.first else { continue }
        push(DeskEdge(id: "clue-rel-\(clue.id)-\(relation.clueId)", from: from, to: to, kind: .watch,
                      label: sessionText("desk_edge_blocks", ["title": relation.title])))
      }
    }
    // A clue already joins its tasks; same-project links only add what no clue says.
    func shareClue(_ a: String, _ b: String) -> Bool { byClue.values.contains { $0.contains(a) && $0.contains(b) } }
    for (i, a) in episodes.enumerated() {
      for b in episodes[(i + 1)...] where a.project == b.project && a.status == .pending && b.status == .pending
        && !shareClue(a.id, b.id) {
        push(DeskEdge(id: "proj-\(a.id)-\(b.id)", from: a.id, to: b.id, kind: .dashed,
                      label: sessionText("desk_edge_same_project", ["project": a.project])))
      }
    }
    return edges
  }
}
