import AppKit
import Combine
import Foundation
import SupaMecAPI
import SwiftUI

/// Domain Store 4: Dual-brain memory (private/shared), Dream cycles, Morning Notes,
/// learning proposals, owner/assistant profile, live pages, and skills.
/// Pure HTTP over Core (`/api/memory`, `/api/kb/dream`, `/api/proposals`, `/api/memory/pages`).
/// Zero `~/.mec/` direct disk reads or writes.
@MainActor
public final class DualBrainMemoryStore: ObservableObject {
  @Published public var profile: SuperProfile = .initial()
  @Published public var avatarVersion: Int = 0
  @Published public var ownerAvatarData: Data?
  @Published public var assistantAvatarData: Data?

  @Published public var pages: [LivePage] = []
  @Published public var sharedFiles: [SharedFileEntry] = []
  @Published public var skills: [SuperSkill] = []

  @Published public var memorySentences: [MemorySentence] = []
  @Published public var identityMarkdown: String = ""
  @Published public var soulMarkdown: String = ""
  @Published public var memoryMarkdown: String = ""
  @Published public var flashSentenceId: String?
  @Published public var pendingMemoryUndo: SuperUndoMemory?

  @Published public var coreMemoryItems: [CoreMemoryItem] = []
  @Published public var dreamRuns: [DreamRun] = []
  @Published public var latestDreamBrief: DreamBriefSummary?
  @Published public var dreamDiffs: [String: String] = [:]
  @Published public var morningNote: MorningNote?
  @Published public var proposals: [LearningProposal] = []
  @Published public var evolutionRules: [EvolutionRule] = []
  @Published public var memoryPaused: Bool = false

  @Published public var lastActionError: String?
  @Published public var coreOfflineReason: String?

  public let transport: CoreConnection
  public var onToast: ((String) -> Void)?
  public var onAudit: ((String) -> Void)?

  private var memoryUndoTask: Task<Void, Never>?

  public init(transport: CoreConnection, demoMode: Bool = false) {
    self.transport = transport
    if demoMode {
      seedDemoAssets()
    }
  }

  public var activeProfileAvatar: SuperProfile { profile }

  public func ownerAvatarImage() -> NSImage? {
    guard let data = ownerAvatarData else { return nil }
    return NSImage(data: data)
  }

  public func assistantAvatarImage() -> NSImage? {
    guard let data = assistantAvatarData else { return nil }
    return NSImage(data: data)
  }

  public func saveProfile(
    _ updated: SuperProfile,
    newOwnerImage: Data? = nil,
    newAssistantImage: Data? = nil
  ) {
    var final = updated
    if let data = newOwnerImage {
      ownerAvatarData = data
      final.avatarKind = .file
      final.avatarFileName = "owner-avatar.png"
    } else if final.avatarKind != .file {
      ownerAvatarData = nil
      final.avatarFileName = nil
    }
    if let data = newAssistantImage {
      assistantAvatarData = data
      final.assistantAvatarKind = .file
      final.assistantAvatarFileName = "assistant-avatar.png"
    } else if final.assistantAvatarKind != .file {
      assistantAvatarData = nil
      final.assistantAvatarFileName = nil
    }
    let renamed = final.assistantName != profile.assistantName
    profile = final
    avatarVersion += 1
    rebuildIdentityAndSoulMarkdown()
    onAudit?("已更新资料与形象：\(final.name) / 助理 \(final.assistantName)")
    onToast?("已保存资料与头像")

    // Sync profile preferences cleanly via Core `/api/memory` (zero disk writes).
    if transport.isCoreAPIConfigured {
      let summary = "\(final.name)（\(final.title) · \(final.role)）作息 \(final.rhythm) [\(final.timezone)]；助理 \(final.assistantName)（\(final.assistantRole)）"
      Task { @MainActor [weak self] in
        guard let self else { return }
        if renamed { await self.renameChief(final.assistantName) }
        _ = try? await self.transport.performCoreRequest(
          method: "POST",
          segments: ["api", "memory"],
          jsonBody: [
            "section": "user",
            "key": "owner_profile",
            "value": summary,
            "reason": "owner_profile_save",
          ]
        )
      }
    }
  }

