import AppKit
import Combine
import CryptoKit
import Foundation
import SwiftUI

public enum DeskWorker: String, CaseIterable, Identifiable, Sendable {
  case codex, claude, manus
  public var id: String { rawValue }
  public var name: String {
    switch self {
    case .codex: return "Codex"
    case .claude: return "Claude"
    case .manus: return "Manus"
    }
  }
  public var role: String {
    switch self {
    case .codex: return "代码与 MR 评审"
    case .claude: return "会话核对与起草"
    case .manus: return "跨系统前置整理"
    }
  }
  public var assetName: String { rawValue }
}

public enum DeskSubView: String, Equatable {
  case queue, canvas
}

public enum DeskSortMode: String, CaseIterable, Identifiable {
  case leverage, quick, deadline
  public var id: String { rawValue }
  var label: String {
    switch self {
    case .leverage: return "解阻塞"
    case .quick: return "先易后难"
    case .deadline: return "按逾期"
    }
  }
}

public enum DeskCanvasAxis: String, CaseIterable, Identifiable {
  case project, person, stage
  public var id: String { rawValue }
  var label: String {
    switch self {
    case .project: return L10n.text("按所属项目", "By Project")
    case .person: return L10n.text("按协作人", "By Person")
    case .stage: return L10n.text("按处理状态", "By Status")
    }
  }
}

public enum DeskJobStatus: String, Equatable {
  case idle, running, done, stale
}

public struct DeskWorkerJob: Identifiable, Equatable {
  public let id: String
  public let worker: DeskWorker
  public let episodeId: String
  public var status: DeskJobStatus
  public var summary: String
  public var bullets: [String]
  public let boundRev: Int
  public let startedAt: Date
  public var finishedAt: Date?
}

public struct DeskAgentLog: Identifiable, Equatable {
  public let id: String
  public let at: Date
  public let episodeId: String
  public let episodeTitle: String
  public var status: DeskJobStatus
  public var title: String
  public var detail: String
  public let boundRev: Int
}

public struct DeskEdge: Identifiable, Equatable {
  public enum Kind: String, Equatable { case solid, dashed, watch }
  public let id: String
  public let from: String
  public let to: String
  public var kind: Kind
  public var label: String
}

public struct DeskWalReceipt: Identifiable, Equatable {
  public let id: String
  public let idempotencyKey: String
  public let episodeId: String
  public let targetLabel: String
  public let text: String
  public let recordedAt: Date
  public var sendMode: String?
  public var intentId: String?

  public init(
    id: String,
    idempotencyKey: String,
    episodeId: String,
    targetLabel: String,
    text: String,
    recordedAt: Date,
    sendMode: String? = nil,
    intentId: String? = nil
  ) {
    self.id = id
    self.idempotencyKey = idempotencyKey
    self.episodeId = episodeId
    self.targetLabel = targetLabel
    self.text = text
    self.recordedAt = recordedAt
    self.sendMode = sendMode
    self.intentId = intentId
  }

  public var provenanceBadge: String? {
    guard let mode = sendMode?.trimmingCharacters(in: .whitespacesAndNewlines), !mode.isEmpty else {
      return nil
    }
    switch mode {
    case "auto_h1", "h1", "ai_clone": return "〔AI分身 · h1〕"
    case "auto_60s", "auto-60s": return "〔AI分身 · auto-60s〕"
    case "auto_silent", "auto-silent": return "〔AI分身 · 静默〕"
    case "manual": return "〔手动确认 · manual〕"
    default: return "〔\(mode)〕"
    }
  }
}

public struct DeskChiefMessage: Identifiable, Equatable {
  public let id: String
  public let own: Bool
  public let at: Date
  public var text: String
  public var ref: String?
  public let isOfflineError: Bool

  public init(
    id: String,
    own: Bool,
    at: Date,
    text: String,
    ref: String?,
    isOfflineError: Bool = false
  ) {
    self.id = id
    self.own = own
    self.at = at
    self.text = text
    self.ref = ref
    self.isOfflineError = isOfflineError
  }
}

struct DeskSimulatedMessage: Identifiable, Equatable {
  let id: String
  let episodeId: String
  let author: String
  let text: String
  let at: Date
}

struct DeskKnowledgeSummary: Identifiable, Equatable {
  let id: String
  let version: KnowledgeVersion
  let revision: Int
  let project: String
  let hours: Double
  let canEdit: Bool
  let excerpt: DocumentExcerpt?
  var hoursLabel: String {
    hours.rounded() == hours ? String(Int(hours)) : String(format: "%.1f", hours)
  }
}

struct DeskCitation: Identifiable, Equatable {
  let id: String
  let kind: String
  let label: String
  let detail: String
  let knowledge: DeskKnowledgeSummary?
  let obligationItem: LedgerItem?
  let historyEntry: LedgerItem.Entry?
  let observationRef: String?
  let messageRef: String?
}

struct DeskDraftSegment: Identifiable, Equatable {
  let id: String
  let text: String
  let citation: DeskCitation?
}

struct DeskWikiLine: Identifiable, Equatable {
  let id: String
  let text: String
  let refLabel: String
  let item: LedgerItem?
  let entry: LedgerItem.Entry?
  let observationRef: String?
  let messageRef: String?
}

struct DeskTimelineRow: Identifiable, Equatable {
  let id: String
  let at: Date
  let actor: String
  let kind: String
  let text: String
  let item: LedgerItem?
  let entry: LedgerItem.Entry?
  let observationRef: String?
  let messageRef: String?
}

public enum DeskEpisodeStatus: String, Equatable {
  case pending, watching, done
}

enum DeskCoreBucket: String, Equatable {
  case pendingMe, waitingOther, snoozed, doneToday, life
}

struct DeskEpisode: Identifiable, Equatable {
  let id: String
  var title: String
  let project: String
  let person: String
  var ownerLabel: String
  var status: DeskEpisodeStatus
  let coreBucket: DeskCoreBucket
  var stageLabel: String
  var tag: String
  let ageHours: Int
  let urgency: Double
  var mergedCount: Int
  let primary: LedgerItem
  var members: [LedgerItem]
  let systemOfRecord: String
  let assetIcon: String?
  let monogram: String
  let monogramColor: Color
  var subBadges: [String]
  let suggestedWorker: DeskWorker?
  let externalLink: (label: String, note: String)?
  let knowledge: DeskKnowledgeSummary?
  var wiki: [DeskWikiLine]
  let draftSegments: [DeskDraftSegment]?
  let customDraft: String?
  let targetLabel: String
  let job: DeskWorkerJob?
  let staleReason: String?
  var blockedBy: (id: String, title: String)?
  let contextRev: Int
  let walReceipt: DeskWalReceipt?
  let feedback: String?
  var timeline: [DeskTimelineRow]
  var isManualMerge: Bool
  var replyStatus: String? = nil
  var unverifiedReplyRef: String? = nil
  var ownerHasSentToTarget: Bool? = nil
  var ownerHasPostedInTarget: Bool? = nil
  var sendMode: String? = nil

  var isAnsweredUnverified: Bool {
    replyStatus == "answered_unverified" || primary.state == "answered_unverified"
  }

  static func == (lhs: DeskEpisode, rhs: DeskEpisode) -> Bool {
    lhs.id == rhs.id && lhs.title == rhs.title && lhs.status == rhs.status
      && lhs.stageLabel == rhs.stageLabel && lhs.tag == rhs.tag && lhs.mergedCount == rhs.mergedCount
      && lhs.customDraft == rhs.customDraft && lhs.job == rhs.job && lhs.staleReason == rhs.staleReason
      && lhs.blockedBy?.id == rhs.blockedBy?.id && lhs.walReceipt == rhs.walReceipt
      && lhs.feedback == rhs.feedback && lhs.knowledge == rhs.knowledge
      && lhs.members == rhs.members && lhs.timeline.count == rhs.timeline.count
      && lhs.replyStatus == rhs.replyStatus && lhs.unverifiedReplyRef == rhs.unverifiedReplyRef
      && lhs.ownerHasSentToTarget == rhs.ownerHasSentToTarget
      && lhs.ownerHasPostedInTarget == rhs.ownerHasPostedInTarget
  }

  var plainDraftText: String {
    if let customDraft { return customDraft }
    return (draftSegments ?? []).map(\.text).joined()
  }
}

struct DeskCardIntel: Equatable {
  enum Tone { case purple, green, warn, neutral }
  enum QuickAction: Equatable {
    case dispatch(DeskWorker)
    case openWorker(DeskWorker)
    case approve
    case watchPrerequisite(String)
  }
  let signal: String
  let tone: Tone
  let why: String
  let quickLabel: String
  let quickAction: QuickAction
}

struct DeskStrategy: Equatable {
  let headline: String
  let body: String
  let batchIds: [(id: String, title: String, worker: DeskWorker)]
  static func == (lhs: DeskStrategy, rhs: DeskStrategy) -> Bool {
    lhs.headline == rhs.headline && lhs.body == rhs.body && lhs.batchIds.count == rhs.batchIds.count
  }
}

struct DeskPendingUndo: Equatable {
  let id: UUID
  let text: String
  let startedAt: Date
  let duration: TimeInterval
  let isWal: Bool
  let idempotencyKey: String?

  init(
    id: UUID,
    text: String,
    startedAt: Date,
    duration: TimeInterval,
    isWal: Bool,
    idempotencyKey: String? = nil
  ) {
    self.id = id
    self.text = text
    self.startedAt = startedAt
    self.duration = duration
    self.isWal = isWal
    self.idempotencyKey = idempotencyKey
  }
}

public struct DeskRedLineHit: Decodable, Equatable, Sendable {
  public let code: String
  public let reason: String
  public let refs: [String]

  public init(code: String, reason: String, refs: [String] = []) {
    self.code = code
    self.reason = reason
    self.refs = refs
  }

  private enum CodingKeys: String, CodingKey {
    case code, reason, refs
  }

  public init(from decoder: Decoder) throws {
    if let single = try? decoder.singleValueContainer(), let codeStr = try? single.decode(String.self) {
      self.code = codeStr
      self.reason = codeStr
      self.refs = []
      return
    }
    let container = try decoder.container(keyedBy: CodingKeys.self)
    self.code = try container.decode(String.self, forKey: .code)
    self.reason = (try? container.decode(String.self, forKey: .reason)) ?? self.code
    self.refs = (try? container.decode([String].self, forKey: .refs)) ?? []
  }
}

public struct DeskPendingRedLineApproval: Identifiable, Equatable, Sendable {
  public var id: String { idempotencyKey }
  public let episodeId: String
  public let idempotencyKey: String
  public let draftRevision: Int
  public let knowledgeRevisions: [String]
  public let audience: [String]
  public let grantVersion: String
  public let expectedContextRev: Int
  public let targetLabel: String
  public let text: String
  public let redLines: [DeskRedLineHit]
  public let sendMode: String?

  public init(
    episodeId: String,
    idempotencyKey: String,
    draftRevision: Int,
    knowledgeRevisions: [String],
    audience: [String],
    grantVersion: String,
    expectedContextRev: Int,
    targetLabel: String,
    text: String,
    redLines: [DeskRedLineHit],
    sendMode: String? = nil
  ) {
    self.episodeId = episodeId
    self.idempotencyKey = idempotencyKey
    self.draftRevision = draftRevision
    self.knowledgeRevisions = knowledgeRevisions
    self.audience = audience
    self.grantVersion = grantVersion
    self.expectedContextRev = expectedContextRev
    self.targetLabel = targetLabel
    self.text = text
    self.redLines = redLines
    self.sendMode = sendMode
  }
}

struct DeskOutboundMetadata {
  let targetRef: String
  let targetKind: String
  let op: [String: Any]
  let audience: [String]
  let knowledgeRevisions: [String]
  let provenance: [[String: String]]
  let ownerHasSentToTarget: Bool
  let ownerHasPostedInTarget: Bool
}

private struct DeskHealthResponse: Decodable {
  let ok: Bool
}

private struct DeskDraftResponse: Decodable {
  struct Intent: Decodable {
    let idempotencyKey: String
    let draftRevision: Int?
    let state: String?
    let redLines: [DeskRedLineHit]?
    let sendMode: String?
  }
  struct TransportPlan: Decodable {
    let effectiveSendMode: String?
    let undoWindowSec: Int?
  }
  let intent: Intent?
  let idempotencyKey: String?
  let redLines: [DeskRedLineHit]?
  let sendMode: String?
  let transportPlan: TransportPlan?
}

private struct DeskApproveResponse: Decodable {
  struct Intent: Decodable {
    let idempotencyKey: String?
    let state: String?
  }
  let intent: Intent?
  let state: String?
  let receipt: String?
  let deeplink: String?
}

struct DeskOverlay {
  var frozen = false
  var jobs: [String: DeskWorkerJob] = [:]
  var agentLogs: [DeskWorker: [DeskAgentLog]] = SuperAgentStore.isDemoLaunch() ? DeskOverlay.seedLogs() : [:]
  var watchLinks: [DeskEdge] = []
  var dismissedEdges: Set<String> = []
  var confirmedEdges: [String: String] = [:]
  var merges: [(srcId: String, dstId: String)] = []
  var contextRevs: [String: Int] = [:]
  var staleReasons: [String: String] = [:]
  var simulatedMessages: [DeskSimulatedMessage] = []
  var walReceipts: [DeskWalReceipt] = []
  var deferredToEvening: [String] = []
  var readIssues: Set<Int64> = []
  var chiefMessages: [DeskChiefMessage] = []
  var customDrafts: [String: String] = [:]
  var feedback: [String: String] = [:]

  static func seedLogs(now: Date = Date()) -> [DeskWorker: [DeskAgentLog]] {
    [
      .codex: [DeskAgentLog(id: "seed-codex", at: now.addingTimeInterval(-2700), episodeId: "", episodeTitle: "代码与 MR 评审", status: .idle, title: "本机只读评审通道待命", detail: "在待办或关联看板中交给助手预审 MR 后，将基于实时信息生成评审要点并回填草稿。", boundRev: 1)],
      .claude: [DeskAgentLog(id: "seed-claude", at: now.addingTimeInterval(-1800), episodeId: "", episodeTitle: "会话核对与文档", status: .idle, title: "本机核对与起草通道待命", detail: "支持把同一协作对象的多条聊天请求归并核对并生成带引用的回复草稿。", boundRev: 1)],
      .manus: [DeskAgentLog(id: "seed-manus", at: now.addingTimeInterval(-1200), episodeId: "", episodeTitle: "跨系统前置整理", status: .idle, title: "本机前置清单通道待命", detail: "为审批单整理只读前置检查（不代点审批）。", boundRev: 1)],
    ]
  }
}

