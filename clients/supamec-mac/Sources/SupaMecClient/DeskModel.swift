import AppKit
import Foundation
import SwiftUI
import SupaMecAPI

public enum DeskSubView: String, Equatable {
  case queue, canvas
}

public enum DeskSortMode: String, CaseIterable, Identifiable {
  case leverage, quick, deadline
  public var id: String { rawValue }
  var label: String {
    switch self {
    case .leverage: return sessionText("sort_leverage")
    case .quick: return sessionText("sort_quick")
    case .deadline: return sessionText("sort_deadline")
    }
  }
}

public enum DeskCanvasAxis: String, CaseIterable, Identifiable {
  case project, person, stage
  public var id: String { rawValue }
  var label: String {
    switch self {
    case .project: return sessionText("desk_detail_by_project")
    case .person: return sessionText("macDeskByPerson")
    case .stage: return sessionText("desk_detail_by_status")
    }
  }
  var zoneTitle: String {
    switch self {
    case .project: return sessionText("desk_detail_project")
    case .person: return sessionText("desk_detail_person")
    case .stage: return sessionText("desk_detail_stage")
    }
  }
}

public struct DeskWalReceipt: Identifiable, Equatable {
  public let id: String
  public let idempotencyKey: String
  public let episodeId: String
  public let targetLabel: String
  public let text: String
  public let recordedAt: Date
  public var autonomy: String?
  public var intentId: String?
  var members: [DeskMemberVersion] = []

  public init(
    id: String,
    idempotencyKey: String,
    episodeId: String,
    targetLabel: String,
    text: String,
    recordedAt: Date,
    autonomy: String? = nil,
    intentId: String? = nil
  ) {
    self.id = id
    self.idempotencyKey = idempotencyKey
    self.episodeId = episodeId
    self.targetLabel = targetLabel
    self.text = text
    self.recordedAt = recordedAt
    self.autonomy = autonomy
    self.intentId = intentId
  }