  /// The assistant calls itself what the owner calls it, so its name in Core follows the one on screen.
  private func renameChief(_ name: String) async {
    let name = name.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !name.isEmpty, let client = transport.client else { return }
    do {
      guard let chief = try await client.send(CoreAPI.listHarnessSpecs()).specs.first(where: { $0.role == "chief" }),
            chief.name != name else { return }
      _ = try await client.send(CoreAPI.updateHarnessSpec(specId: chief.specId, HarnessPatchSpecRequest(name: name)), serverMessages: true)
    } catch {
      onToast?(sessionText("mac_assistant_failed", ["message": error.localizedDescription]))
    }
  }

  public func resetProfileToDefault() {
    ownerAvatarData = nil
    assistantAvatarData = nil
    profile = .initial()
    avatarVersion += 1
    rebuildIdentityAndSoulMarkdown()
    onAudit?("已恢复默认主人与助理资料")
    onToast?("已恢复默认资料")
  }

  public func rebuildIdentityAndSoulMarkdown() {
    identityMarkdown = profile.renderIdentityMarkdown()
    soulMarkdown = """
    # Soul · \(profile.assistantName)（\(profile.assistantRole)）

    - **协作边界**：先对齐意图再动作；对外发布必须经过待审批草稿或明确授权。
    - **偏好条目**：\(memorySentences.filter { $0.section == .style }.map(\.text).joined(separator: "；"))
    """
    let body = memorySentences.map { "- [\($0.section.heading)] \($0.text)" }.joined(separator: "\n")
    memoryMarkdown = """
    # Dual-Brain Memory

    \(body.isEmpty ? "_暂无记忆条目（已同步 Core API）_" : body)
    """
  }

  // MARK: - Dream & Morning Note

  public var activeDreamBrief: DreamBriefSummary? {
    if let latestDreamBrief { return latestDreamBrief }
    guard let note = morningNote else { return nil }
    return DreamBriefSummary(
      dreamId: note.dreamId ?? note.id,
      pagesUpdated: max(1, note.pagesChanged.count),
      summaryText: note.summary.isEmpty ? note.title : note.summary,
      status: note.status == "reverted" ? "manual_reverted" : "committed"
    )
  }

  public static func extractPageCount(from text: String) -> Int {
    let digits = text.components(separatedBy: CharacterSet.decimalDigits.inverted).joined()
    return max(1, Int(digits) ?? 1)
  }

  public func syncFromDeskSnapshot(
    dreamRuns: [DreamRun],
    dreamDiffs: [String: String],
    proposals: [LearningProposal],
    morningNote: MorningNote?,
    evolutionRules: [EvolutionRule]? = nil
  ) {
    if !dreamRuns.isEmpty {
      self.dreamRuns = dreamRuns
      rebuildLatestDreamBrief()
    }
    for (k, v) in dreamDiffs {
      self.dreamDiffs[k] = v
    }
    if !proposals.isEmpty {
      self.proposals = proposals
    }
    if let morningNote {
      self.morningNote = morningNote
    }
    if let evolutionRules, !evolutionRules.isEmpty {
      self.evolutionRules = evolutionRules
    }
  }

  public func setPauseMemory(_ paused: Bool, reason: String = "owner_ui") async -> Bool {
    guard transport.isCoreAPIConfigured else {
      memoryPaused = paused
      profile.pauseMemory = paused
      onToast?(paused ? "已暂停记忆提取（离线模式）" : "已恢复记忆提取")
      return false
    }
    lastActionError = nil
    do {
      let payload: [String: Any] = ["paused": paused, "reason": reason]
      _ = try await transport.performCoreRequest(method: "POST", segments: ["api", "memory", "pause"], jsonBody: payload)
      memoryPaused = paused
      profile.pauseMemory = paused
      onAudit?(paused ? "已暂停记忆提取（Core /api/memory/pause）" : "已恢复记忆提取")
      onToast?(paused ? "已暂停记忆提取" : "已恢复记忆提取")
      return true
    } catch {
      lastActionError = "切换记忆暂停状态失败：\(error.localizedDescription)"
      onToast?("暂停/恢复记忆失败")
      return false
    }
  }