private struct DeskNoticeRow: Decodable {
  let id: String
  let decisionId: Int
  let project: String?
  let obligationId: String?
  let deliveredAt: Int64
  let reason: String
  let knowledgeRefs: [String]
}
private struct DeskNoticePage: Decodable { let items: [DeskNoticeRow] }

/// Pure clustering and ranking logic, isolated for deterministic unit tests.
enum DeskProjection {
  static func sha256Prefix(_ value: String, length: Int = 12) -> String {
    let digest = SHA256.hash(data: Data(value.utf8))
    return String(digest.map { String(format: "%02x", $0) }.joined().prefix(length))
  }

  static func parseISO(_ raw: String?) -> Date? {
    guard let raw else { return nil }
    let f = ISO8601DateFormatter()
    f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    if let d = f.date(from: raw) { return d }
    let plain = ISO8601DateFormatter()
    plain.formatOptions = [.withInternetDateTime]
    return plain.date(from: raw)
  }

  static func shortTime(_ date: Date) -> String {
    date.formatted(.dateTime.month(.defaultDigits).day(.defaultDigits).hour().minute().locale(Locale(identifier: "zh_CN")))
  }

  static func extractQuotedName(_ label: String) -> String? {
    guard let open = label.firstIndex(of: "「"),
          let close = label[label.index(after: open)...].firstIndex(of: "」") else { return nil }
    let sub = String(label[label.index(after: open)..<close]).trimmingCharacters(in: .whitespacesAndNewlines)
    return sub.isEmpty ? nil : sub
  }

  static func inferredPerson(item: LedgerItem, bucket: DeskCoreBucket, proposal: RuleProposal?) -> String {
    if let proposal {
      if let cp = proposal.conditions.first(where: { $0.leaf.field == "counterparty" }), let name = extractQuotedName(cp.label) {
        return name
      }
      if let conv = proposal.conditions.first(where: { $0.leaf.field == "conversation" }), let name = extractQuotedName(conv.label) {
        return name
      }
    }
    if item.systemOfRecord == "codebase-mr" { return bucket == .waitingOther ? "评审同事" : "研发协作" }
    if item.systemOfRecord == "lark-approval" || item.systemOfRecord.hasSuffix("-approval") { return "外部审批" }
    return "协作对象"
  }

  static func stripTrailingPeriod(_ text: String) -> String {
    var s = text.trimmingCharacters(in: .whitespacesAndNewlines)
    while let last = s.last, last == "。" || last == "." { s.removeLast() }
    return s
  }

  static func latestEvidence(in history: [LedgerItem.Entry]) -> (entry: LedgerItem.Entry, ev: LedgerItem.Evidence)? {
    for entry in history.reversed() {
      if let ev = entry.evidence?.first(where: { $0.kind == "observation" || $0.kind == "event" || $0.kind == "reply" }) {
        return (entry, ev)
      }
    }
    if let last = history.last, let ev = last.evidence?.first { return (last, ev) }
    return nil
  }

  static func obsDisplayNumber(_ ref: String?) -> String? {
    guard let ref, ref.hasPrefix("observation/private/") else { return nil }
    let num = String(ref.dropFirst("observation/private/".count))
    return num.isEmpty ? nil : num
  }

  static func avatar(for sor: String, person: String, status: DeskEpisodeStatus) -> (asset: String?, mono: String, color: Color) {
    if sor == "codebase-mr" { return ("group-q4", "M", Theme.agent) }
    if sor == "lark-approval" {
      return status == .done ? (nil, "审", Theme.green) : ("group-launch", "审", Theme.agent)
    }
    if person == "小林" { return (nil, "林", Color(rgb: 0x8f4736)) }
    if person == "小周" { return (nil, "周", Color(rgb: 0x3b5f8a)) }
    return (nil, String(person.prefix(1)), Avatar.initialColor(person))
  }

  static func rankPending(_ list: [DeskEpisode], mode: DeskSortMode) -> [DeskEpisode] {
    func lev(_ e: DeskEpisode) -> Int {
      if e.systemOfRecord == "codebase-mr" { return 1 }
      if e.mergedCount > 1 { return 2 }
      if e.systemOfRecord == "chat" { return 3 }
      return 4
    }
    func quick(_ e: DeskEpisode) -> Int {
      if e.systemOfRecord == "chat" && e.mergedCount > 1 { return 1 }
      if e.systemOfRecord == "chat" { return 2 }
      if e.systemOfRecord == "codebase-mr" { return 3 }
      return 4
    }
    return list.sorted { a, b in
      if (a.staleReason != nil) != (b.staleReason != nil) { return a.staleReason != nil }
      if mode == .deadline {
        if a.ageHours != b.ageHours { return a.ageHours > b.ageHours }
        return a.id < b.id
      }
      let aReady = a.job?.status == .done ? 0 : 1
      let bReady = b.job?.status == .done ? 0 : 1
      if aReady != bReady { return aReady < bReady }
      let sa = mode == .quick ? quick(a) : lev(a)
      let sb = mode == .quick ? quick(b) : lev(b)
      if sa != sb { return sa < sb }
      if a.ageHours != b.ageHours { return a.ageHours > b.ageHours }
      return a.id < b.id
    }
  }

