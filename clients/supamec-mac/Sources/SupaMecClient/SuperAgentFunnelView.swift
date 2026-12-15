import SwiftUI

// MARK: - Core v2 Desk & Super Agent API Models (Three-Plane Desk + Morning Dream)

public struct DeskApiSubItem: Decodable, Identifiable, Equatable, Sendable {
  public let id: String
  public let title: String
  public let category: String
  public let priority: String
  public let dueAt: String?
}

public struct DeskApiCard: Decodable, Identifiable, Equatable, Sendable {
  public let id: String
  public let stream: String?
  public let title: String
  public let project: String
  public let category: String
  public let priority: String
  public let disposition: String
  public let state: String
  public let dueAt: String?
  public let pendingSince: String?
  public let freshness: String
  public let itemCount: Int
  public let items: [DeskApiSubItem]
  public let entityKey: String?
  public let waitingFor: String?
  public let reason: String?
  public let replyStatus: String?
  public let unverifiedReplyRef: String?
  public let intentKey: String?
  public let idempotencyKey: String?
  public let sendMode: String?
  public let visibleAt: Int64?
  public let verificationBadge: String?
  public let slowSourceLabel: String?
  public let cancelledOob: Bool?
  public let driftWarning: OutboundDriftWarning?

  public var isAnsweredUnverified: Bool {
    state == "answered_unverified" || replyStatus == "answered_unverified"
  }

  public var effectiveIntentKey: String? {
    let raw = intentKey ?? idempotencyKey
    let trimmed = raw?.trimmingCharacters(in: .whitespacesAndNewlines)
    return (trimmed?.isEmpty == false) ? trimmed : nil
  }

  public var isAuto60sCard: Bool {
    sendMode == "auto-60s" || sendMode == "auto_60s"
  }

  private enum CodingKeys: String, CodingKey {
    case id, stream, title, project, category, priority, disposition, state
    case dueAt, pendingSince, freshness, itemCount, items, entityKey, waitingFor
    case reason, replyStatus, unverifiedReplyRef
    case intentKey, intent_key, idempotencyKey, idempotency_key
    case sendMode, send_mode, visibleAt, visible_at
    case verificationBadge, verification_badge, slowSourceLabel, slow_source_label
    case cancelledOob, cancelled_oob, driftWarning, drift_warning
  }

  public init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    self.id = try c.decode(String.self, forKey: .id)
    self.stream = try c.decodeIfPresent(String.self, forKey: .stream)
    self.title = try c.decode(String.self, forKey: .title)
    self.project = (try? c.decodeIfPresent(String.self, forKey: .project)) ?? "default"
    self.category = (try? c.decodeIfPresent(String.self, forKey: .category)) ?? "general"
    self.priority = (try? c.decodeIfPresent(String.self, forKey: .priority)) ?? "P2"
    self.disposition = (try? c.decodeIfPresent(String.self, forKey: .disposition)) ?? "ledger"
    self.state = (try? c.decodeIfPresent(String.self, forKey: .state)) ?? "pending_me"
    self.dueAt = try c.decodeIfPresent(String.self, forKey: .dueAt)
    self.pendingSince = try c.decodeIfPresent(String.self, forKey: .pendingSince)
    self.freshness = (try? c.decodeIfPresent(String.self, forKey: .freshness)) ?? "UNVERIFIED"
    self.items = (try? c.decodeIfPresent([DeskApiSubItem].self, forKey: .items)) ?? []
    self.itemCount = (try? c.decodeIfPresent(Int.self, forKey: .itemCount)) ?? max(1, self.items.count)
    self.entityKey = try c.decodeIfPresent(String.self, forKey: .entityKey)
    self.waitingFor = try c.decodeIfPresent(String.self, forKey: .waitingFor)
    self.reason = try c.decodeIfPresent(String.self, forKey: .reason)
    self.replyStatus = try c.decodeIfPresent(String.self, forKey: .replyStatus)
    self.unverifiedReplyRef = try c.decodeIfPresent(String.self, forKey: .unverifiedReplyRef)
    self.intentKey = try (c.decodeIfPresent(String.self, forKey: .intentKey)
      ?? c.decodeIfPresent(String.self, forKey: .intent_key))
    self.idempotencyKey = try (c.decodeIfPresent(String.self, forKey: .idempotencyKey)
      ?? c.decodeIfPresent(String.self, forKey: .idempotency_key))
    self.sendMode = try (c.decodeIfPresent(String.self, forKey: .sendMode)
      ?? c.decodeIfPresent(String.self, forKey: .send_mode))
    self.visibleAt = try (c.decodeIfPresent(Int64.self, forKey: .visibleAt)
      ?? c.decodeIfPresent(Int64.self, forKey: .visible_at))
    self.verificationBadge = try (c.decodeIfPresent(String.self, forKey: .verificationBadge)
      ?? c.decodeIfPresent(String.self, forKey: .verification_badge))
    self.slowSourceLabel = try (c.decodeIfPresent(String.self, forKey: .slowSourceLabel)
      ?? c.decodeIfPresent(String.self, forKey: .slow_source_label))
    self.cancelledOob = try (c.decodeIfPresent(Bool.self, forKey: .cancelledOob)
      ?? c.decodeIfPresent(Bool.self, forKey: .cancelled_oob))
    self.driftWarning = try (c.decodeIfPresent(OutboundDriftWarning.self, forKey: .driftWarning)
      ?? c.decodeIfPresent(OutboundDriftWarning.self, forKey: .drift_warning))
  }
}