  public var provenanceBadge: String? {
    guard let level = autonomy?.trimmingCharacters(in: .whitespacesAndNewlines), !level.isEmpty else {
      return nil
    }
    switch level {
    case "auto_undo": return sessionText("level_auto_undo")
    case "silent_auto": return sessionText("level_silent_auto")
    case "observe", "draft", "ask":
      return sessionText("macDeskManualApproval", ["level": sessionText("level_\(level)")])
    default: return "〔\(level)〕"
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
  public var appPreview: SessionMessage.AppPreview?
  /// The memory this message says was kept, while the owner can still undo it here.
  var remembered: (id: String, fact: String)?

  public static func == (a: Self, b: Self) -> Bool {
    a.id == b.id && a.own == b.own && a.at == b.at && a.text == b.text && a.ref == b.ref
      && a.isOfflineError == b.isOfflineError && a.verificationBadge == b.verificationBadge
      && a.slowSourceLabel == b.slowSourceLabel && a.appPreview == b.appPreview && a.remembered?.id == b.remembered?.id
  }

  public init(
    id: String,
    own: Bool,
    at: Date,
    text: String,
    ref: String?,
    isOfflineError: Bool = false,
    verificationBadge: String? = nil,
    slowSourceLabel: String? = nil,
    appPreview: SessionMessage.AppPreview? = nil
  ) {
    self.id = id
    self.own = own
    self.at = at
    self.text = text
    self.ref = ref
    self.isOfflineError = isOfflineError
    self.verificationBadge = verificationBadge
    self.slowSourceLabel = slowSourceLabel
    self.appPreview = appPreview
  }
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

/// Revises the draft in front of the owner, or asks for a first one when there is none.
func draftPrompt(_ instruction: String, draft: String, about: String) -> String {
  draft.isEmpty ? sessionText("mac_room_compose", ["instruction": instruction, "about": about])
    : sessionText("mac_room_rewrite", ["instruction": instruction, "draft": draft])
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

struct DeskMemberVersion: Equatable, Sendable {
  let id: String
  let actionVersion: String?

  init(_ item: PrepareDeliveryBody.ObligationValue) {
    id = item.id
    actionVersion = item.actionVersion
  }

  init(_ item: LedgerItem) {
    id = item.id
    actionVersion = item.actionVersion
  }
}

/// A harness run started from a task (its originRef is the task's primary obligation), as the web's jobFor.
struct DeskJob: Equatable {
  enum Status: Equatable { case running, blocked, done }
  let runId: String
  let agent: String
  let status: Status
  let summary: String
  let sessionId: String?
}

struct DeskEpisode: Identifiable, Equatable {
  let id: String
  let title: String
  let project: String
  let person: String
  let ownerLabel: String
  let status: DeskEpisodeStatus
  let coreBucket: DeskCoreBucket
  let stageLabel: String
  var tag: String
  let ageHours: Int
  /// The same age as the owner reads it: minutes, hours or days.
  let waited: String
  let urgency: Double
  let mergedCount: Int
  let primary: LedgerItem
  let members: [LedgerItem]
  var memberVersions: [DeskMemberVersion] { members.map(DeskMemberVersion.init) }
  let systemOfRecord: String
  let streams: Set<String>
  let subBadges: [String]
  let knowledge: DeskKnowledgeSummary?
  let wiki: [DeskWikiLine]
  /// The owner can answer this from here. The text is theirs or the twin's; the client never makes one up.
  var canReply: Bool
  var customDraft: String?
  let targetLabel: String
  let staleReason: String?
  let contextRev: Int
  var walReceipt: DeskWalReceipt?
  var feedback: String?
  var timeline: [DeskTimelineRow]
  let job: DeskJob?
  /// The person, group or connection session the task belongs to (web sessionFor); its avatar draws the task.
  let room: SessionRecord?
  var driftWarning: OutboundDriftWarning? = nil

  var isAnsweredUnverified: Bool { primary.state == "answered_unverified" }

  var plainDraftText: String { customDraft ?? "" }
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
  let source: EpisodeReply
  let head: EpisodeReply.Head
  let draft: SessionDelivery

  var knownRedLines: Bool { draft.redLines.allSatisfy { NativeRoomRedLine(rawValue: $0) != nil } }
  public var id: String { draft.id }
  public var episodeId: String { source.episodeId }
  public var idempotencyKey: String { draft.id }
  public var draftRevision: Int { draft.version }
  public var knowledgeRevisions: [String] { source.knowledgeRevisions ?? [] }
  public var targetLabel: String { source.targetLabel }
  public var text: String { draft.text }
  public var autonomy: String? { draft.level.rawValue }
  public var redLines: [DeskRedLineHit] {
    draft.redLines.map { code in
      DeskRedLineHit(code: code, reason: NativeRoomRedLine(rawValue: code)?.label ?? sessionText("mac_room_unknownRisk"))
    }
  }
}

struct DeskHealthResponse: Decodable {
  let ok: Bool
}

struct DeskDraftResponse: Decodable {
  struct Intent: Decodable {
    struct Operation: Decodable {
      let text: String?
    }
    let idempotencyKey: String
    let draftRevision: Int?
    let contextRev: Int?
    let target: String?
    let op: Operation?
    let effectiveText: String?
    let state: String?
    let redLines: [DeskRedLineHit]?
    let autonomy: String?
  }
  struct TransportPlan: Decodable {
    let level: String?
    let undoWindowMs: Int?
  }
  let intent: Intent?
  let idempotencyKey: String?
  let redLines: [DeskRedLineHit]?
  let autonomy: String?
  let transportPlan: TransportPlan?
  let driftWarning: OutboundDriftWarning?
  let drift_warning: OutboundDriftWarning?

  var resolvedDriftWarning: OutboundDriftWarning? {
    driftWarning ?? drift_warning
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
  var contextRevs: [String: Int] = [:]
  var staleReasons: [String: String] = [:]
  var walReceipts: [DeskWalReceipt] = []
  var deferredToEvening: [String] = []
  var readIssues: Set<Int64> = []
  var customDrafts: [String: String] = [:]
  var feedback: [String: String] = [:]
  var driftWarnings: [String: OutboundDriftWarning] = [:]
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