  static func build(
    page: LedgerPage,
    details: [String: LedgerItem],
    proposals: [String: RuleProposal],
    knowledgeById: [String: DeskKnowledgeSummary],
    noticeKnowledgeByObligation: [String: String],
    noticeKnowledgeByPrefix: [(prefix: String, project: String, id: String)],
    overlay: DeskOverlay,
    now: Date = Date()
  ) -> (episodes: [DeskEpisode], edges: [DeskEdge], mergedSaved: Int) {
    let rows: [(bucket: DeskCoreBucket, item: LedgerItem)] =
      page.pending_me.map { (.pendingMe, $0) }
      + page.waiting_other.map { (.waitingOther, $0) }
      + (page.snoozed ?? []).map { (.snoozed, $0) }
      + page.done_today.map { (.doneToday, $0) }
      + page.life.map { (.life, $0) }

    var order: [String] = []
    var groups: [String: (bucket: DeskCoreBucket, person: String, items: [LedgerItem])] = [:]

    for (bucket, item) in rows {
      let full = details[item.id] ?? item
      let person = inferredPerson(item: full, bucket: bucket, proposal: proposals[item.id])
      let key: String
      if bucket == .pendingMe && full.systemOfRecord == "chat" && person != "协作对象" {
        key = "chat:\(full.project ?? "默认"):\(person)"
      } else {
        key = "single:\(full.id)"
      }
      if groups[key] != nil {
        groups[key]!.items.append(full)
      } else {
        order.append(key)
        groups[key] = (bucket, person, [full])
      }
    }

    func resolveKnowledge(for item: LedgerItem) -> DeskKnowledgeSummary? {
      if let kid = noticeKnowledgeByObligation[item.id], let k = knowledgeById[kid] { return k }
      let head = item.conclusion.components(separatedBy: "·").first?.trimmingCharacters(in: .whitespaces) ?? ""
      if item.systemOfRecord == "lark-approval",
         let hit = noticeKnowledgeByPrefix.first(where: { $0.project == (item.project ?? "") && !head.isEmpty && $0.prefix.contains(head) }),
         let k = knowledgeById[hit.id] {
        return k
      }
      if item.systemOfRecord == "chat", let hit = knowledgeById.values.first(where: { $0.id.contains("聊天") }) {
        return hit
      }
      return nil
    }

    var episodes: [DeskEpisode] = []
    for key in order {
      guard var grp = groups[key] else { continue }
      grp.items.sort {
        (parseISO($0.history.first?.occurredAt) ?? now) < (parseISO($1.history.first?.occurredAt) ?? now)
      }
      let primary = grp.items[0]
      let project = primary.project ?? "默认项目"
      let sor = primary.systemOfRecord
      let id = key.hasPrefix("single:") ? "ep_\(primary.id.prefix(12))" : "ep_grp_\(sha256Prefix(key))"
      let earliest = parseISO(primary.history.first?.occurredAt) ?? now
      let ageHours = max(1, Int((now.timeIntervalSince(earliest) / 3600).rounded()))
      let mergedCount = grp.items.count
      let wal = overlay.walReceipts.first(where: { $0.episodeId == id })
      var status: DeskEpisodeStatus = grp.bucket == .pendingMe ? .pending : grp.bucket == .doneToday ? .done : .watching
      if wal != nil && status == .pending { status = .done }

      let job = overlay.jobs[id]
      let stale = overlay.staleReasons[id]
      let rev = overlay.contextRevs[id] ?? 1
      let kw = resolveKnowledge(for: primary)

      let cleanPrimary = primary.conclusion
        .replacingOccurrences(of: " · 待我评审", with: "")
        .replacingOccurrences(of: " · 待我审批", with: "")
        .replacingOccurrences(of: " · 我在等评审", with: "")
      let title = mergedCount > 1 ? "\(project) · \(grp.person)（\(mergedCount) 项合并）" : "\(project) · \(cleanPrimary)"

      let stageLabel: String
      if wal != nil { stageLabel = "已登记 WAL" }
      else if stale != nil { stageLabel = "上下文变更" }
      else if grp.bucket == .snoozed { stageLabel = "已推迟" }
      else if let job, job.status == .running { stageLabel = "\(job.worker.name) 推进中" }
      else if let job, job.status == .done { stageLabel = "产出待审" }
      else if status == .pending { stageLabel = L10n.text("待处理", "To Do") }
      else if status == .done { stageLabel = L10n.text("已完成", "Completed") }
      else { stageLabel = L10n.text("等待对方", "Waiting") }

      let ownerLabel: String
      if status == .done { ownerLabel = "当前状态：已完结" }
      else if status == .watching {
        if grp.bucket == .snoozed { ownerLabel = "当前状态：本人已推迟" }
        else { ownerLabel = "当前责任人：\(grp.person)" }
      } else if sor == "lark-approval" { ownerLabel = "当前责任人：我（需亲办审批）" }
      else { ownerLabel = "当前责任人：我" }

      let tag: String
      if wal != nil { tag = wal?.provenanceBadge ?? "已登记 WAL" }
      else if stale != nil { tag = "收到新消息 · 待重跑" }
      else if grp.bucket == .snoozed {
        if primary.until?.condition == "system_complete" { tag = "推迟至办结" }
        else if primary.until?.condition == "reply" { tag = "等对方回复" }
        else if let d = parseISO(primary.until?.time) { tag = "推迟至 \(shortTime(d))" }
        else { tag = "已推迟" }
      } else if mergedCount > 1 { tag = "已合并 \(mergedCount) 条 · \(ageHours)h" }
      else { tag = "\(primary.sourceTitle?.zh ?? sor) · \(ageHours)h" }

      var badges: [String] = []
      if sor == "codebase-mr" { badges.append("合并请求") }
      else if sor == "lark-approval" || sor.hasSuffix("-approval") { badges.append(status == .done ? "审批已转交" : "外部审批 · 不代点") }
      else { badges.append("会话请求 \(mergedCount)") }
      if let kw { badges.append("约定 \(kw.hoursLabel)h (v\(kw.revision))") }
      if !primary.offeredReplies.isEmpty { badges.append("含本人追问") }

      let suggested: DeskWorker? = status != .pending ? nil : sor == "codebase-mr" ? .codex : (sor == "lark-approval" || sor.hasSuffix("-approval")) ? .manus : .claude
      let codeHead = primary.conclusion.components(separatedBy: "·").first?.trimmingCharacters(in: .whitespaces) ?? primary.conclusion
      let extLink: (String, String)? = status != .pending ? nil : (sor == "lark-approval" || sor.hasSuffix("-approval"))
        ? ("前往审批系统亲办 \(codeHead) ↗", "遵守 P1 红线：应用内不代点审批。你在审批系统处理完后，Core 将通过 SoR 实查自动完结。")
        : sor == "codebase-mr"
          ? ("前往 Codebase 查看 \(codeHead) ↗", "目标实体：\(primary.entityKey ?? primary.conclusion)")
          : nil

      var wiki: [DeskWikiLine] = grp.items.map { it in
        let latest = it.history.last
        let found = latestEvidence(in: it.history)
        let obsRef = found?.ev.kind == "observation" ? found?.ev.ref : nil
        let msgRef = (found?.ev.kind == "event" || found?.ev.kind == "reply") ? found?.ev.ref : nil
        let cleanReason = stripTrailingPeriod(latest?.reason ?? it.conclusion)
        let itStart = parseISO(it.history.first?.occurredAt) ?? now
        let itAge = max(1, Int((now.timeIntervalSince(itStart) / 3600).rounded()))
        let checked = shortTime(parseISO(latest?.occurredAt) ?? now)
        let text = it.systemOfRecord == "chat"
          ? "\(grp.person) \(itAge) 小时前提出「\(it.conclusion)」，最新记录：\(cleanReason)。"
          : "\(it.conclusion)（\(it.sourceTitle?.zh ?? it.systemOfRecord)），最新状态于 \(checked) 核验：\(cleanReason)。"
        let label = obsDisplayNumber(obsRef).map { "observation #\($0)" }
          ?? (msgRef?.components(separatedBy: "/").last.map { "消息 #\($0)" })
          ?? it.systemOfRecord
        return DeskWikiLine(id: it.id, text: text, refLabel: label, item: it, entry: found?.entry, observationRef: obsRef, messageRef: msgRef)
      }
      if let kw, status == .pending {
        wiki.append(DeskWikiLine(
          id: "kw-\(kw.id)-\(kw.revision)",
          text: "适用项目约定「\(kw.id)」当前为 \(kw.hoursLabel) 小时（第 \(kw.revision) 版，来源 \(kw.version.source.anchor)）。",
          refLabel: "知识 @v\(kw.revision)",
          item: nil, entry: nil, observationRef: nil, messageRef: nil
        ))
      }

      var timeline: [DeskTimelineRow] = []
      for it in grp.items {
        for (idx, h) in it.history.enumerated() {
          let ev = h.evidence?.first
          let obsRef = ev?.kind == "observation" ? ev?.ref : nil
          let msgRef = (ev?.kind == "event" || ev?.kind == "reply") ? ev?.ref : nil
          let dt = parseISO(h.occurredAt) ?? now
          timeline.append(DeskTimelineRow(
            id: "\(it.id)-\(idx)-\(h.occurredAt)",
            at: dt,
            actor: it.systemOfRecord == "chat" ? grp.person : (it.sourceTitle?.zh ?? it.systemOfRecord),
            kind: h.state == "done" ? "完结" : obsRef != nil ? "实查" : "消息",
            text: mergedCount > 1 ? "\(it.conclusion)：\(stripTrailingPeriod(h.reason))" : stripTrailingPeriod(h.reason),
            item: it, entry: h, observationRef: obsRef, messageRef: msgRef
          ))
        }
      }
      for sm in overlay.simulatedMessages where sm.episodeId == id {
        timeline.append(DeskTimelineRow(id: sm.id, at: sm.at, actor: sm.author, kind: "新消息", text: sm.text, item: nil, entry: nil, observationRef: nil, messageRef: nil))
      }
      if let job, job.status == .done || job.status == .stale {
        timeline.append(DeskTimelineRow(id: job.id, at: job.finishedAt ?? job.startedAt, actor: job.worker.name, kind: job.status == .stale ? "已过期" : "备料", text: job.summary, item: nil, entry: nil, observationRef: nil, messageRef: nil))
      }
      if let wal {
        timeline.append(DeskTimelineRow(id: wal.id, at: wal.recordedAt, actor: "我", kind: "WAL", text: "\(wal.provenanceBadge ?? "〔manual〕") 批准外发草稿（幂等键 \(wal.idempotencyKey.prefix(8))）", item: nil, entry: nil, observationRef: nil, messageRef: nil))
      }
      timeline.sort { $0.at < $1.at }

      let firstFound = latestEvidence(in: primary.history)
      let firstObs = firstFound?.ev.kind == "observation" ? firstFound?.ev.ref : nil
      let firstMsg = (firstFound?.ev.kind == "event" || firstFound?.ev.kind == "reply") ? firstFound?.ev.ref : nil

      var draft: [DeskDraftSegment]? = nil
      if status == .pending {
        if sor == "codebase-mr" {
          let obsCite = DeskCitation(id: "obs-mr", kind: "业务查证", label: "Codebase · #\(obsDisplayNumber(firstObs) ?? "live")", detail: "\(primary.conclusion)（来自本机 Core 实查）", knowledge: nil, obligationItem: primary, historyEntry: firstFound?.entry, observationRef: firstObs, messageRef: nil)
          if let job, job.status == .done {
            let jobCite = DeskCitation(id: "job-mr", kind: "Codex 备料", label: "\(job.id.prefix(10)) · rev.\(job.boundRev)", detail: job.summary, knowledge: nil, obligationItem: nil, historyEntry: nil, observationRef: nil, messageRef: nil)
            draft = [
              .init(id: "s1", text: "我已完成 ", citation: nil),
              .init(id: "s2", text: codeHead, citation: obsCite),
              .init(id: "s3", text: " 预审，", citation: nil),
              .init(id: "s4", text: "核心改动与边界检查已整理完毕", citation: jobCite),
              .init(id: "s5", text: "；建议补一条超时重试上限断言，确认后我直接 Approve。", citation: nil),
            ]
          } else {
            draft = [
              .init(id: "s1", text: "收到，", citation: nil),
              .init(id: "s2", text: codeHead, citation: obsCite),
              .init(id: "s3", text: " 我先安排 Codex 只读预审 diff 与边界用例，稍后同步评审结论。", citation: nil),
            ]
          }
        } else if sor == "lark-approval" || sor.hasSuffix("-approval") {
          let aprCite = DeskCitation(id: "obs-apr", kind: "审批实查", label: "\(sor) · #\(obsDisplayNumber(firstObs) ?? "live")", detail: "\(primary.conclusion)（不代点审批，需本人亲办）", knowledge: nil, obligationItem: primary, historyEntry: firstFound?.entry, observationRef: firstObs, messageRef: nil)
          var segs: [DeskDraftSegment] = [
            .init(id: "a1", text: "单据 ", citation: nil),
            .init(id: "a2", text: codeHead, citation: aprCite),
            .init(id: "a3", text: job?.status == .done ? " 前置核对已完成，" : " 我已收到，", citation: nil),
          ]
          if let kw {
            let kwCite = DeskCitation(id: "kw-apr", kind: "签名知识", label: "\(kw.id)@v\(kw.revision)", detail: kw.excerpt?.text ?? "当前值 \(kw.hoursLabel) 小时", knowledge: kw, obligationItem: nil, historyEntry: nil, observationRef: nil, messageRef: nil)
            segs.append(.init(id: "a4", text: "按咱们 ", citation: nil))
            segs.append(.init(id: "a5", text: "\(kw.hoursLabel) 小时审批约定", citation: kwCite))
            segs.append(.init(id: "a6", text: "，", citation: nil))
          }
          segs.append(.init(id: "a7", text: "确认前置变更后我去审批系统里处理。", citation: nil))
          draft = segs
        } else {
          let topics = grp.items.map { "「\($0.conclusion)」" }.joined(separator: "与")
          let msgCite = DeskCitation(id: "msg-p", kind: "消息原文", label: "\(grp.person) · \(mergedCount) 条", detail: grp.items.map { stripTrailingPeriod($0.history.first?.reason ?? $0.conclusion) }.joined(separator: " / "), knowledge: nil, obligationItem: primary, historyEntry: firstFound?.entry, observationRef: nil, messageRef: firstMsg)
          let mid = job?.status == .done
            ? (rev > 1 ? " 已基于最新消息重新预核完成，口径一致，" : " 已先做只读预核，待补齐最新链接后")
            : " 我合并一起看。方便的话把最新材料链接发我一下，"
          var segs: [DeskDraftSegment] = [
            .init(id: "c1", text: "\(grp.person)，", citation: nil),
            .init(id: "c2", text: topics, citation: msgCite),
            .init(id: "c3", text: mid, citation: nil),
          ]
          if let kw {
            let kwCite = DeskCitation(id: "kw-chat", kind: "签名知识", label: "\(kw.id)@v\(kw.revision)", detail: kw.excerpt?.text ?? "当前值 \(kw.hoursLabel) 小时", knowledge: kw, obligationItem: nil, historyEntry: nil, observationRef: nil, messageRef: nil)
            segs.append(.init(id: "c4", text: "按咱们 ", citation: nil))
            segs.append(.init(id: "c5", text: "\(kw.hoursLabel) 小时约定", citation: kwCite))
            segs.append(.init(id: "c6", text: "，", citation: nil))
          }
          segs.append(.init(id: "c7", text: "今天下班前给你明确结论。", citation: nil))
          draft = segs
        }
      }

      let av = avatar(for: sor, person: grp.person, status: status)
      let slaHours = max(1, kw?.hours ?? 48)
      let urgency = status == .done ? 0.08 : status == .watching ? 0.3 : min(0.98, max(0.35, Double(ageHours) / slaHours * 0.9))

      episodes.append(DeskEpisode(
        id: id, title: title, project: project, person: grp.person, ownerLabel: ownerLabel,
        status: status, coreBucket: grp.bucket, stageLabel: stageLabel, tag: tag,
        ageHours: ageHours, urgency: urgency, mergedCount: mergedCount,
        primary: primary, members: grp.items, systemOfRecord: sor,
        assetIcon: av.asset, monogram: av.mono, monogramColor: av.color,
        subBadges: badges, suggestedWorker: suggested, externalLink: extLink,
        knowledge: kw, wiki: wiki, draftSegments: draft, customDraft: overlay.customDrafts[id],
        targetLabel: L10n.text("发送至 · \(sor == "chat" ? grp.person : project)", "To · \(sor == "chat" ? grp.person : project)"),
        job: job, staleReason: stale, blockedBy: nil, contextRev: rev,
        walReceipt: wal, feedback: overlay.feedback[id], timeline: timeline, isManualMerge: false
      ))
    }

    // Apply user manual canvas merges
    for m in overlay.merges {
      guard m.srcId != m.dstId,
            let sIdx = episodes.firstIndex(where: { $0.id == m.srcId }),
            let dIdx = episodes.firstIndex(where: { $0.id == m.dstId }) else { continue }
      let src = episodes[sIdx]
      let tail = src.title.components(separatedBy: "·").last?.trimmingCharacters(in: .whitespaces) ?? src.title
      episodes[dIdx].title += " + \(tail)"
      episodes[dIdx].mergedCount += src.mergedCount
      episodes[dIdx].members.append(contentsOf: src.members)
      for b in src.subBadges where !episodes[dIdx].subBadges.contains(b) { episodes[dIdx].subBadges.append(b) }
      episodes[dIdx].wiki.append(contentsOf: src.wiki)
      episodes[dIdx].timeline.append(contentsOf: src.timeline)
      episodes[dIdx].timeline.sort { $0.at < $1.at }
      episodes[dIdx].isManualMerge = true
      episodes.remove(at: sIdx)
    }

    // Resolve conditional Watch prerequisites (auto-wake if prerequisite closed!)
    for wl in overlay.watchLinks where wl.kind == .watch {
      guard let from = episodes.first(where: { $0.id == wl.from }),
            let toIdx = episodes.firstIndex(where: { $0.id == wl.to }) else { continue }
      if from.status == .done {
        episodes[toIdx].blockedBy = nil
        if episodes[toIdx].coreBucket == .pendingMe && episodes[toIdx].walReceipt == nil {
          episodes[toIdx].status = .pending
          episodes[toIdx].stageLabel = "前置已完结"
        }
      } else {
        episodes[toIdx].blockedBy = (from.id, from.title)
        if episodes[toIdx].status == .pending {
          episodes[toIdx].status = .watching
          episodes[toIdx].stageLabel = "待前置完成"
          episodes[toIdx].ownerLabel = L10n.text("当前状态：等待前置事项完成", "Status: Waiting on prerequisite")
        }
      }
    }

    // Edges: watch -> deterministic solid (symmetric!) -> AI candidate dashed
    var edges: [DeskEdge] = []
    var seen: Set<String> = []
    let liveIds = Set(episodes.map(\.id))
    func addEdge(_ e: DeskEdge) {
      guard e.from != e.to, liveIds.contains(e.from), liveIds.contains(e.to),
            !overlay.dismissedEdges.contains(e.id) else { return }
      let pair = "\(e.from)->\(e.to)"
      guard seen.insert(pair).inserted else { return }
      edges.append(e)
    }
    for wl in overlay.watchLinks { addEdge(wl) }
    for i in 0..<episodes.count {
      for j in (i + 1)..<episodes.count {
        let a = episodes[i], b = episodes[j]
        if a.systemOfRecord == "codebase-mr" && b.systemOfRecord == "codebase-mr" && a.project == b.project {
          addEdge(.init(id: "solid-mr-\(a.id)-\(b.id)", from: a.id, to: b.id, kind: .solid, label: "同仓库 MR"))
        } else if a.systemOfRecord == "lark-approval" && b.systemOfRecord == "lark-approval" && a.project == b.project {
          addEdge(.init(id: "solid-apr-\(a.id)-\(b.id)", from: a.id, to: b.id, kind: .solid, label: "同审批定义"))
        } else if a.project == b.project &&
          ((a.systemOfRecord == "chat" && b.systemOfRecord == "lark-approval" && (b.status == .pending || b.blockedBy != nil))
            || (b.systemOfRecord == "chat" && a.systemOfRecord == "lark-approval" && (a.status == .pending || a.blockedBy != nil))) {
          addEdge(.init(id: "solid-proj-\(a.id)-\(b.id)", from: a.id, to: b.id, kind: .solid, label: "同项目 · \(a.project)"))
        }
      }
    }
    if let pendingMr = episodes.first(where: { $0.systemOfRecord == "codebase-mr" && $0.status == .pending }),
       let pendingApr = episodes.first(where: { $0.systemOfRecord == "lark-approval" && ($0.status == .pending || $0.blockedBy?.id == pendingMr.id) }),
       !overlay.watchLinks.contains(where: { $0.from == pendingMr.id && $0.to == pendingApr.id }) {
      let cid = "cand-\(pendingMr.id)-\(pendingApr.id)"
      if let confirmed = overlay.confirmedEdges[cid] {
        addEdge(.init(id: cid, from: pendingMr.id, to: pendingApr.id, kind: .solid, label: confirmed))
      } else {
        addEdge(.init(id: cid, from: pendingMr.id, to: pendingApr.id, kind: .dashed, label: "AI 候选 · 可设为阻塞触发"))
      }
    }

    let rawPendingCount = page.pending_me.count
    let clusteredPending = episodes.filter { $0.coreBucket == .pendingMe }.count
    return (episodes, edges, max(0, rawPendingCount - clusteredPending))
  }