public struct PerceptionStats: Codable, Equatable, Sendable {
  public let phaticCollapsedCount: Int
  public let deepFlowBufferedCount: Int
  public let stateLabel: String
  public let releaseBoundary: String?

  public init(
    phaticCollapsedCount: Int = 0,
    deepFlowBufferedCount: Int = 0,
    stateLabel: String = "正常监听",
    releaseBoundary: String? = nil
  ) {
    self.phaticCollapsedCount = phaticCollapsedCount
    self.deepFlowBufferedCount = deepFlowBufferedCount
    self.stateLabel = stateLabel
    self.releaseBoundary = releaseBoundary
  }

  private enum CodingKeys: String, CodingKey {
    case phaticCollapsedCount, phatic_collapsed_count
    case deepFlowBufferedCount, deep_flow_buffered_count
    case stateLabel, state_label
    case releaseBoundary, release_boundary
  }

  public init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    self.phaticCollapsedCount = try (c.decodeIfPresent(Int.self, forKey: .phaticCollapsedCount)
      ?? c.decodeIfPresent(Int.self, forKey: .phatic_collapsed_count)) ?? 0
    self.deepFlowBufferedCount = try (c.decodeIfPresent(Int.self, forKey: .deepFlowBufferedCount)
      ?? c.decodeIfPresent(Int.self, forKey: .deep_flow_buffered_count)) ?? 0
    self.stateLabel = try (c.decodeIfPresent(String.self, forKey: .stateLabel)
      ?? c.decodeIfPresent(String.self, forKey: .state_label)) ?? "心流保护中"
    if let rbStr = try? (c.decodeIfPresent(String.self, forKey: .releaseBoundary)
      ?? c.decodeIfPresent(String.self, forKey: .release_boundary)) {
      self.releaseBoundary = rbStr
    } else if let rbObj = try? (c.decodeIfPresent([String: String].self, forKey: .releaseBoundary)
      ?? c.decodeIfPresent([String: String].self, forKey: .release_boundary)) {
      self.releaseBoundary = rbObj["label"] ?? rbObj["kind"]
    } else {
      self.releaseBoundary = nil
    }
  }

  public func withReleaseBoundary(_ boundary: String?) -> PerceptionStats {
    guard let boundary, !boundary.isEmpty, releaseBoundary == nil else { return self }
    return PerceptionStats(
      phaticCollapsedCount: phaticCollapsedCount,
      deepFlowBufferedCount: deepFlowBufferedCount,
      stateLabel: stateLabel,
      releaseBoundary: boundary
    )
  }

  public func encode(to encoder: Encoder) throws {
    var c = encoder.container(keyedBy: CodingKeys.self)
    try c.encode(phaticCollapsedCount, forKey: .phaticCollapsedCount)
    try c.encode(deepFlowBufferedCount, forKey: .deepFlowBufferedCount)
    try c.encode(stateLabel, forKey: .stateLabel)
    try c.encodeIfPresent(releaseBoundary, forKey: .releaseBoundary)
  }
}

