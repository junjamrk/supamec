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

  public var isAnsweredUnverified: Bool {
    state == "answered_unverified" || replyStatus == "answered_unverified"
  }

  private enum CodingKeys: String, CodingKey {
    case id, stream, title, project, category, priority, disposition, state
    case dueAt, pendingSince, freshness, itemCount, items, entityKey, waitingFor
    case reason, replyStatus, unverifiedReplyRef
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

struct SuperAgentDigest: Decodable, Equatable {
  let slot: String
  let generatedAt: String?
  let text: String?
  let lines: [String]?
  let counts: SuperAgentDigestCounts?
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