  static func intel(for ep: DeskEpisode, allPending: [DeskEpisode], mode: DeskSortMode, frozen: Bool) -> DeskCardIntel {
    let mrPending = allPending.first(where: { $0.systemOfRecord == "codebase-mr" })
    let aprPending = allPending.first(where: { $0.systemOfRecord == "lark-approval" })
    if ep.staleReason != nil {
      return .init(signal: "新消息已暂停", tone: .warn, why: "\(ep.person)发来新变更，旧草稿已拦截", quickLabel: "重跑 \((ep.suggestedWorker ?? .claude).name)", quickAction: .dispatch(ep.suggestedWorker ?? .claude))
    }
    if let job = ep.job, job.status == .running {
      return .init(signal: "\(job.worker.name) 备料中…", tone: .purple, why: "后台只读运行，不阻塞处理其他项", quickLabel: "看执行日志", quickAction: .openWorker(job.worker))
    }
    if let job = ep.job, job.status == .done {
      return .init(signal: L10n.text("草稿已更新", "Draft updated"), tone: .green, why: L10n.text("已填入最新核对结果，确认后即可发送", "Updated with latest findings; ready to send"), quickLabel: frozen ? L10n.text("已暂停", "Paused") : L10n.text("确认发送", "Confirm & Send"), quickAction: .approve)
    }
    if ep.systemOfRecord == "codebase-mr" {
      return .init(
        signal: aprPending != nil ? "关键前置 · 解锁审批" : "仅差本人评审",
        tone: .purple,
        why: mode == .quick ? "需代码预审 · 建议先派 Codex" : (aprPending != nil ? "审完可顺带解锁同窗口前置审批" : "等待本人有效审批结论"),
        quickLabel: "派 Codex 预审",
        quickAction: .dispatch(.codex)
      )
    }
    if ep.mergedCount > 1 {
      return .init(
        signal: "已合并 \(ep.mergedCount) → 1 条",
        tone: .green,
        why: mode == .quick ? "快速回复 · 1 次收口 \(ep.mergedCount) 项" : "已把 \(ep.person) 的 \(ep.mergedCount) 条请求合写 1 份草稿",
        quickLabel: "派 Claude 预核",
        quickAction: .dispatch(.claude)
      )
    }
    if ep.systemOfRecord == "lark-approval" {
      if let mrPending {
        return .init(signal: "受 MR 牵制", tone: .neutral, why: "可先挂条件 Watch，等 MR 完结再唤醒", quickLabel: "等 MR 完结后提醒", quickAction: .watchPrerequisite(mrPending.id))
      }
      return .init(signal: "需亲办审批", tone: .neutral, why: "不代点审批，需前往审批系统亲办", quickLabel: "派 Manus 预检", quickAction: .dispatch(.manus))
    }
    return .init(signal: "已逾 \(ep.ageHours)h", tone: .neutral, why: mode == .quick ? "单条会话请求 · 可直接预核回复" : "来自 \(ep.person) 的未结请求", quickLabel: "派 Claude 预核", quickAction: .dispatch(.claude))
  }

  static func strategy(pending: [DeskEpisode], mode: DeskSortMode, mergedSaved: Int) -> DeskStrategy {
    guard !pending.isEmpty else {
      return .init(headline: L10n.text("当前待处理事项已全部清空", "All caught up — 0 open tasks"), body: L10n.text("后台正按约定安静跟进，有新进展或到期前不会打扰你。", "Monitoring updates quietly; we will only notify you when needed."), batchIds: [])
    }
    let batch = pending.compactMap { ep -> (String, String, DeskWorker)? in
      guard ep.job == nil, let w = ep.suggestedWorker, w == .codex || w == .claude else { return nil }
      return (ep.id, ep.title, w)
    }.prefix(3)
    if let stale = pending.first(where: { $0.staleReason != nil }) {
      let short = stale.title.components(separatedBy: "·").last?.trimmingCharacters(in: .whitespaces) ?? stale.title
      return .init(headline: "先重跑：\(short)", body: "感知层刚收到新变更，已暂停旧草稿并将其提到首位。", batchIds: [])
    }
    let running = pending.filter { $0.job?.status == .running }
    if !running.isEmpty {
      var names: [String] = []
      for e in running {
        if let n = e.job?.worker.name, !names.contains(n) { names.append(n) }
      }
      let other = pending.first(where: { $0.job?.status != .running })
      let body = other.map { "趁执行间隙，可以先看「\($0.title.components(separatedBy: "·").last?.trimmingCharacters(in: .whitespaces) ?? $0.title)」。" }
        ?? "备料完成后会自动回填进草稿。"
      return .init(headline: "\(names.joined(separator: "、")) 正在后台备料", body: body, batchIds: [])
    }
    let ready = pending.filter { $0.job?.status == .done }
    if ready.count == pending.count {
      return .init(headline: L10n.text("\(ready.count) 项草稿已准备就绪", "\(ready.count) drafts ready to send"), body: L10n.text("依次核对原文来源即可确认发送（演示环境不实际外发）。", "Review sources and confirm sending."), batchIds: [])
    }
    if let first = ready.first {
      let short = first.title.components(separatedBy: "·").last?.trimmingCharacters(in: .whitespaces) ?? first.title
      return .init(headline: L10n.text("\(ready.count) 项已就绪，可优先发送", "\(ready.count) ready — review & send"), body: L10n.text("「\(short)」已完成核对，可直接确认发送。", "\"\(short)\" has been verified and is ready to send."), batchIds: Array(batch))
    }
    let top = pending[0]
    let short = top.title.components(separatedBy: "·").last?.trimmingCharacters(in: .whitespaces) ?? top.title
    switch mode {
    case .quick:
      return .init(headline: "先清最快的一项：\(short)", body: "已按处理轻重重排，合并后的请求一次回复即可收口。", batchIds: Array(batch))
    case .deadline:
      return .init(headline: "最长已等待 \(top.ageHours) 小时", body: "已按最早发起时间排序；也可切「解阻塞」优先打通前置。", batchIds: Array(batch))
    case .leverage:
      let body = mergedSaved > 0
        ? "已将同人重复请求自动合并（省 \(mergedSaved) 条）；可一键并行预跑只读备料。"
        : "已按前置依赖与就绪度排序。"
      return .init(headline: "建议先办 \(short)", body: body, batchIds: Array(batch))
    }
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

  static func refComponents(_ raw: String) -> (platform: String, tenant: String, kind: String, nativeId: String)? {
    guard isValidRef(raw) else { return nil }
    let parts = raw.split(separator: "/", omittingEmptySubsequences: false)
    let platform = String(parts[0].dropFirst(4))
    return (platform, String(parts[1]), String(parts[2]), String(parts[3]))
  }

  static func toParticipantRef(_ raw: String, platform: String = "channel", tenant: String = "local") -> String? {
    let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else { return nil }
    if isValidRef(trimmed, kind: "participant") { return trimmed }
    let allowed = CharacterSet.alphanumerics.union(CharacterSet(charactersIn: "-._~"))
    let encoded = trimmed.addingPercentEncoding(withAllowedCharacters: allowed) ?? ""
    guard !encoded.isEmpty else { return nil }
    return "ref:\(platform)/\(tenant)/participant/\(encoded)"
  }

  static func outboundMetadata(for ep: DeskEpisode, proposal: RuleProposal?) -> DeskOutboundMetadata {
    let sanitizedId = ep.primary.id.replacingOccurrences(of: "[^A-Za-z0-9_-]", with: "_", options: .regularExpression)
    let convLeaf = proposal?.conditions.first(where: { $0.leaf.field == "conversation" })
    let convLeafRef: String? = {
      guard let leaf = convLeaf, case .one(let value) = leaf.leaf.value, isValidRef(value, kind: "conversation") else { return nil }
      return value
    }()
    let sourceNameConvRef = ep.primary.sourceNames?.keys.sorted().first(where: { isValidRef($0, kind: "conversation") })
    let entityConvRef = ep.primary.entityKey.flatMap { isValidRef($0, kind: "conversation") ? $0 : nil }
    let targetRef = entityConvRef ?? convLeafRef ?? sourceNameConvRef ?? "ref:channel/local/conversation/\(sanitizedId.isEmpty ? "unknown" : sanitizedId)"
    let targetParts = refComponents(targetRef)
    let platform = targetParts?.platform ?? "channel"
    let tenant = targetParts?.tenant ?? "local"

    let participantKeysFromSourceNames = (ep.primary.sourceNames?.keys.sorted() ?? []).filter {
      isValidRef($0, kind: "participant") && $0 != ep.primary.owner
    }
    let convLabelLower = (convLeaf?.label ?? "").lowercased()
    let targetNativeLower = (targetParts?.nativeId ?? "").lowercased()
    let targetKind: String
    if convLabelLower.contains("topic") || convLabelLower.contains("thread") || convLabelLower.contains("话题")
      || targetNativeLower.contains("topic") || targetNativeLower.contains("thread") {
      targetKind = "topic"
    } else if (convLabelLower.contains("group") || convLabelLower.contains("群"))
      && !convLabelLower.contains("单聊") && !convLabelLower.contains("私聊") {
      targetKind = "group"
    } else if targetNativeLower.contains("group") || targetNativeLower.hasPrefix("oc_grp") {
      targetKind = "group"
    } else if participantKeysFromSourceNames.count > 1 {
      targetKind = "group"
    } else if ep.systemOfRecord == "codebase-mr" || ep.systemOfRecord == "lark-approval"
      || ep.title.contains("群") || ep.person.contains("群") || ep.person == "评审同事" || ep.person == "研发协作" {
      targetKind = "group"
    } else {
      targetKind = "dm"
    }

    let text = ep.plainDraftText
    let wikiMsgRef = ep.wiki.compactMap(\.messageRef).first(where: { isValidRef($0, kind: "message") })
    let historyMsgRef = ep.primary.history.reversed()
      .flatMap { $0.evidence ?? [] }
      .map(\.ref)
      .first(where: { isValidRef($0, kind: "message") })
    let replyMessageRef = wikiMsgRef ?? historyMsgRef
    let op: [String: Any]
    if let replyMessageRef {
      op = ["kind": "reply", "text": text, "target": replyMessageRef]
    } else {
      op = ["kind": "send", "text": text]
    }

    var audienceSet = Set<String>()
    if let cpLeaf = proposal?.conditions.first(where: { $0.leaf.field == "counterparty" }) {
      switch cpLeaf.leaf.value {
      case .one(let v):
        if let ref = toParticipantRef(v, platform: platform, tenant: tenant) { audienceSet.insert(ref) }
      case .many(let arr):
        for v in arr {
          if let ref = toParticipantRef(v, platform: platform, tenant: tenant) { audienceSet.insert(ref) }
        }
      }
    }
    for key in participantKeysFromSourceNames {
      audienceSet.insert(key)
    }
    if let waitingFor = ep.primary.waitingFor,
       let ref = toParticipantRef(waitingFor, platform: platform, tenant: tenant) {
      audienceSet.insert(ref)
    }
    if audienceSet.isEmpty {
      let fallbackName = ep.person.trimmingCharacters(in: .whitespacesAndNewlines)
      let fallback = fallbackName.isEmpty ? ep.primary.id : fallbackName
      if let ref = toParticipantRef(fallback, platform: platform, tenant: tenant) {
        audienceSet.insert(ref)
      }
    }
    let audience = audienceSet.sorted()

    let knowledgeRevisions: [String] = ep.knowledge.map { ["\($0.id)@\($0.revision)"] } ?? []

    var provenance: [[String: String]] = []
    var seenProv = Set<String>()
    func appendProv(kind: String, ref: String, sensitivity: String) {
      let cleanRef = ref.trimmingCharacters(in: .whitespacesAndNewlines)
      guard !cleanRef.isEmpty else { return }
      let normKind = kind == "conversation" ? "conversation" : "entity"
      let normSens = ["normal", "l4", "unknown"].contains(sensitivity) ? sensitivity : "unknown"
      let key = "\(normKind)\0\(cleanRef)\0\(normSens)"
      if seenProv.insert(key).inserted {
        provenance.append([
          "kind": normKind,
          "ref": cleanRef,
          "sensitivity": normSens,
        ])
      }
    }

    for member in ep.members {
      if let ek = member.entityKey?.trimmingCharacters(in: .whitespacesAndNewlines), !ek.isEmpty {
        let k = isValidRef(ek, kind: "conversation") ? "conversation" : "entity"
        appendProv(kind: k, ref: ek, sensitivity: "unknown")
      } else {
        appendProv(kind: "entity", ref: member.id, sensitivity: "unknown")
      }
    }
    if let kw = ep.knowledge {
      appendProv(kind: "entity", ref: "knowledge/\(kw.id)@\(kw.revision)", sensitivity: "unknown")
    }
    if provenance.isEmpty {
      let k = isValidRef(targetRef, kind: "conversation") ? "conversation" : "entity"
      appendProv(kind: k, ref: targetRef, sensitivity: "unknown")
    }

    // Fail closed to false (triggers first_contact 2-tap red-line confirmation) when unknown.
    let ownerHasSentToTarget = ep.ownerHasSentToTarget ?? false
    let ownerHasPostedInTarget = ep.ownerHasPostedInTarget ?? false

    return DeskOutboundMetadata(
      targetRef: targetRef,
      targetKind: targetKind,
      op: op,
      audience: audience,
      knowledgeRevisions: knowledgeRevisions,
      provenance: provenance,
      ownerHasSentToTarget: ownerHasSentToTarget,
      ownerHasPostedInTarget: ownerHasPostedInTarget
    )
  }
}

@MainActor
public final class DeskStore: ObservableObject {
  let api: CoreReadClient
  private weak var inbox: CoreInbox?

  @Published public var subView: DeskSubView = .queue
  @Published public var sortMode: DeskSortMode = .leverage
  @Published public var canvasAxis: DeskCanvasAxis = .project
  @Published public var selectedId: String?
  @Published public var shieldOpen = false
  @Published public var ruleTipDismissed = false
  @Published public var privacyMasked = false
  @Published public var chiefUnread = true
  @Published public var paletteOpen = false
  @Published public var walSheetOpen = false
  @Published public var paperWindowId: Int64?
  @Published public var pulseNodeId: String?

  @Published private(set) var episodes: [DeskEpisode] = []
  @Published private(set) var edges: [DeskEdge] = []
  @Published private(set) var briefings: [BriefingPage.Window] = []
  @Published private(set) var rules: [RuleSummary] = []
  @Published private(set) var knowledge: [String: DeskKnowledgeSummary] = [:]
  @Published private(set) var rawPendingCount = 0
  @Published private(set) var mergedSaved = 0
  @Published private(set) var verificationIncomplete = false
  @Published private(set) var loading = false
  @Published private(set) var errorMessage: String?
  @Published private(set) var overlay = DeskOverlay()
  @Published private(set) var pendingUndo: DeskPendingUndo?
  @Published private(set) var undoProgress: Double = 1.0
  @Published public private(set) var deskView: DeskApiResponse?
  @Published public private(set) var deskPendingMe: [DeskApiCard] = []
  @Published public private(set) var deskWaitingOther: [DeskApiCard] = []
  @Published public private(set) var deskBriefItems: [DeskApiBriefItem] = []
  @Published public private(set) var suppressedCount = 0
  @Published public private(set) var openLoops: [OpenLoopRecord] = []
  @Published public private(set) var morningNote: MorningNote?
  @Published public private(set) var proposals: [LearningProposal] = []
  @Published public private(set) var dreamRuns: [DreamRun] = []