public struct OutboundDriftWarning: Codable, Equatable, Sendable {
  public let oldValue: String
  public let newValue: String
  public let newSourceRef: String?
  public let decidedAt: String?
  public let topicKey: String?

  public init(
    oldValue: String,
    newValue: String,
    newSourceRef: String? = nil,
    decidedAt: String? = nil,
    topicKey: String? = nil
  ) {
    self.oldValue = oldValue
    self.newValue = newValue
    self.newSourceRef = newSourceRef
    self.decidedAt = decidedAt
    self.topicKey = topicKey
  }

  private enum CodingKeys: String, CodingKey {
    case oldValue, old_value
    case newValue, new_value
    case newSourceRef, new_source_ref
    case decidedAt, decided_at
    case topicKey, topic_key
  }

  public init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    self.oldValue = try (c.decodeIfPresent(String.self, forKey: .oldValue)
      ?? c.decodeIfPresent(String.self, forKey: .old_value)) ?? ""
    self.newValue = try (c.decodeIfPresent(String.self, forKey: .newValue)
      ?? c.decodeIfPresent(String.self, forKey: .new_value)) ?? ""
    self.newSourceRef = try (c.decodeIfPresent(String.self, forKey: .newSourceRef)
      ?? c.decodeIfPresent(String.self, forKey: .new_source_ref))
    if let dStr = try? (c.decodeIfPresent(String.self, forKey: .decidedAt)
      ?? c.decodeIfPresent(String.self, forKey: .decided_at)) {
      self.decidedAt = dStr
    } else if let dMs = try? (c.decodeIfPresent(Double.self, forKey: .decidedAt)
      ?? c.decodeIfPresent(Double.self, forKey: .decided_at)) {
      self.decidedAt = ISO8601DateFormatter().string(from: Date(timeIntervalSince1970: dMs / 1000.0))
    } else {
      self.decidedAt = nil
    }
    self.topicKey = try (c.decodeIfPresent(String.self, forKey: .topicKey)
      ?? c.decodeIfPresent(String.self, forKey: .topic_key))
  }

  public func encode(to encoder: Encoder) throws {
    var c = encoder.container(keyedBy: CodingKeys.self)
    try c.encode(oldValue, forKey: .oldValue)
    try c.encode(newValue, forKey: .newValue)
    try c.encodeIfPresent(newSourceRef, forKey: .newSourceRef)
    try c.encodeIfPresent(decidedAt, forKey: .decidedAt)
    try c.encodeIfPresent(topicKey, forKey: .topicKey)
  }
}

public struct EvolutionRule: Codable, Equatable, Identifiable, Sendable {
  public let id: String
  public let title: String
  public let summary: String
  public var status: String // "probation" | "active" | "tombstoned" | "owner_locked"
  public let scopeKey: String
  public let adoptionCount: Int
  public let positiveRate: Double
  public var tombstonedUntil: String?
  public let skillMarkdown: String?
  public let sourceKind: String?

  public init(
    id: String,
    title: String,
    summary: String = "",
    status: String = "probation",
    scopeKey: String = "global",
    adoptionCount: Int = 0,
    positiveRate: Double = 0,
    tombstonedUntil: String? = nil,
    skillMarkdown: String? = nil,
    sourceKind: String? = nil
  ) {
    self.id = id
    self.title = title
    self.summary = summary
    self.status = status
    self.scopeKey = scopeKey
    self.adoptionCount = adoptionCount
    self.positiveRate = positiveRate
    self.tombstonedUntil = tombstonedUntil
    self.skillMarkdown = skillMarkdown
    self.sourceKind = sourceKind
  }

  private enum CodingKeys: String, CodingKey {
    case id, ruleId, rule_id, title, summary, ruleText, rule_text, status
    case scopeKey, scope_key
    case adoptionCount, adoption_count
    case positiveRate, positive_rate
    case tombstonedUntil, tombstoned_until
    case skillMarkdown, skill_markdown
    case sourceKind, source_kind
  }

