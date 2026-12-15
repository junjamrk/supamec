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
    case .project: return "按项目事态"
    case .person: return "按协作对象"
    case .stage: return "按推进阶段"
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
    case "manual": return "〔手动签发 · manual〕"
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
  public var verificationBadge: String?
  public var slowSourceLabel: String?

  public init(
    id: String,
    own: Bool,
    at: Date,
    text: String,
    ref: String?,
    isOfflineError: Bool = false,
    verificationBadge: String? = nil,
    slowSourceLabel: String? = nil
  ) {
    self.id = id
    self.own = own
    self.at = at
    self.text = text
    self.ref = ref
    self.isOfflineError = isOfflineError
    self.verificationBadge = verificationBadge
    self.slowSourceLabel = slowSourceLabel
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
  var verificationBadge: String? = nil
  var slowSourceLabel: String? = nil
  var cancelledOob: Bool = false
  var driftWarning: OutboundDriftWarning? = nil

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
      && lhs.verificationBadge == rhs.verificationBadge
      && lhs.slowSourceLabel == rhs.slowSourceLabel
      && lhs.cancelledOob == rhs.cancelledOob
      && lhs.driftWarning == rhs.driftWarning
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

struct DeskHealthResponse: Decodable {
  let ok: Bool
}

struct DeskDraftResponse: Decodable {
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
  let driftWarning: OutboundDriftWarning?
  let drift_warning: OutboundDriftWarning?

  var resolvedDriftWarning: OutboundDriftWarning? {
    driftWarning ?? drift_warning
  }
}

struct DeskApproveResponse: Decodable {
  struct Evidence: Decodable {
    let kind: String
    let reference: String?
  }
  struct Intent: Decodable {
    let idempotencyKey: String?
    let state: String?
    let evidence: Evidence?
    let receipt: String?
  }
  let intent: Intent?
  let state: String?
  let receipt: String?
  let deeplink: String?

  var confirmedReceipt: String? {
    guard (intent?.state ?? state) == "confirmed" else { return nil }
    return intent?.receipt ?? receipt
  }

  var statusMessage: String {
    switch intent?.evidence?.kind {
    case "provider_accepted": return "服务端已受理，等待结果核实"
    case "not_configured": return "渠道尚未配置"
    case "historical_unverified": return "历史结果待核实"
    default:
      switch intent?.state ?? state {
      case "denied": return "执行被拒绝"
      case "unsupported": return "渠道不支持该动作"
      case "approved", "submitted": return "已提交，等待回执"
      default: return "执行结果待核实"
      }
    }
  }
}

struct DeskCancelIntentResponse: Decodable {
  struct Intent: Decodable {
    let idempotencyKey: String?
    let state: String?
  }
  let intent: Intent?
  let state: String?
  let cancelled: Bool?
  let ok: Bool?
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
  var driftWarnings: [String: OutboundDriftWarning] = [:]
  var fadingOutIds: Set<String> = []

  static func seedLogs(now: Date = Date()) -> [DeskWorker: [DeskAgentLog]] {
    [
      .codex: [DeskAgentLog(id: "seed-codex", at: now.addingTimeInterval(-2700), episodeId: "", episodeTitle: "代码与 MR 评审", status: .idle, title: "本机只读评审通道待命", detail: "在幕僚台或画布委派 MR 事态后，将基于真实 Core 观测生成评审备料并回填草稿。", boundRev: 1)],
      .claude: [DeskAgentLog(id: "seed-claude", at: now.addingTimeInterval(-1800), episodeId: "", episodeTitle: "会话核对与文档", status: .idle, title: "本机核对与起草通道待命", detail: "支持把同一协作对象的多条聊天请求归并核对并生成带引用的回复草稿。", boundRev: 1)],
      .manus: [DeskAgentLog(id: "seed-manus", at: now.addingTimeInterval(-1200), episodeId: "", episodeTitle: "跨系统前置整理", status: .idle, title: "本机前置清单通道待命", detail: "为审批单整理只读前置检查（不代点审批）。", boundRev: 1)],
    ]
  }
}

struct DeskNoticeRow: Decodable {
  let id: String
  let decisionId: Int
  let project: String?
  let obligationId: String?
  let deliveredAt: Int64
  let reason: String
  let knowledgeRefs: [String]
}
struct DeskNoticePage: Decodable { let items: [DeskNoticeRow] }

/// Pure clustering and ranking logic, isolated for deterministic unit tests.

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