  /// R7: Enforces 1-conversation 1-live-card semantics across Desk active loop cards.
  public var activeOpenLoopCards: [DeskApiCard] {
    var seenKeys = Set<String>()
    var out: [DeskApiCard] = []
    for card in deskPendingMe {
      let convKey = (card.entityKey?.isEmpty == false ? card.entityKey : nil)
        ?? (card.stream?.isEmpty == false ? card.stream : nil)
        ?? card.id
      if seenKeys.insert(convKey).inserted {
        out.append(card)
      }
    }
    return out
  }
  @Published public private(set) var latestDreamBrief: DreamBriefSummary?
  @Published public private(set) var dreamDiffs: [String: String] = [:]
  @Published public private(set) var memoryPaused = false
  @Published private(set) var quickMutes: [SuperAgentMute] = []
  @Published private(set) var ownerMemory: [SuperAgentMemoryRecord] = []
  @Published private(set) var latestDigest: SuperAgentDigest?
  @Published private(set) var chiefThinking = false
  @Published public private(set) var coreApiReady = false
  @Published public private(set) var pendingRedLineApproval: DeskPendingRedLineApproval?
  @Published public var superAgentToast: String?
  @Published public var ownerSensitivityL4: Bool = {
    if UserDefaults.standard.object(forKey: "superagent.ownerSensitivityL4") == nil { return true }
    return UserDefaults.standard.bool(forKey: "superagent.ownerSensitivityL4")
  }() {
    didSet {
      UserDefaults.standard.set(ownerSensitivityL4, forKey: "superagent.ownerSensitivityL4")
      if let sa = inbox?.loadedSuperAgent, sa.ownerSensitivityL4 != ownerSensitivityL4 {
        sa.ownerSensitivityL4 = ownerSensitivityL4
      }
    }
  }
  @Published public var chiefSessionId: String = UUID().uuidString.lowercased()
  @Published public private(set) var chiefOfflineError: String?
  private var reportedVisibleIntentKeys: Set<String> = []

  public var resolvedChiefSensitivity: String {
    let l4 = inbox?.loadedSuperAgent?.ownerSensitivityL4 ?? ownerSensitivityL4
    return l4 ? "l4" : "normal"
  }

  public var isDemoMode: Bool {
    inbox?.loadedSuperAgent?.demoMode ?? SuperAgentStore.isDemoLaunch()
  }
  public var activeDreamBrief: DreamBriefSummary? {
    if let latestDreamBrief { return latestDreamBrief }
    guard let item = deskBriefItems.first(where: { $0.kind == "dream" }) else { return nil }
    return DreamBriefSummary(
      dreamId: item.id,
      pagesUpdated: Self.extractPageCount(from: item.title),
      summaryText: item.title,
      status: "committed",
      diffSummary: item.reason,
      createdAt: nil
    )
  }

  private var lastPage: LedgerPage?
  private var lastDetails: [String: LedgerItem] = [:]
  private var lastProposals: [String: RuleProposal] = [:]
  private var noticeKnowledgeByObl: [String: String] = [:]
  private var noticeKnowledgeByPrefix: [(prefix: String, project: String, id: String)] = []
  private var undoTask: Task<Void, Never>?
  private var undoCommit: (@MainActor () async -> Void)?
  private var undoCancel: (@MainActor () async -> Void)?
  private var refreshGeneration = UUID()

  public var pendingCount: Int { episodes.filter { $0.status == .pending }.count }
  public var runningCount: Int { episodes.filter { $0.job?.status == .running }.count }
  public var walCount: Int { overlay.walReceipts.count }
  public var frozen: Bool { overlay.frozen }
  public var latestBriefingLabel: String? {
    guard let first = briefings.first else { return nil }
    return first.stamp(first.slot, english: false)
  }

  public func workerStatus(_ worker: DeskWorker) -> (text: String, running: Bool) {
    if let ep = episodes.first(where: { $0.job?.worker == worker }) {
      switch ep.job?.status {
      case .running: return ("只读备料中…", true)
      case .stale: return ("输入已过期 · 待重跑", false)
      case .done: return ("产出待审", false)
      default: break
      }
    }
    return ("待命", false)
  }

  init(client: CoreReadClient, inbox: CoreInbox? = nil) {
    self.api = client
    self.inbox = inbox
  }

  public func refresh() async {
    let gen = UUID()
    refreshGeneration = gen
    loading = true
    defer { if refreshGeneration == gen { loading = false } }
    do {
      let page: LedgerPage = try await api.request(["api", "ledger"])
      guard refreshGeneration == gen, !Task.isCancelled else { return }

      var details: [String: LedgerItem] = [:]
      var proposals: [String: RuleProposal] = [:]
      for item in page.items {
        if let d: LedgerItem = try? await api.request(["api", "obligations", item.id]) {
          details[item.id] = d
        }
        if ["pending_me", "waiting_other", "snoozed"].contains(item.state),
           let rp: RuleProposal = try? await api.request(["api", "obligations", item.id, "rule"]) {
          proposals[item.id] = rp
        }
      }
      let ruleList: RuleList? = try? await api.request(["api", "rules"])
      let briefPage: BriefingPage? = try? await api.request(["api", "briefings"])
      let noticePage: DeskNoticePage? = try? await api.request(["api", "notifications"])

      var oblMap: [String: String] = [:]
      var prefList: [(String, String, String)] = []
      var kIds = Set<String>()
      for row in noticePage?.items ?? [] {
        for raw in row.knowledgeRefs {
          let kid = KnowledgeReference(raw)?.id ?? raw
          kIds.insert(kid)
          if let oid = row.obligationId, !oid.isEmpty, oblMap[oid] == nil { oblMap[oid] = kid }
          if let proj = row.project { prefList.append((row.reason, proj, kid)) }
        }
      }
      var kMap: [String: DeskKnowledgeSummary] = [:]
      for kid in kIds {
        if let kw = try? await api.knowledge(kid, revision: nil),
           kw.valueKind == "duration_ms", let ms = Double(kw.version.value), ms > 0 {
          let hrs = (ms / 3_600_000 * 10).rounded() / 10
          kMap[kid] = DeskKnowledgeSummary(id: kw.version.id, version: kw.version, revision: kw.version.revision, project: kw.version.project, hours: hrs, canEdit: kw.canEdit, excerpt: kw.excerpt)
        }
      }
      guard refreshGeneration == gen, !Task.isCancelled else { return }
      lastPage = page
      lastDetails = details
      lastProposals = proposals
      noticeKnowledgeByObl = oblMap
      noticeKnowledgeByPrefix = prefList
      knowledge = kMap
      rules = ruleList?.items ?? []
      briefings = briefPage?.windows ?? []
      rawPendingCount = page.pending_me.count
      verificationIncomplete = page.verificationIncomplete == true
      coreApiReady = true
      errorMessage = nil
      syncCoreToSuperAgent()
      reproject()
      syncSuperAgentStaleness()
      await refreshSuperAgent()
    } catch {
      guard refreshGeneration == gen, !Task.isCancelled else { return }
      errorMessage = error.localizedDescription
    }
  }

  public func ensureCoreApiReady() async -> Bool {
    if coreApiReady {
      syncCoreToSuperAgent()
      return true
    }
    guard let health: DeskHealthResponse = try? await api.request(["api", "health"]), health.ok else {
      return false
    }
    coreApiReady = true
    syncCoreToSuperAgent()
    return true
  }

  public func syncCoreToSuperAgent() {
    guard let sa = inbox?.loadedSuperAgent else { return }
    if !sa.isCoreAPIConfigured,
       let url = URL(string: api.baseURLString),
       let envToken = ProcessInfo.processInfo.environment["SUPAMEC_CORE_TOKEN"]?.trimmingCharacters(in: .whitespacesAndNewlines),
       !envToken.isEmpty {
      sa.configureCoreAPI(baseURL: url, bearerToken: envToken)
    }
    if !dreamRuns.isEmpty {
      sa.dreamRuns = dreamRuns
    }
    if let brief = activeDreamBrief {
      sa.latestDreamBrief = brief
    }
    if !dreamDiffs.isEmpty {
      for (k, v) in dreamDiffs {
        sa.dreamDiffs[k] = v
      }
    }
    if !proposals.isEmpty {
      sa.proposals = proposals
    }
  }

  public func refreshSuperAgent() async {
    async let deskReq: DeskApiResponse? = try? api.request(["api", "desk"])
    async let mutesReq: SuperAgentMuteList? = try? api.request(["api", "mutes"])
    async let memReq: SuperAgentMemoryList? = try? api.request(["api", "memory"])
    async let memStatusReq: SuperAgentMemoryStatusResponse? = try? api.request(["api", "memory", "status"])
    async let digestReq: SuperAgentDigest? = try? api.request(["api", "digest", "latest"])
    async let openLoopsReq: OpenLoopListResponse? = try? api.request(["api", "open-loops"])
    async let proposalsReq: ProposalsListResponse? = {
      if let direct: ProposalsListResponse = try? await api.request(["api", "proposals"]) {
        return direct
      }
      return try? await api.request(["api", "learnings"])
    }()

    let fetchedDesk = await deskReq
    if let fetchedDesk {
      deskView = fetchedDesk
      deskPendingMe = fetchedDesk.pending_me
      deskWaitingOther = fetchedDesk.waiting_other
      deskBriefItems = fetchedDesk.brief
      suppressedCount = fetchedDesk.suppressed_count
    }
    quickMutes = (await mutesReq)?.items ?? []
    ownerMemory = (await memReq)?.items ?? []
    if let memStatus = await memStatusReq {
      if let paused = memStatus.paused { memoryPaused = paused }
      let runs = memStatus.resolvedDreamRuns
      if !runs.isEmpty { dreamRuns = runs }
    }
    let digest = await digestReq
    latestDigest = digest
    if let note = digest?.resolvedMorningNote {
      morningNote = note
    }
    if let fetchedLoops = await openLoopsReq {
      openLoops = fetchedLoops.resolvedItems
    }
    let fetchedProposals = await proposalsReq
    if let items = fetchedProposals?.resolvedItems, !items.isEmpty {
      proposals = items
    } else if let briefingProposals = digest?.resolvedProposals, !briefingProposals.isEmpty {
      proposals = briefingProposals
    }
    rebuildLatestDreamBrief()
    applyDeskWaitingMetadataToEpisodes()
    syncCoreToSuperAgent()
  }

  @discardableResult
  public func keepMorningNote() async -> Bool {
    guard let note = morningNote else { return false }
    let targetId = note.dreamId ?? note.id
    do {
      if !targetId.isEmpty {
        let body = try JSONSerialization.data(withJSONObject: ["action": "keep", "noteId": note.id])
        do {
          _ = try await api.requestData(["api", "memory", "dreams", targetId, "keep"], method: "POST", body: body)
        } catch CoreReadError.missing {
          _ = try? await api.requestData(["api", "digest", "morning-note", "keep"], method: "POST", body: body)
        }
      }
      morningNote?.status = "kept"
      superAgentToast = "已保留今日晨间笔记"
      return true
    } catch {
      errorMessage = "保留晨间笔记失败：\(error.localizedDescription)"
      return false
    }
  }

  @discardableResult
  public func undoMorningNote() async -> Bool {
    guard let note = morningNote else { return false }
    let dreamId = (note.dreamId?.isEmpty == false ? note.dreamId : nil)
      ?? activeDreamBrief?.dreamId
      ?? dreamRuns.first?.dreamId
    if let dreamId, !dreamId.isEmpty {
      await revertDreamRun(dreamId: dreamId)
    }
    morningNote?.status = "reverted"
    superAgentToast = "已撤销晨间 Dream 更新"
    return true
  }

  @discardableResult
  public func actOnProposal(id proposalId: String, action: String) async -> Bool {
    let cleanId = proposalId.trimmingCharacters(in: .whitespacesAndNewlines)
    let cleanAction = action.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    guard !cleanId.isEmpty, ["confirm", "dismiss", "undo"].contains(cleanAction) else { return false }
    do {
      let body = try JSONSerialization.data(withJSONObject: ["action": cleanAction])
      do {
        _ = try await api.requestData(["api", "proposals", cleanId, "action"], method: "POST", body: body)
      } catch CoreReadError.missing {
        let legacyBody = try JSONSerialization.data(withJSONObject: ["proposalId": cleanId, "action": cleanAction == "undo" ? "dismiss" : cleanAction])
        _ = try await api.requestData(["api", "learnings"], method: "POST", body: legacyBody)
      }
      proposals.removeAll { $0.id == cleanId }
      inbox?.loadedSuperAgent?.proposals.removeAll { $0.id == cleanId }
      superAgentToast = cleanAction == "confirm" ? "已确认策略建议" : (cleanAction == "undo" ? "已撤销建议" : "已忽略建议")
      return true
    } catch {
      errorMessage = "处理建议失败：\(error.localizedDescription)"
      return false
    }
  }

  @discardableResult
  public func performOpenLoopAction(loopId: String, action: String, until: String? = nil) async -> Bool {
    let cleanId = loopId.trimmingCharacters(in: .whitespacesAndNewlines)
    let cleanAction = action.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    guard !cleanId.isEmpty, ["done", "snooze", "ignore", "reopen"].contains(cleanAction) else { return false }
    var payload: [String: Any] = ["action": cleanAction]
    if let until, !until.isEmpty { payload["until"] = until }
    guard let body = try? JSONSerialization.data(withJSONObject: payload) else { return false }
    do {
      _ = try await api.requestData(["api", "open-loops", cleanId, "action"], method: "POST", body: body)
      await refreshSuperAgent()
      superAgentToast = "已更新跟进卡片状态"
      return true
    } catch {
      errorMessage = "更新卡片失败：\(error.localizedDescription)"
      return false
    }
  }