  public init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    self.id = try (c.decodeIfPresent(String.self, forKey: .id)
      ?? c.decodeIfPresent(String.self, forKey: .ruleId)
      ?? c.decodeIfPresent(String.self, forKey: .rule_id)) ?? UUID().uuidString
    let fallbackText = try (c.decodeIfPresent(String.self, forKey: .ruleText)
      ?? c.decodeIfPresent(String.self, forKey: .rule_text)) ?? ""
    self.title = try c.decodeIfPresent(String.self, forKey: .title) ?? (fallbackText.isEmpty ? self.id : String(fallbackText.prefix(72)))
    self.summary = try c.decodeIfPresent(String.self, forKey: .summary) ?? fallbackText
    self.status = try c.decodeIfPresent(String.self, forKey: .status) ?? "probation"
    self.scopeKey = try (c.decodeIfPresent(String.self, forKey: .scopeKey)
      ?? c.decodeIfPresent(String.self, forKey: .scope_key)) ?? "global"
    self.adoptionCount = try (c.decodeIfPresent(Int.self, forKey: .adoptionCount)
      ?? c.decodeIfPresent(Int.self, forKey: .adoption_count)) ?? 0
    self.positiveRate = try (c.decodeIfPresent(Double.self, forKey: .positiveRate)
      ?? c.decodeIfPresent(Double.self, forKey: .positive_rate)) ?? 0
    if let untilStr = try? (c.decodeIfPresent(String.self, forKey: .tombstonedUntil)
      ?? c.decodeIfPresent(String.self, forKey: .tombstoned_until)) {
      self.tombstonedUntil = untilStr
    } else if let untilMs = try? (c.decodeIfPresent(Double.self, forKey: .tombstonedUntil)
      ?? c.decodeIfPresent(Double.self, forKey: .tombstoned_until)) {
      self.tombstonedUntil = ISO8601DateFormatter().string(from: Date(timeIntervalSince1970: untilMs / 1000.0))
    } else {
      self.tombstonedUntil = nil
    }
    self.skillMarkdown = try (c.decodeIfPresent(String.self, forKey: .skillMarkdown)
      ?? c.decodeIfPresent(String.self, forKey: .skill_markdown))
    self.sourceKind = try (c.decodeIfPresent(String.self, forKey: .sourceKind)
      ?? c.decodeIfPresent(String.self, forKey: .source_kind))
  }

  public func encode(to encoder: Encoder) throws {
    var c = encoder.container(keyedBy: CodingKeys.self)
    try c.encode(id, forKey: .id)
    try c.encode(title, forKey: .title)
    try c.encode(summary, forKey: .summary)
    try c.encode(status, forKey: .status)
    try c.encode(scopeKey, forKey: .scopeKey)
    try c.encode(adoptionCount, forKey: .adoptionCount)
    try c.encode(positiveRate, forKey: .positiveRate)
    try c.encodeIfPresent(tombstonedUntil, forKey: .tombstonedUntil)
    try c.encodeIfPresent(skillMarkdown, forKey: .skillMarkdown)
    try c.encodeIfPresent(sourceKind, forKey: .sourceKind)
  }
}

public struct DeskApiBriefItem: Decodable, Identifiable, Equatable, Sendable {
  public let id: String
  public let kind: String // "obligation" | "candidate" | "learning" | "dream" | "gap"
  public let title: String
  public let project: String
  public let category: String
  public let disposition: String
  public let reason: String
  public let dueAt: String?
  public let stream: String?
  public let entityKey: String?

  private enum CodingKeys: String, CodingKey {
    case id, kind, title, project, category, disposition, reason, dueAt, stream, entityKey
  }