  public func organizeMemoryNow() async -> Bool {
    guard transport.isCoreAPIConfigured else {
      lastActionError = "未连接 Core 服务，无法触发整理。"
      onToast?("请先连接 Core 服务")
      return false
    }
    lastActionError = nil
    do {
      let payload: [String: Any] = ["triggerKind": "manual", "trigger_kind": "manual", "trigger": "manual"]
      let data = try await transport.performCoreRequest(method: "POST", segments: ["api", "memory", "dream"], jsonBody: payload)
      if let run = decodeDreamRunResponse(from: data) {
        upsertDreamRun(run)
      }
      await refreshMemoryStatus()
      onAudit?("已触发一次立即整理（/api/memory/dream）")
      onToast?("整理完成：已更新个人记忆页")
      return true
    } catch {
      lastActionError = "触发整理失败：\(error.localizedDescription)"
      onToast?("触发整理失败")
      return false
    }
  }

  public func revertDreamRun(dreamId: String) async -> Bool {
    let cleanId = dreamId.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !cleanId.isEmpty, transport.isCoreAPIConfigured else { return false }
    lastActionError = nil
    do {
      let data: Data
      do {
        data = try await transport.performCoreRequest(
          method: "POST",
          segments: ["api", "kb", "dream", cleanId, "revert"],
          jsonBody: ["reason": "owner_ui_revert"]
        )
      } catch {
        data = try await transport.performCoreRequest(
          method: "POST",
          segments: ["api", "memory", "dream", cleanId, "revert"],
          jsonBody: ["reason": "owner_ui_revert"]
        )
      }
      if let updated = decodeDreamRunResponse(from: data) {
        upsertDreamRun(updated)
      } else if let idx = dreamRuns.firstIndex(where: { $0.dreamId == cleanId }) {
        dreamRuns[idx].status = "manual_reverted"
        dreamRuns[idx].revertedAt = Int64(Date().timeIntervalSince1970 * 1000)
      }
      morningNote?.status = "reverted"
      rebuildLatestDreamBrief()
      onAudit?("已撤销夜间整理记录（\(cleanId)）")
      onToast?("已一键撤销昨晚整理")
      return true
    } catch {
      lastActionError = "撤销整理失败：\(error.localizedDescription)"
      onToast?("撤销整理失败")
      return false
    }
  }

  public func fetchDreamDiff(dreamId: String) async -> String? {
    let cleanId = dreamId.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !cleanId.isEmpty, transport.isCoreAPIConfigured else { return dreamDiffs[cleanId] }
    do {
      let data: Data
      do {
        data = try await transport.performCoreRequest(method: "GET", segments: ["api", "kb", "dream", cleanId, "diff"])
      } catch {
        data = try await transport.performCoreRequest(method: "GET", segments: ["api", "memory", "dream", cleanId, "diff"])
      }
      if let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
         let diff = (obj["diff"] as? String) ?? (obj["patch"] as? String) ?? (obj["summary"] as? String) {
        dreamDiffs[cleanId] = diff
        return diff
      }
      if let text = String(data: data, encoding: .utf8), !text.isEmpty {
        dreamDiffs[cleanId] = text
        return text
      }
    } catch {
      lastActionError = "读取 Dream diff 失败：\(error.localizedDescription)"
    }
    return dreamDiffs[cleanId]
  }