  private static func extractPageCount(from text: String) -> Int {
    let digits = text.components(separatedBy: CharacterSet.decimalDigits.inverted).joined()
    if let parsed = Int(digits), parsed > 0 { return parsed }
    return 1
  }

  private func rebuildLatestDreamBrief() {
    if let active = dreamRuns.first(where: { $0.status == "committed" }) {
      latestDreamBrief = DreamBriefSummary(
        dreamId: active.dreamId,
        pagesUpdated: active.pagesUpdated,
        summaryText: "昨晚自动更新了 \(active.pagesUpdated) 页，查看 diff / 一键撤销 (git revert)",
        status: active.status,
        diffSummary: active.diffSummary,
        createdAt: active.createdAt
      )
      return
    }
    if let item = deskBriefItems.first(where: { $0.kind == "dream" }) {
      if let matching = dreamRuns.first(where: { $0.dreamId == item.id }),
         matching.status == "manual_reverted" || matching.status == "auto_reverted" {
        latestDreamBrief = DreamBriefSummary(
          dreamId: matching.dreamId,
          pagesUpdated: matching.pagesUpdated,
          summaryText: "已撤销自动更新（\(matching.dreamId)）",
          status: matching.status,
          diffSummary: matching.diffSummary,
          createdAt: matching.createdAt
        )
        return
      }
      latestDreamBrief = DreamBriefSummary(
        dreamId: item.id,
        pagesUpdated: Self.extractPageCount(from: item.title),
        summaryText: item.title,
        status: "committed",
        diffSummary: item.reason,
        createdAt: nil
      )
      return
    }
    if let latest = dreamRuns.first {
      let text = (latest.status == "manual_reverted" || latest.status == "auto_reverted")
        ? "已撤销自动更新（\(latest.dreamId)）"
        : "昨晚自动更新了 \(latest.pagesUpdated) 页，查看 diff / 一键撤销 (git revert)"
      latestDreamBrief = DreamBriefSummary(
        dreamId: latest.dreamId,
        pagesUpdated: latest.pagesUpdated,
        summaryText: text,
        status: latest.status,
        diffSummary: latest.diffSummary,
        createdAt: latest.createdAt
      )
      return
    }
    latestDreamBrief = nil
  }

  @discardableResult
  public func fetchDreamDiff(dreamId: String) async -> String? {
    let cleanId = dreamId.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !cleanId.isEmpty else { return nil }
    do {
      let res: DeskDreamDiffResponse
      do {
        res = try await api.request(["api", "kb", "dream", cleanId, "diff"])
      } catch CoreReadError.missing {
        res = try await api.request(["api", "memory", "dream", cleanId, "diff"])
      }
      let diff = res.resolvedDiff
      dreamDiffs[cleanId] = diff
      syncCoreToSuperAgent()
      return diff
    } catch {
      errorMessage = "读取 Dream diff 失败：\(error.localizedDescription)"
      return nil
    }
  }

  @discardableResult
  public func revertDreamRun(dreamId: String) async -> Bool {
    let cleanId = dreamId.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !cleanId.isEmpty else { return false }
    do {
      let res: DeskDreamRevertResponse
      do {
        res = try await api.request(
          ["api", "kb", "dream", cleanId, "revert"],
          body: Data("{}".utf8)
        )
      } catch CoreReadError.missing {
        res = try await api.request(
          ["api", "memory", "dream", cleanId, "revert"],
          body: Data("{}".utf8)
        )
      }
      if let updated = res.resolvedDreamRun {
        if let idx = dreamRuns.firstIndex(where: { $0.dreamId == updated.dreamId }) {
          dreamRuns[idx] = updated
        } else {
          dreamRuns.insert(updated, at: 0)
        }
      } else if let idx = dreamRuns.firstIndex(where: { $0.dreamId == cleanId }) {
        dreamRuns[idx].status = "manual_reverted"
        dreamRuns[idx].revertedAt = Int64(Date().timeIntervalSince1970 * 1000)
      } else {
        dreamRuns.insert(
          DreamRun(
            dreamId: cleanId,
            status: "manual_reverted",
            pagesUpdated: activeDreamBrief?.pagesUpdated ?? 1,
            diffSummary: activeDreamBrief?.diffSummary ?? "",
            revertedAt: Int64(Date().timeIntervalSince1970 * 1000)
          ),
          at: 0
        )
      }
      deskBriefItems.removeAll { $0.kind == "dream" && $0.id == cleanId }
      rebuildLatestDreamBrief()
      syncCoreToSuperAgent()
      superAgentToast = "已一键撤销本次知识更新 (git revert)"
      await refreshSuperAgent()
      return true
    } catch {
      errorMessage = "撤销知识更新失败：\(error.localizedDescription)"
      return false
    }
  }

  func undoQuickMute(id: String) async {
    do {
      let _: SuperAgentGenericAck = try await api.request(["api", "mutes", id, "undo"], body: Data("{}".utf8))
      superAgentToast = "已撤销快捷静音"
      await refreshSuperAgent()
    } catch {
      errorMessage = "撤销静音失败：\(error.localizedDescription)"
    }
  }

  func writeOwnerMemory(section: String, key: String, value: String, project: String = "global") async {
    let payload: [String: String] = ["section": section, "project": project, "key": key, "value": value, "sourceRef": "owner:supamec-mac"]
    guard let body = try? JSONSerialization.data(withJSONObject: payload) else { return }
    do {
      let _: SuperAgentGenericAck = try await api.request(["api", "memory"], body: body)
      superAgentToast = "已记住「\(key)」（可随时撤销）"
      await refreshSuperAgent()
    } catch {
      errorMessage = "写入记忆失败：\(error.localizedDescription)"
    }
  }

  func undoOwnerMemory(id: String) async {
    do {
      let _: SuperAgentGenericAck = try await api.request(["api", "memory", id, "undo"], body: Data("{}".utf8))
      superAgentToast = "已撤销该条记忆"
      await refreshSuperAgent()
    } catch {
      errorMessage = "撤销记忆失败：\(error.localizedDescription)"
    }
  }

  private func reproject() {
    guard let page = lastPage else { return }
    let built = DeskProjection.build(
      page: page,
      details: lastDetails,
      proposals: lastProposals,
      knowledgeById: knowledge,
      noticeKnowledgeByObligation: noticeKnowledgeByObl,
      noticeKnowledgeByPrefix: noticeKnowledgeByPrefix,
      overlay: overlay
    )
    episodes = built.episodes
    edges = built.edges
    mergedSaved = built.mergedSaved
    applyDeskWaitingMetadataToEpisodes()
    if selectedId == nil || !episodes.contains(where: { $0.id == selectedId }) {
      let ranked = DeskProjection.rankPending(episodes.filter { $0.status == .pending }, mode: sortMode)
      selectedId = ranked.first?.id ?? episodes.first?.id
    }
  }

  private func applyDeskWaitingMetadataToEpisodes() {
    guard !deskWaitingOther.isEmpty, !episodes.isEmpty else { return }
    for idx in episodes.indices {
      let ep = episodes[idx]
      let hit = deskWaitingOther.first { card in
        card.id == ep.primary.id
          || ep.members.contains(where: { $0.id == card.id })
          || (card.entityKey != nil && card.entityKey == ep.primary.entityKey)
      }
      if let hit {
        episodes[idx].replyStatus = hit.replyStatus ?? (hit.isAnsweredUnverified ? "answered_unverified" : nil)
        episodes[idx].unverifiedReplyRef = hit.unverifiedReplyRef
        if hit.isAnsweredUnverified {
          episodes[idx].stageLabel = "已回图·待核验"
          if !episodes[idx].subBadges.contains("图片/截图回复·待核验") {
            episodes[idx].subBadges.append("图片/截图回复·待核验")
          }
        }
      }
    }
  }

  var rankedPending: [DeskEpisode] {
    DeskProjection.rankPending(episodes.filter { $0.status == .pending }, mode: sortMode)
  }
  var watchingEpisodes: [DeskEpisode] { episodes.filter { $0.status == .watching } }
  var doneEpisodes: [DeskEpisode] { episodes.filter { $0.status == .done } }
  var selectedEpisode: DeskEpisode? { episodes.first { $0.id == selectedId } }
  var currentStrategy: DeskStrategy { DeskProjection.strategy(pending: rankedPending, mode: sortMode, mergedSaved: mergedSaved) }

  func setFrozen(_ next: Bool) {
    overlay.frozen = next
    if next { cancelUndo(runCancel: true) }
    reproject()
    Task { @MainActor [weak self] in
      guard let self else { return }
      await self.syncFrozenState(next)
    }
  }

  @discardableResult
  public func syncFrozenState(_ next: Bool) async -> Bool {
    overlay.frozen = next
    if next { cancelUndo(runCancel: true) }
    reproject()
    guard await ensureCoreApiReady(),
          let body = try? JSONSerialization.data(withJSONObject: ["stopped": next, "reason": "supamec_mac_stop"]) else {
      return false
    }
    let ack: SuperAgentGenericAck? = try? await api.request(["api", "stop"], body: body)
    return ack != nil
  }

  func dispatch(worker: DeskWorker, episodeId: String, episodeTitle: String) {
    let rev = overlay.contextRevs[episodeId] ?? 1
    let jobId = "job_\(worker.rawValue)_\(UUID().uuidString.prefix(8).lowercased())"
    overlay.staleReasons.removeValue(forKey: episodeId)
    overlay.jobs[episodeId] = DeskWorkerJob(
      id: jobId, worker: worker, episodeId: episodeId, status: .running,
      summary: "\(worker.name) 正在只读备料（rev.\(rev)）…", bullets: [], boundRev: rev, startedAt: Date()
    )
    var logs = overlay.agentLogs[worker] ?? []
    logs.insert(DeskAgentLog(
      id: jobId, at: Date(), episodeId: episodeId, episodeTitle: episodeTitle, status: .running,
      title: "处理中：\(episodeTitle)", detail: "绑定上下文 rev.\(rev) · 只读备料，不执行外发。", boundRev: rev
    ), at: 0)
    overlay.agentLogs[worker] = logs
    reproject()

    guard isDemoMode else {
      Task { @MainActor [weak self] in
        guard let self else { return }
        if let sa = self.inbox?.loadedSuperAgent, sa.isCoreAPIConfigured {
          let run = await sa.createHarnessRun(
            title: episodeTitle,
            goal: "只读核查并起草：\(episodeTitle)",
            originRef: episodeId
          )
          if let run,
             let matchedSpec = sa.specs.first(where: { ($0.defaultRuntimeId ?? "").contains(worker.rawValue) }) ?? sa.specs.first {
            let rtId = matchedSpec.defaultRuntimeId ?? "local:\(worker.rawValue)"
            _ = await sa.addAgentToBoard(
              runId: run.runId,
              specId: matchedSpec.id,
              runtimeId: rtId,
              prompt: "围绕事项「\(episodeTitle)」进行只读核查（rev.\(rev)）并产出核对建议。"
            )
          }
          if var current = self.overlay.jobs[episodeId], current.id == jobId {
            current.status = run != nil ? .done : .stale
            current.summary = run != nil ? "已派发至 Core Harness Run \(run!.runId)" : "Core Harness 不可用，请检查连接后重试"
            current.finishedAt = Date()
            self.overlay.jobs[episodeId] = current
            self.reproject()
          }
        } else if var current = self.overlay.jobs[episodeId], current.id == jobId {
          current.status = .stale
          current.summary = "本机 Core 未连接，无法派发真实 Agent 任务"
          current.finishedAt = Date()
          self.overlay.jobs[episodeId] = current
          self.reproject()
        }
      }
      return
    }

    Task { @MainActor [weak self] in
      try? await Task.sleep(nanoseconds: 1_050_000_000)
      guard let self, var current = self.overlay.jobs[episodeId], current.id == jobId else { return }
      let latestRev = self.overlay.contextRevs[episodeId] ?? 1
      let isStale = latestRev != rev
      let ep = self.episodes.first { $0.id == episodeId }
      let short = (ep?.title ?? episodeTitle).components(separatedBy: "·").last?.trimmingCharacters(in: .whitespaces) ?? episodeTitle
      let (summary, bullets): (String, [String])
      switch worker {
      case .codex:
        summary = "已预审 \(short)（--demo）：核心逻辑通过，建议补 1 条边界断言"
        bullets = [
          "绑定真实 Core 义务：\(ep?.primary.id.prefix(12) ?? "")（rev.\(rev)）",
          "核验来源：\(ep?.systemOfRecord ?? "codebase-mr") · Demo Worker",
          "建议：在 timeout 分支补一条最大重试上限断言后再点 Approve",
        ]
      case .claude:
        summary = rev > 1 ? "已按最新消息（rev.\(rev)）重新预核完成：核心指标口径一致" : "已归并预核 \(ep?.mergedCount ?? 1) 条会话请求：整理好合并追问草稿"
        bullets = rev > 1
          ? ["纳入最新变更 rev.\(rev)", "对比口径无异常，草稿已自动解锁可确认发送"]
          : ["归并真实义务 \(ep?.mergedCount ?? 1) 条，避免重复刷屏", ep?.knowledge.map { "已对齐签名约定「\($0.id)」\($0.hoursLabel) 小时 (v\($0.revision))" } ?? "未绑定额外文档时限"]
      case .manus:
        summary = "已整理 \(short) 前置检查清单（不代点审批）"
        bullets = ["当前义务数：\(ep?.mergedCount ?? 1)", ep?.blockedBy.map { "已关联条件 Watch：等待「\($0.title)」完结" } ?? "可在空间画布将其设为 MR 的条件 Watch"]
      }
      current.status = isStale ? .stale : .done
      current.summary = summary
      current.bullets = bullets
      current.finishedAt = Date()
      self.overlay.jobs[episodeId] = current
      if !isStale {
        self.overlay.customDrafts.removeValue(forKey: episodeId)
        self.overlay.feedback[episodeId] = "\(worker.name) 只读备料完成，已自动用产物更新草稿（尚未外发）。"
      }
      if var list = self.overlay.agentLogs[worker], let idx = list.firstIndex(where: { $0.id == jobId }) {
        list[idx].status = current.status
        list[idx].title = "\(isStale ? "已过期" : "已完成")：\(episodeTitle)"
        list[idx].detail = summary
        self.overlay.agentLogs[worker] = list
      }
      self.reproject()
    }
  }