  public init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    self.id = try c.decode(String.self, forKey: .id)
    self.kind = (try? c.decodeIfPresent(String.self, forKey: .kind)) ?? "obligation"
    self.title = try c.decode(String.self, forKey: .title)
    self.project = (try? c.decodeIfPresent(String.self, forKey: .project)) ?? "default"
    self.category = (try? c.decodeIfPresent(String.self, forKey: .category)) ?? "general"
    self.disposition = (try? c.decodeIfPresent(String.self, forKey: .disposition)) ?? "brief"
    self.reason = (try? c.decodeIfPresent(String.self, forKey: .reason)) ?? ""
    self.dueAt = try c.decodeIfPresent(String.self, forKey: .dueAt)
    self.stream = try c.decodeIfPresent(String.self, forKey: .stream)
    self.entityKey = try c.decodeIfPresent(String.self, forKey: .entityKey)
  }
}

public struct DeskApiResponse: Decodable, Equatable, Sendable {
  public let pending_me: [DeskApiCard]
  public let waiting_other: [DeskApiCard]
  public let brief: [DeskApiBriefItem]
  public let suppressed_count: Int
  public let perceptionStats: PerceptionStats?

  public init(
    pending_me: [DeskApiCard],
    waiting_other: [DeskApiCard],
    brief: [DeskApiBriefItem],
    suppressed_count: Int,
    perceptionStats: PerceptionStats? = nil
  ) {
    self.pending_me = pending_me
    self.waiting_other = waiting_other
    self.brief = brief
    self.suppressed_count = suppressed_count
    self.perceptionStats = perceptionStats
  }

  private enum CodingKeys: String, CodingKey {
    case pending_me, waiting_other, brief, suppressed_count
    case perceptionStats, perception_stats
    case releaseBoundary, release_boundary
  }

  public init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    self.pending_me = (try? c.decodeIfPresent([DeskApiCard].self, forKey: .pending_me)) ?? []
    self.waiting_other = (try? c.decodeIfPresent([DeskApiCard].self, forKey: .waiting_other)) ?? []
    self.brief = (try? c.decodeIfPresent([DeskApiBriefItem].self, forKey: .brief)) ?? []
    self.suppressed_count = (try? c.decodeIfPresent(Int.self, forKey: .suppressed_count)) ?? 0
    let topRb: String? = {
      if let s = try? (c.decodeIfPresent(String.self, forKey: .releaseBoundary)
        ?? c.decodeIfPresent(String.self, forKey: .release_boundary)) { return s }
      if let o = try? (c.decodeIfPresent([String: String].self, forKey: .releaseBoundary)
        ?? c.decodeIfPresent([String: String].self, forKey: .release_boundary)) { return o["label"] ?? o["kind"] }
      return nil
    }()
    let rawStats = try (c.decodeIfPresent(PerceptionStats.self, forKey: .perceptionStats)
      ?? c.decodeIfPresent(PerceptionStats.self, forKey: .perception_stats))
    self.perceptionStats = rawStats?.withReleaseBoundary(topRb)
  }
}

struct SuperAgentMute: Decodable, Identifiable, Equatable {
  let id: String
  let kind: String
  let target: String
  let label: String
  let active: Bool?
}

struct SuperAgentMuteList: Decodable {
  let items: [SuperAgentMute]
}

struct SuperAgentMemoryRecord: Decodable, Identifiable, Equatable {
  let id: String
  let section: String
  let project: String
  let key: String
  let value: String
  let reason: String?
  let origin: String?
  let revertedAt: Int64?
}

struct SuperAgentMemoryList: Decodable {
  let items: [SuperAgentMemoryRecord]
}

struct SuperAgentMemoryStatusResponse: Decodable {
  let paused: Bool?
  let dreamRuns: [DreamRun]?
  let dream_runs: [DreamRun]?
  let runs: [DreamRun]?
  let latestDream: DreamRun?
  let latest_dream: DreamRun?
  let latest: DreamRun?

  var resolvedDreamRuns: [DreamRun] {
    if let r = dreamRuns, !r.isEmpty { return r }
    if let r = dream_runs, !r.isEmpty { return r }
    if let r = runs, !r.isEmpty { return r }
    if let single = latestDream ?? latest_dream ?? latest { return [single] }
    return []
  }
}

struct DeskDreamDiffResponse: Decodable {
  let diff: String?
  let diffSummary: String?
  let diff_summary: String?

  var resolvedDiff: String {
    diff ?? diffSummary ?? diff_summary ?? ""
  }
}