  public func refreshMemoryStatus() async {
    guard transport.isCoreAPIConfigured else { return }
    do {
      let data = try await transport.performCoreRequest(method: "GET", segments: ["api", "memory", "status"])
      if let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] {
        if let paused = obj["paused"] as? Bool {
          memoryPaused = paused
          profile.pauseMemory = paused
        } else if let paused = obj["memoryPaused"] as? Bool {
          memoryPaused = paused
          profile.pauseMemory = paused
        } else if let paused = obj["memory_paused"] as? Bool {
          memoryPaused = paused
          profile.pauseMemory = paused
        }
        for key in ["dreamRuns", "dream_runs", "runs"] {
          if let rawRuns = obj[key],
             let runsData = try? JSONSerialization.data(withJSONObject: rawRuns),
             let decoded = try? JSONDecoder().decode([DreamRun].self, from: runsData) {
            dreamRuns = decoded
            break
          }
        }
        if let rawNote = obj["morningNote"] ?? obj["morning_note"],
           let noteData = try? JSONSerialization.data(withJSONObject: rawNote),
           let decoded = try? JSONDecoder().decode(MorningNote.self, from: noteData) {
          morningNote = decoded
        }
        rebuildLatestDreamBrief()
      }
    } catch {
      // Keep cached status if offline.
    }
  }

  public func keepMorningNote() async -> Bool {
    guard let note = morningNote, transport.isCoreAPIConfigured else { return false }
    let targetId = note.dreamId ?? note.id
    do {
      _ = try await transport.performCoreRequest(
        method: "POST",
        segments: ["api", "proposals", "dream", targetId, "keep"],
        jsonBody: ["noteId": note.id]
      )
      morningNote?.status = "kept"
      onToast?("已保留昨晚知识整理")
      return true
    } catch {
      lastActionError = "保留晨报失败：\(error.localizedDescription)"
      return false
    }
  }

  public func revertMorningNote() async -> Bool {
    guard let note = morningNote else { return false }
    let targetId = note.dreamId ?? dreamRuns.first?.dreamId ?? note.id
    return await revertDreamRun(dreamId: targetId)
  }

  public func decodeDreamRunResponse(from data: Data) -> DreamRun? {
    if let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
       let inner = obj["dream"] ?? obj["run"] ?? obj["dreamRun"],
       let innerData = try? JSONSerialization.data(withJSONObject: inner),
       let decoded = try? JSONDecoder().decode(DreamRun.self, from: innerData) {
      return decoded
    }
    return try? JSONDecoder().decode(DreamRun.self, from: data)
  }

  public func upsertDreamRun(_ run: DreamRun) {
    if let idx = dreamRuns.firstIndex(where: { $0.dreamId == run.dreamId }) {
      dreamRuns[idx] = run
    } else {
      dreamRuns.insert(run, at: 0)
    }
    rebuildLatestDreamBrief()
  }

  public func rebuildLatestDreamBrief() {
    if let active = dreamRuns.first(where: { $0.status == "committed" }) {
      latestDreamBrief = DreamBriefSummary(
        dreamId: active.dreamId,
        pagesUpdated: active.pagesUpdated,
        summaryText: "昨晚自动更新了 \(active.pagesUpdated) 页，查看 diff / 一键撤销 (git revert)",
        status: active.status
      )
    } else if let latest = dreamRuns.first {
      let msg = latest.status == "manual_reverted"
        ? "昨晚的 \(latest.pagesUpdated) 页更新已撤销"
        : "昨晚自动更新了 \(latest.pagesUpdated) 页，查看 diff / 一键撤销 (git revert)"
      latestDreamBrief = DreamBriefSummary(
        dreamId: latest.dreamId,
        pagesUpdated: latest.pagesUpdated,
        summaryText: msg,
        status: latest.status
      )
    } else {
      latestDreamBrief = nil
    }
  }

  private func seedDemoAssets() {
    pages = [
      LivePage(
        id: "page_owner_focus",
        title: "本周重点节奏",
        subtitle: "双脑私有页 · 自动归纳",
        kind: .briefing,
        pinned: true,
        autoRefresh: "每日",
        updatedAt: Date(),
        summary: "聚焦 Q2 路线图确认、SDK 发布窗口与高优外部协作响应。",
        sections: [
          LivePageSection(heading: "工作偏好", bullets: ["上午集中处理深度评审", "对外答复先出草稿再确认"])
        ],
        sourceLabel: "Demo"
      )
    ]
    skills = [
      SuperSkill(
        id: "skill_brief",
        command: "/brief",
        name: "晨间简报汇总",
        summary: "汇总未读急件、未决提案与昨晚双脑更新。",
        enabled: true,
        usageCount: 3,
        source: "内置模板 · SKILL.md",
        fileName: "brief.md",
        markdown: "# /brief\n整理今日必须亲手拍板的事项。"
      )
    ]
    rebuildIdentityAndSoulMarkdown()
  }
}