  func runBatchPrep() {
    for item in currentStrategy.batchIds {
      dispatch(worker: item.worker, episodeId: item.id, episodeTitle: item.title)
    }
  }

  func setCustomDraft(_ text: String?, for episodeId: String, feedback: String? = nil) {
    if let text { overlay.customDrafts[episodeId] = text }
    else { overlay.customDrafts.removeValue(forKey: episodeId) }
    if let feedback { overlay.feedback[episodeId] = feedback }
    else if text == nil { overlay.feedback.removeValue(forKey: episodeId) }
    reproject()
  }

  func addWatch(from: String, to: String, kind: DeskEdge.Kind = .watch) {
    guard from != to else { return }
    overlay.watchLinks.removeAll { $0.from == from && $0.to == to }
    let label = kind == .watch ? "Watch · 前置完结后唤醒" : "已确认 · 同属发布窗"
    overlay.watchLinks.append(DeskEdge(id: "wl_\(UUID().uuidString.prefix(8))", from: from, to: to, kind: kind, label: label))
    if kind == .watch { shieldOpen = true }
    reproject()
  }

  func removeWatch(to episodeId: String) {
    overlay.watchLinks.removeAll { $0.to == episodeId }
    reproject()
  }

  func confirmCandidateEdge(_ edgeId: String) {
    overlay.confirmedEdges[edgeId] = "已确认 · 同属发布窗"
    reproject()
  }

  func dismissEdge(_ edgeId: String) {
    overlay.dismissedEdges.insert(edgeId)
    reproject()
  }

  func merge(srcId: String, into dstId: String) {
    guard srcId != dstId else { return }
    overlay.merges.append((srcId, dstId))
    if selectedId == srcId { selectedId = dstId }
    reproject()
  }

  func unmerge(_ dstId: String) {
    overlay.merges.removeAll { $0.dstId == dstId }
    reproject()
  }

  func simulateIncomingChange() {
    guard let target = episodes.first(where: { $0.systemOfRecord == "chat" && $0.status == .pending })
            ?? episodes.first(where: { $0.status == .pending })
            ?? episodes.first else { return }
    let nextRev = (overlay.contextRevs[target.id] ?? 1) + 1
    overlay.contextRevs[target.id] = nextRev
    let text = "等等，我刚换了新版数据表链接 v\(nextRev)，指标请按这版核对！"
    overlay.simulatedMessages.append(DeskSimulatedMessage(id: "sim_\(UUID().uuidString.prefix(8))", episodeId: target.id, author: target.person, text: text, at: Date()))
    overlay.staleReasons[target.id] = "感知层捕获 \(target.person) 新消息（rev.\(nextRev)）。为避免基于过期前提外发，旧草稿与备料已自动暂停。"
    if overlay.jobs[target.id] != nil { overlay.jobs[target.id]!.status = .stale }
    overlay.chiefMessages.append(DeskChiefMessage(id: "cr_\(UUID().uuidString.prefix(8))", own: false, at: Date(), text: "感知保护已触发：\(target.person) 发来新版链接 v\(nextRev)，已暂停「\(target.title)」旧草稿外发，请先重跑核对。", ref: "change/simulated/rev.\(nextRev)"))
    chiefUnread = true
    selectedId = target.id
    subView = .queue
    reproject()
    syncSuperAgentStaleness()
  }

  func syncSuperAgentStaleness() {
    guard let sa = inbox?.loadedSuperAgent else { return }
    let chatEp = episodes.first(where: { $0.systemOfRecord == "chat" && $0.person == "小林" })
      ?? episodes.first(where: { $0.systemOfRecord == "chat" })
    let mrEp = episodes.first(where: { $0.systemOfRecord == "codebase-mr" })
    let chatKw = (chatEp?.knowledge ?? knowledge.values.first(where: { $0.id.contains("聊天") }) ?? knowledge.values.first)
      .map { KnowledgeSnapshotRef(id: $0.id, rev: $0.revision, hours: $0.hours) }
    sa.syncRouterSeedSnapshots(
      chatEpisodeId: chatEp?.id,
      chatContextRev: chatEp.map { overlay.contextRevs[$0.id] ?? 1 },
      chatKnowledge: chatKw,
      mrEpisodeId: mrEp?.id,
      mrContextRev: mrEp.map { overlay.contextRevs[$0.id] ?? 1 }
    )
    let revMap = Dictionary(uniqueKeysWithValues: knowledge.map { ($0.key, $0.value.revision) })
    sa.reconcileKnowledgeStaleness(revisions: revMap, contextRevs: overlay.contextRevs)
  }

  func startApproveBuffer(for ep: DeskEpisode) {
    guard !overlay.frozen, ep.status == .pending, ep.staleReason == nil else { return }
    startUndo(text: "准备登记 WAL（\(ep.person)）", isWal: true, commit: { [weak self] in
      guard let self else { return }
      await self.submitOutbound(for: ep)
    }, cancel: {})
  }

  public func dismissPendingRedLineApproval() {
    pendingRedLineApproval = nil
  }

  public func confirmPendingRedLineApproval() async {
    guard let pending = pendingRedLineApproval else { return }
    guard !overlay.frozen, overlay.staleReasons[pending.episodeId] == nil else { return }
    let approvePayload: [String: Any] = [
      "draftRevision": pending.draftRevision,
      "knowledgeRevisions": pending.knowledgeRevisions,
      "audience": pending.audience,
      "grantVersion": pending.grantVersion,
      "expectedContextRev": pending.expectedContextRev,
      "acknowledgedRedLines": true,
    ]
    guard let aBody = try? JSONSerialization.data(withJSONObject: approvePayload) else {
      let msg = "发送失败：无法序列化红线确认请求。"
      errorMessage = msg
      superAgentToast = msg
      return
    }
    do {
      let _: DeskApproveResponse = try await api.request(["api", "intents", pending.idempotencyKey, "approve"], body: aBody)
      pendingRedLineApproval = nil
      let receipt = DeskWalReceipt(
        id: "wal_\(UUID().uuidString.prefix(8))",
        idempotencyKey: pending.idempotencyKey,
        episodeId: pending.episodeId,
        targetLabel: pending.targetLabel,
        text: pending.text,
        recordedAt: Date(),
        sendMode: pending.sendMode,
        intentId: pending.idempotencyKey
      )
      overlay.walReceipts.insert(receipt, at: 0)
      shieldOpen = true
      errorMessage = nil
      superAgentToast = "已确认安全提示并完成发送登记"
      reproject()
    } catch CoreReadError.badStatus(409) {
      pendingRedLineApproval = nil
      let msg = "该会话刚收到新消息（409 stale_approval），旧草稿已暂停，请刷新后重新核对。"
      overlay.staleReasons[pending.episodeId] = msg
      errorMessage = msg
      superAgentToast = "发送已暂停：收到新消息（409）"
      reproject()
    } catch {
      let msg = "安全确认发送失败：\(error.localizedDescription)"
      errorMessage = msg
      superAgentToast = msg
    }
  }

  func submitOutbound(for ep: DeskEpisode) async {
    let epId = ep.id
    guard !overlay.frozen, overlay.staleReasons[epId] == nil else { return }

    // Govern Core outbound strictly by Core API readiness (/api/health).
    if !coreApiReady {
      do {
        let health: DeskHealthResponse = try await api.request(["api", "health"])
        guard health.ok else {
          let msg = "外发失败：本机 Core 健康检查未通过。"
          errorMessage = msg
          superAgentToast = msg
          reproject()
          return
        }
        coreApiReady = true
        syncCoreToSuperAgent()
      } catch {
        let msg = "外发失败：本机 Core 未就绪（\(error.localizedDescription)）。"
        errorMessage = msg
        superAgentToast = msg
        reproject()
        return
      }
    }

    let text = ep.plainDraftText
    let boundRev = overlay.contextRevs[epId] ?? 1
    let grantVersion = "supamec-mac-v2"
    let meta = DeskProjection.outboundMetadata(for: ep, proposal: lastProposals[ep.primary.id])
    let draftPayload: [String: Any] = [
      "project": ep.project.isEmpty ? "default" : ep.project,
      "sourceRef": ep.primary.id,
      "target": meta.targetRef,
      "targetKind": meta.targetKind,
      "op": meta.op,
      "knowledgeRevisions": meta.knowledgeRevisions,
      "audience": meta.audience,
      "grantVersion": grantVersion,
      "provenance": meta.provenance,
      "ownerHasSentToTarget": meta.ownerHasSentToTarget,
      "ownerHasPostedInTarget": meta.ownerHasPostedInTarget,
      "actionKind": "message",
      "contextScopeKey": meta.targetRef,
      "contextRev": boundRev,
    ]

    guard let body = try? JSONSerialization.data(withJSONObject: draftPayload) else {
      let msg = "外发失败：无法序列化草稿请求。"
      errorMessage = msg
      superAgentToast = msg
      reproject()
      return
    }

    do {
      let draft: DeskDraftResponse = try await api.request(["api", "drafts"], body: body, acceptCreated: true)
      guard let recordedKey = draft.intent?.idempotencyKey ?? draft.idempotencyKey, !recordedKey.isEmpty else {
        let msg = "外发失败：Core /api/drafts 未返回有效 idempotencyKey。"
        errorMessage = msg
        superAgentToast = msg
        reproject()
        return
      }

      let draftRevision = draft.intent?.draftRevision ?? 1
      let resolvedSendMode = draft.transportPlan?.effectiveSendMode ?? draft.intent?.sendMode ?? draft.sendMode ?? "default"
      let redLines = draft.redLines ?? draft.intent?.redLines ?? []
      if !redLines.isEmpty {
        pendingRedLineApproval = DeskPendingRedLineApproval(
          episodeId: epId,
          idempotencyKey: recordedKey,
          draftRevision: draftRevision,
          knowledgeRevisions: meta.knowledgeRevisions,
          audience: meta.audience,
          grantVersion: grantVersion,
          expectedContextRev: boundRev,
          targetLabel: ep.targetLabel,
          text: text,
          redLines: redLines,
          sendMode: resolvedSendMode
        )
        errorMessage = nil
        superAgentToast = "触发安全提示（\(redLines.map(\.code).joined(separator: "、"))），需本人二次确认后发送"
        reproject()
        return
      }

      if resolvedSendMode == "auto-60s" || resolvedSendMode == "auto_60s" || resolvedSendMode == "auto" {
        let windowSec = TimeInterval(draft.transportPlan?.undoWindowSec ?? 60)
        presentOutboundUndoToast(
          idempotencyKey: recordedKey,
          text: "Auto-60s 外发倒计时（\(ep.person)）",
          duration: windowSec
        )
        superAgentToast = "已进入 Auto-60s 撤回缓冲窗口，可见后开始计时"
        reproject()
        return
      }

      let approvePayload: [String: Any] = [
        "draftRevision": draftRevision,
        "knowledgeRevisions": meta.knowledgeRevisions,
        "audience": meta.audience,
        "grantVersion": grantVersion,
        "expectedContextRev": boundRev,
        "acknowledgedRedLines": false,
      ]
      guard let aBody = try? JSONSerialization.data(withJSONObject: approvePayload) else {
        let msg = "发送失败：无法序列化确认请求。"
        errorMessage = msg
        superAgentToast = msg
        reproject()
        return
      }

      let _: DeskApproveResponse = try await api.request(["api", "intents", recordedKey, "approve"], body: aBody)
      pendingRedLineApproval = nil
      let receipt = DeskWalReceipt(
        id: "wal_\(UUID().uuidString.prefix(8))",
        idempotencyKey: recordedKey,
        episodeId: epId,
        targetLabel: ep.targetLabel,
        text: text,
        recordedAt: Date(),
        sendMode: resolvedSendMode,
        intentId: recordedKey
      )
      overlay.walReceipts.insert(receipt, at: 0)
      shieldOpen = true
      errorMessage = nil
      superAgentToast = "已确认发送"
      reproject()
    } catch CoreReadError.badStatus(409) {
      let msg = "该会话刚收到新消息（409 stale_approval），旧草稿已暂停，请刷新后重新核对。"
      overlay.staleReasons[epId] = msg
      errorMessage = msg
      superAgentToast = "发送已暂停：收到新消息（409）"
      reproject()
    } catch {
      let msg = "发送失败：\(error.localizedDescription)"
      errorMessage = msg
      superAgentToast = msg
      reproject()
    }
  }

  func reopenWal(for episodeId: String) {
    overlay.walReceipts.removeAll { $0.episodeId == episodeId }
    reproject()
  }

  func toggleReadIssue(_ slot: Int64) {
    if overlay.readIssues.contains(slot) { overlay.readIssues.remove(slot) }
    else { overlay.readIssues.insert(slot) }
    objectWillChange.send()
  }

  func deferToEvening(_ ep: DeskEpisode) async {
    if !overlay.deferredToEvening.contains(ep.title) { overlay.deferredToEvening.append(ep.title) }
    await applyCoreSnooze(ep, choice: .tomorrow, label: "收进晚报并推迟至明早")
  }

  func applyCoreSnooze(_ ep: DeskEpisode, choice: LedgerChoice, label: String) async {
    do {
      for m in ep.members where m.actionVersion != nil && ["pending_me", "waiting_other"].contains(m.state) {
        let body = try choice.payload(version: m.actionVersion!)
        let _: LedgerItem = try await api.request(["api", "obligations", m.id, "actions"], body: body)
      }
      shieldOpen = true
      await refresh()
      let primaryId = ep.primary.id
      let short = ep.title.components(separatedBy: "·").last?.trimmingCharacters(in: .whitespaces) ?? ep.title
      startUndo(text: "Core 已\(label)：\(short)", isWal: false, commit: {}, cancel: { [weak self] in
        guard let self, let fresh = self.episodes.first(where: { $0.primary.id == primaryId }) else { return }
        await self.applyCoreAction(fresh, choice: .undo)
      })
    } catch {
      errorMessage = "推迟失败：\(error.localizedDescription)"
    }
  }