struct DeskDreamRevertResponse: Decodable {
  let ok: Bool?
  let dreamRun: DreamRun?
  let dream_run: DreamRun?
  let dream: DreamRun?

  var resolvedDreamRun: DreamRun? {
    dreamRun ?? dream_run ?? dream
  }
}

struct SuperAgentDigestCounts: Decodable, Equatable {
  let interrupt: Int?
  let ledger: Int?
  let brief: Int?
  let suppress: Int?
  let done_today: Int?
  let snoozed: Int?
  let sensitivity_blocked: Int?
}

public struct MorningNote: Codable, Identifiable, Equatable, Sendable {
  public let id: String
  public var dateKey: String
  public var dreamId: String?
  public var title: String
  public var summary: String
  public var pagesChanged: [String]
  public var status: String

  public init(
    id: String,
    dateKey: String = "",
    dreamId: String? = nil,
    title: String = "晨间摘要",
    summary: String = "",
    pagesChanged: [String] = [],
    status: String = "pending"
  ) {
    self.id = id
    self.dateKey = dateKey
    self.dreamId = dreamId
    self.title = title
    self.summary = summary
    self.pagesChanged = pagesChanged
    self.status = status
  }

  private enum CodingKeys: String, CodingKey {
    case id, noteId, note_id, dateKey, date_key, dreamId, dream_id, title, summary, text, pagesChanged, pages_changed, status
  }

  public init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    self.dreamId = try (c.decodeIfPresent(String.self, forKey: .dreamId)
      ?? c.decodeIfPresent(String.self, forKey: .dream_id))
    self.dateKey = try (c.decodeIfPresent(String.self, forKey: .dateKey)
      ?? c.decodeIfPresent(String.self, forKey: .date_key)) ?? ""
    self.id = try (c.decodeIfPresent(String.self, forKey: .id)
      ?? c.decodeIfPresent(String.self, forKey: .noteId)
      ?? c.decodeIfPresent(String.self, forKey: .note_id)) ?? (self.dreamId ?? self.dateKey)
    self.title = try c.decodeIfPresent(String.self, forKey: .title) ?? "晨间 Dream 笔记"
    self.summary = try (c.decodeIfPresent(String.self, forKey: .summary)
      ?? c.decodeIfPresent(String.self, forKey: .text)) ?? ""
    self.pagesChanged = try (c.decodeIfPresent([String].self, forKey: .pagesChanged)
      ?? c.decodeIfPresent([String].self, forKey: .pages_changed)) ?? []
    self.status = try c.decodeIfPresent(String.self, forKey: .status) ?? "pending"
  }

  public func encode(to encoder: Encoder) throws {
    var c = encoder.container(keyedBy: CodingKeys.self)
    try c.encode(id, forKey: .id)
    try c.encode(dateKey, forKey: .dateKey)
    try c.encodeIfPresent(dreamId, forKey: .dreamId)
    try c.encode(title, forKey: .title)
    try c.encode(summary, forKey: .summary)
    try c.encode(pagesChanged, forKey: .pagesChanged)
    try c.encode(status, forKey: .status)
  }
}

public struct OpenLoopRecord: Codable, Identifiable, Equatable, Sendable {
  public let id: String
  public var conversationKey: String
  public var title: String
  public var project: String
  public var state: String
  public var priority: String
  public var itemCount: Int
  public var reason: String?
  public var dueAt: String?

  public init(
    id: String,
    conversationKey: String = "",
    title: String,
    project: String = "default",
    state: String = "open",
    priority: String = "P2",
    itemCount: Int = 1,
    reason: String? = nil,
    dueAt: String? = nil
  ) {
    self.id = id
    self.conversationKey = conversationKey.isEmpty ? id : conversationKey
    self.title = title
    self.project = project
    self.state = state
    self.priority = priority
    self.itemCount = itemCount
    self.reason = reason
    self.dueAt = dueAt
  }

  private enum CodingKeys: String, CodingKey {
    case id, loopId, loop_id, conversationKey, conversation_key, entityKey, entity_key
    case title, summary, project, state, status, priority, itemCount, item_count, reason, dueAt, due_at
  }

  public init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    let decodedId = try (c.decodeIfPresent(String.self, forKey: .id)
      ?? c.decodeIfPresent(String.self, forKey: .loopId)
      ?? c.decodeIfPresent(String.self, forKey: .loop_id)) ?? UUID().uuidString
    self.id = decodedId
    self.conversationKey = try (c.decodeIfPresent(String.self, forKey: .conversationKey)
      ?? c.decodeIfPresent(String.self, forKey: .conversation_key)
      ?? c.decodeIfPresent(String.self, forKey: .entityKey)
      ?? c.decodeIfPresent(String.self, forKey: .entity_key)) ?? decodedId
    self.title = try (c.decodeIfPresent(String.self, forKey: .title)
      ?? c.decodeIfPresent(String.self, forKey: .summary)) ?? decodedId
    self.project = try c.decodeIfPresent(String.self, forKey: .project) ?? "default"
    self.state = try (c.decodeIfPresent(String.self, forKey: .state)
      ?? c.decodeIfPresent(String.self, forKey: .status)) ?? "open"
    self.priority = try c.decodeIfPresent(String.self, forKey: .priority) ?? "P2"
    self.itemCount = try (c.decodeIfPresent(Int.self, forKey: .itemCount)
      ?? c.decodeIfPresent(Int.self, forKey: .item_count)) ?? 1
    self.reason = try c.decodeIfPresent(String.self, forKey: .reason)
    self.dueAt = try (c.decodeIfPresent(String.self, forKey: .dueAt)
      ?? c.decodeIfPresent(String.self, forKey: .due_at))
  }

  public func encode(to encoder: Encoder) throws {
    var c = encoder.container(keyedBy: CodingKeys.self)
    try c.encode(id, forKey: .id)
    try c.encode(conversationKey, forKey: .conversationKey)
    try c.encode(title, forKey: .title)
    try c.encode(project, forKey: .project)
    try c.encode(state, forKey: .state)
    try c.encode(priority, forKey: .priority)
    try c.encode(itemCount, forKey: .itemCount)
    try c.encodeIfPresent(reason, forKey: .reason)
    try c.encodeIfPresent(dueAt, forKey: .dueAt)
  }
}

struct OpenLoopListResponse: Decodable {
  let items: [OpenLoopRecord]?
  let loops: [OpenLoopRecord]?
  let openLoops: [OpenLoopRecord]?
  let open_loops: [OpenLoopRecord]?

  var resolvedItems: [OpenLoopRecord] {
    items ?? loops ?? openLoops ?? open_loops ?? []
  }
}

struct ProposalsListResponse: Decodable {
  let proposals: [LearningProposal]?
  let items: [LearningProposal]?
  let evolutionRules: [EvolutionRule]?
  let evolution_rules: [EvolutionRule]?

  var resolvedItems: [LearningProposal] {
    proposals ?? items ?? []
  }

  var resolvedEvolutionRules: [EvolutionRule] {
    evolutionRules ?? evolution_rules ?? []
  }
}

struct UnifiedBriefingSections: Decodable, Equatable {
  let learning_proposals: [LearningProposal]?
  let learningProposals: [LearningProposal]?

  var resolvedProposals: [LearningProposal] {
    learning_proposals ?? learningProposals ?? []
  }
}

struct UnifiedBriefing: Decodable, Equatable {
  let morningNote: MorningNote?
  let morning_note: MorningNote?
  let sections: UnifiedBriefingSections?

  var resolvedMorningNote: MorningNote? {
    morningNote ?? morning_note
  }
}

struct SuperAgentDigest: Decodable, Equatable {
  let slot: String
  let generatedAt: String?
  let text: String?
  let lines: [String]?
  let counts: SuperAgentDigestCounts?
  let unified_briefing: UnifiedBriefing?
  let unifiedBriefing: UnifiedBriefing?
  let morningNote: MorningNote?
  let morning_note: MorningNote?

  var resolvedMorningNote: MorningNote? {
    morningNote ?? morning_note ?? unified_briefing?.resolvedMorningNote ?? unifiedBriefing?.resolvedMorningNote
  }