  func applyCoreAction(_ ep: DeskEpisode, choice: LedgerChoice) async {
    do {
      for m in ep.members where m.actionVersion != nil {
        let body = try choice.payload(version: m.actionVersion!)
        let _: LedgerItem = try await api.request(["api", "obligations", m.id, "actions"], body: body)
      }
      await refresh()
    } catch {
      errorMessage = "操作失败：\(error.localizedDescription)"
    }
  }

  func reviseKnowledge(_ summary: DeskKnowledgeSummary, hours: Int, episodeId: String?) async {
    do {
      let receipt = try await api.correct(summary.version, value: String(hours * 3_600_000), requestId: UUID())
      if let episodeId {
        overlay.customDrafts.removeValue(forKey: episodeId)
        overlay.feedback[episodeId] = "真实 Core 知识已修订：\(summary.id) 更新为 \(hours) 小时（v\(receipt.version.revision)），影响关注 \(receipt.impact.watches.count) 条。"
      }
      await refresh()
      await inbox?.refresh()
    } catch {
      errorMessage = "知识修订失败：\(error.localizedDescription)"
    }
  }

  public func reportOutboundVisible(idempotencyKey: String) async {
    let cleanKey = idempotencyKey.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !cleanKey.isEmpty, reportedVisibleIntentKeys.insert(cleanKey).inserted else { return }
    let nowMs = Int64(Date().timeIntervalSince1970 * 1000)
    let payloadData = (try? JSONSerialization.data(withJSONObject: [
      "visible_at": nowMs,
      "visibleAt": nowMs,
    ])) ?? Data("{}".utf8)
    do {
      do {
        _ = try await api.requestData(
          ["api", "outbound", cleanKey, "visible"],
          method: "POST",
          body: payloadData
        )
      } catch CoreReadError.missing {
        _ = try await api.requestData(
          ["api", "intents", cleanKey, "visible"],
          method: "POST",
          body: payloadData
        )
      }
    } catch {
      reportedVisibleIntentKeys.remove(cleanKey)
    }
  }

  func reportOutboundVisibleIfNeeded(_ undo: DeskPendingUndo) {
    guard let key = undo.idempotencyKey, !key.isEmpty else { return }
    Task { @MainActor [weak self] in
      await self?.reportOutboundVisible(idempotencyKey: key)
    }
  }

  @discardableResult
  public func sendFunnelFeedback(candidateId: String, action: String) async -> Bool {
    let cleanId = candidateId.trimmingCharacters(in: .whitespacesAndNewlines)
    let cleanAction = action.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !cleanId.isEmpty, !cleanAction.isEmpty else { return false }
    guard let body = try? JSONSerialization.data(withJSONObject: ["action": cleanAction]) else { return false }
    do {
      _ = try await api.requestData(["api", "funnel", cleanId, "feedback"], method: "POST", body: body)
      superAgentToast = "已记录漏斗反馈（\(cleanAction)）"
      await refreshSuperAgent()
      return true
    } catch {
      errorMessage = "漏斗反馈失败：\(error.localizedDescription)"
      superAgentToast = errorMessage
      return false
    }
  }

  func rewriteDraftViaChief(episode: DeskEpisode, instruction: String) async {
    let cleanInstr = instruction.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !cleanInstr.isEmpty else { return }
    guard await ensureCoreApiReady() else {
      errorMessage = "Core 服务离线：无法调用助手改稿，请检查本机连接。"
      superAgentToast = errorMessage
      return
    }
    let prompt = """
    请按以下要求改写我发给「\(episode.person)」的回复草稿，仅输出改写后的纯文本正文（不要解释）：
    要求：\(cleanInstr)
    原文：
    \(episode.plainDraftText)
    """
    let payload: [String: Any] = [
      "question": prompt,
      "sensitivity": resolvedChiefSensitivity,
      "requestId": UUID().uuidString.lowercased(),
      "sessionId": chiefSessionId,
      "maxTurns": 4,
      "timeoutMs": 30_000,
    ]
    guard let reqBody = try? JSONSerialization.data(withJSONObject: payload) else { return }
    do {
      let res: SuperAgentChiefAnswer = try await api.request(["api", "chief", "ask"], body: reqBody, timeout: 45)
      let rewritten = res.answer.trimmingCharacters(in: .whitespacesAndNewlines)
      guard !rewritten.isEmpty else {
        superAgentToast = "助手未返回改写正文"
        return
      }
      setCustomDraft(rewritten, for: episode.id, feedback: "已按「\(cleanInstr)」重新改写草稿")
      let signalBody = try? JSONSerialization.data(withJSONObject: [
        "kind": "draft_rewrite",
        "episodeId": episode.id,
        "instruction": cleanInstr,
      ])
      if let signalBody {
        _ = try? await api.requestData(["api", "learnings"], method: "POST", body: signalBody)
      }
    } catch {
      errorMessage = "助手改稿失败（Core 不可达或出错）：\(error.localizedDescription)"
      superAgentToast = errorMessage
    }
  }

  func sendChiefMessage(_ raw: String) async {
    let text = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !text.isEmpty else { return }
    let historyPayload = overlay.chiefMessages.suffix(8).map {
      ["role": $0.own ? "user" : "assistant", "content": String($0.text.prefix(1500))]
    }
    overlay.chiefMessages.append(DeskChiefMessage(id: "cu_\(UUID().uuidString.prefix(8))", own: true, at: Date(), text: text, ref: nil))
    chiefOfflineError = nil
    objectWillChange.send()

    guard await ensureCoreApiReady(),
          let reqBody = try? JSONSerialization.data(withJSONObject: [
            "question": text,
            "sensitivity": resolvedChiefSensitivity,
            "requestId": UUID().uuidString.lowercased(),
            "sessionId": chiefSessionId,
            "history": historyPayload,
            "maxTurns": 8,
            "timeoutMs": 45_000,
          ] as [String: Any]) else {
      let offlineMsg = "本机 Core 服务离线，暂时无法发送对话，请检查连接后重试。"
      chiefOfflineError = offlineMsg
      overlay.chiefMessages.append(DeskChiefMessage(
        id: "ca_offline_\(UUID().uuidString.prefix(6))",
        own: false,
        at: Date(),
        text: offlineMsg,
        ref: "offline",
        isOfflineError: true
      ))
      objectWillChange.send()
      return
    }

    chiefThinking = true
    defer { chiefThinking = false }

    do {
      let resp = try await api.requestStreamOrJSON(
        ["api", "chief", "ask"],
        query: [URLQueryItem(name: "stream", value: "1")],
        method: "POST",
        body: reqBody,
        timeout: 60
      )
      switch resp {
      case .json(let data):
        let res = try JSONDecoder().decode(SuperAgentChiefAnswer.self, from: data)
        var footers: [String] = []
        if let tools = res.toolCalls, !tools.isEmpty {
          footers.append("工具：" + tools.map(\.name).joined(separator: " → "))
        }
        if let m = res.meter {
          let sec = String(format: "%.1fs", Double(m.elapsedMs) / 1000.0)
          footers.append("缓存 \(m.cachedInputTokens)/\(m.inputTokens) · \(m.turns) 轮 · \(sec)")
        }
        if let drafts = res.draftKeys, !drafts.isEmpty {
          footers.append("已生成 \(drafts.count) 份待审批草稿（未外发）")
        }
        let body = footers.isEmpty ? res.answer : "\(res.answer)\n\n[\(footers.joined(separator: " · "))]"
        let ref = res.citations?.first ?? res.model ?? "api/chief/ask"
        overlay.chiefMessages.append(DeskChiefMessage(id: "ca_\(UUID().uuidString.prefix(8))", own: false, at: Date(), text: body, ref: ref))
        await refreshSuperAgent()
        objectWillChange.send()

      case .sse(let stream):
        let msgId = "ca_\(UUID().uuidString.prefix(8))"
        overlay.chiefMessages.append(DeskChiefMessage(id: msgId, own: false, at: Date(), text: "", ref: "api/chief/ask"))
        var accumulated = ""
        var toolNames: [String] = []
        var finalRef: String? = "api/chief/ask"
        for try await ev in stream {
          guard let rawData = ev.data.data(using: .utf8),
                let obj = try? JSONSerialization.jsonObject(with: rawData) as? [String: Any] else {
            continue
          }
          let chunkType = (obj["type"] as? String) ?? ev.event ?? ""
          switch chunkType {
          case "text_delta":
            let delta = (obj["text"] as? String) ?? (obj["delta"] as? String) ?? ""
            accumulated += delta
            if let idx = overlay.chiefMessages.firstIndex(where: { $0.id == msgId }) {
              overlay.chiefMessages[idx].text = accumulated
              objectWillChange.send()
            }
          case "tool_call":
            if let name = obj["name"] as? String, !name.isEmpty {
              toolNames.append(name)
            }
          case "done":
            if let resultObj = obj["result"] as? [String: Any],
               let answer = resultObj["answer"] as? String, !answer.isEmpty {
              accumulated = answer
            } else if let answer = obj["answer"] as? String, !answer.isEmpty {
              accumulated = answer
            }
            if let model = obj["model"] as? String, !model.isEmpty {
              finalRef = model
            }
          case "error":
            let errText = (obj["message"] as? String) ?? (obj["error"] as? String) ?? "Chief SSE 流出错"
            throw NSError(domain: "ChiefSSE", code: 1, userInfo: [NSLocalizedDescriptionKey: errText])
          default:
            break
          }
        }
        if let idx = overlay.chiefMessages.firstIndex(where: { $0.id == msgId }) {
          let footer = toolNames.isEmpty ? "" : "\n\n[工具：\(toolNames.joined(separator: " → "))]"
          overlay.chiefMessages[idx].text = (accumulated.isEmpty ? "（助手未返回文本）" : accumulated) + footer
          overlay.chiefMessages[idx].ref = finalRef
        }
        await refreshSuperAgent()
        objectWillChange.send()
      }
    } catch {
      let offlineMsg = "请求失败，本机助手服务当前离线：\(error.localizedDescription)"
      chiefOfflineError = offlineMsg
      overlay.chiefMessages.append(DeskChiefMessage(
        id: "ca_offline_\(UUID().uuidString.prefix(6))",
        own: false,
        at: Date(),
        text: offlineMsg,
        ref: "offline",
        isOfflineError: true
      ))
      objectWillChange.send()
    }
  }

  public func resetOverlays() {
    cancelUndo(runCancel: false)
    overlay = DeskOverlay()
    ruleTipDismissed = false
    reproject()
  }

  public func jumpToCanvas(episodeId: String) {
    subView = .canvas
    pulseNodeId = episodeId
    Task { @MainActor [weak self] in
      try? await Task.sleep(nanoseconds: 2_200_000_000)
      if self?.pulseNodeId == episodeId { self?.pulseNodeId = nil }
    }
  }

  func cancelUndo(runCancel: Bool) {
    undoTask?.cancel()
    undoTask = nil
    let cancelFn = undoCancel
    undoCommit = nil
    undoCancel = nil
    pendingUndo = nil
    undoProgress = 1.0
    if runCancel, let cancelFn { Task { @MainActor in await cancelFn() } }
  }

  public func presentOutboundUndoToast(
    idempotencyKey: String,
    text: String,
    duration: TimeInterval = 60,
    onCancel: (@MainActor () async -> Void)? = nil
  ) {
    startUndo(
      text: text,
      isWal: true,
      duration: duration,
      idempotencyKey: idempotencyKey,
      commit: {},
      cancel: {
        if let onCancel {
          await onCancel()
        } else {
          _ = try? await self.api.requestData(["api", "intents", idempotencyKey, "cancel"], method: "POST", body: Data("{}".utf8))
        }
      }
    )
  }

  private func startUndo(
    text: String,
    isWal: Bool,
    duration: TimeInterval = 5,
    idempotencyKey: String? = nil,
    commit: @escaping @MainActor () async -> Void,
    cancel: @escaping @MainActor () async -> Void
  ) {
    cancelUndo(runCancel: false)
    let id = UUID()
    let start = Date()
    pendingUndo = DeskPendingUndo(id: id, text: text, startedAt: start, duration: duration, isWal: isWal, idempotencyKey: idempotencyKey)
    undoProgress = 1.0
    undoCommit = commit
    undoCancel = cancel
    undoTask = Task { @MainActor [weak self] in
      while !Task.isCancelled {
        guard let self, self.pendingUndo?.id == id else { return }
        let elapsed = Date().timeIntervalSince(start)
        let left = max(0, duration - elapsed)
        self.undoProgress = left / duration
        if left <= 0 {
          let fn = self.undoCommit
          self.undoCommit = nil
          self.undoCancel = nil
          self.pendingUndo = nil
          self.undoTask = nil
          if let fn { await fn() }
          return
        }
        try? await Task.sleep(nanoseconds: 80_000_000)
      }
    }
  }
}

/// Loads SupaMec's bundled PNG icons safely (with graceful monogram fallback in headless/unit tests).
struct DeskAssetAvatar: View {
  let assetName: String?
  let label: String
  let color: Color
  let size: CGFloat
  var cornerRadius: CGFloat? = nil

  private static let cache = NSCache<NSString, NSImage>()
  private static func load(_ name: String) -> NSImage? {
    if let hit = cache.object(forKey: name as NSString) { return hit }
    let url = Bundle.main.resourceURL?.appendingPathComponent("assets").appendingPathComponent(name).appendingPathExtension("png")
    if let url, let img = NSImage(contentsOf: url) {
      cache.setObject(img, forKey: name as NSString)
      return img
    }
    return nil
  }

  var body: some View {
    if let assetName, let img = Self.load(assetName) {
      if let r = cornerRadius {
        Image(nsImage: img).resizable().scaledToFill().frame(width: size, height: size)
          .clipShape(RoundedRectangle(cornerRadius: r)).accessibilityHidden(true)
      } else {
        Image(nsImage: img).resizable().scaledToFill().frame(width: size, height: size)
          .clipShape(Circle()).accessibilityHidden(true)
      }
    } else {
      Text(String(label.prefix(1))).font(Theme.font(max(10, size * 0.44), .semibold))
        .foregroundStyle(.white).frame(width: size, height: size)
        .background(color, in: Circle()).accessibilityHidden(true)
    }
  }
}