  var resolvedProposals: [LearningProposal] {
    unified_briefing?.sections?.resolvedProposals ?? unifiedBriefing?.sections?.resolvedProposals ?? []
  }
}

struct SuperAgentChiefToolTrace: Decodable, Equatable {
  let turn: Int?
  let name: String
  let ok: Bool
  let elapsedMs: Int?
}

struct SuperAgentChiefMeter: Decodable, Equatable {
  let turns: Int
  let inputTokens: Int
  let cachedInputTokens: Int
  let outputTokens: Int
  let totalTokens: Int
  let elapsedMs: Int
}

struct SuperAgentChiefAnswer: Decodable, Equatable {
  let answer: String
  let citations: [String]?
  let draftKeys: [String]?
  let toolCalls: [SuperAgentChiefToolTrace]?
  let meter: SuperAgentChiefMeter?
  let stoppedReason: String?
  let model: String?
  let verificationBadge: String?
  let slowSourceLabel: String?
}

struct SuperAgentGenericAck: Decodable {
  let ok: Bool?
}

// MARK: - Morning Dream Diff & Git Revert Sheet

struct DreamDiffSheetView: View {
  @ObservedObject var desk: DeskStore
  let brief: DreamBriefSummary
  let onClose: () -> Void

  @State private var loadingDiff = false
  @State private var reverting = false

  var body: some View {
    VStack(alignment: .leading, spacing: 14) {
      HStack(spacing: 10) {
        Image(systemName: "sparkles").foregroundStyle(Theme.agent)
        VStack(alignment: .leading, spacing: 2) {
          Text("夜间知识整理 Diff").font(Theme.font(16, .bold))
          Text(verbatim: brief.summaryText).font(Theme.font(12)).foregroundStyle(Theme.muted)
        }
        Spacer()
        Button("关闭", action: onClose).modifier(DeskPillStyle())
          .keyboardShortcut(.cancelAction)
      }

      Divider()

      if loadingDiff {
        HStack(spacing: 8) {
          ProgressView().controlSize(.small)
          Text("正在读取 Git diff…").font(Theme.font(12.5)).foregroundStyle(Theme.muted)
        }
        .padding(.vertical, 12)
      } else {
        let diffText = desk.dreamDiffs[brief.dreamId] ?? brief.diffSummary
        ScrollView {
          Text(verbatim: diffText.isEmpty ? "暂无可展示的 diff 详情。" : diffText)
            .font(.system(size: 11.5, design: .monospaced))
            .textSelection(.enabled)
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(12)
        }
        .frame(maxHeight: 340)
        .background(Color(rgb: 0xf7f7f9), in: RoundedRectangle(cornerRadius: 12))
        .overlay(RoundedRectangle(cornerRadius: 12).stroke(Theme.line, lineWidth: 1))
      }

      HStack {
        Text(verbatim: "Dream ID: \(brief.dreamId) · 状态: \(brief.status)")
          .font(.system(size: 11, design: .monospaced))
          .foregroundStyle(Theme.muted)
        Spacer()
        if brief.status == "committed" {
          Button(reverting ? "撤销中…" : "一键撤销 (git revert)") {
            guard !reverting else { return }
            reverting = true
            Task {
              let ok = await desk.revertDreamRun(dreamId: brief.dreamId)
              reverting = false
              if ok { onClose() }
            }
          }
          .font(Theme.font(12, .semibold)).foregroundStyle(.white)
          .padding(.horizontal, 14).frame(height: 30)
          .background(Color(rgb: 0xc0352b), in: Capsule())
          .disabled(reverting)
        }
      }
    }
    .padding(20)
    .frame(width: 560)
    .background(.white, in: RoundedRectangle(cornerRadius: 18))
    .overlay(RoundedRectangle(cornerRadius: 18).stroke(Theme.line, lineWidth: 1))
    .buttonStyle(.plain)
    .task {
      if desk.dreamDiffs[brief.dreamId] == nil {
        loadingDiff = true
        _ = await desk.fetchDreamDiff(dreamId: brief.dreamId)
        loadingDiff = false
      }
    }
  }
}
