import SwiftUI

// MARK: - Core v2 Super Agent API Models

struct SuperAgentEvidence: Decodable, Equatable {
  let kind: String
  let ref: String
}

struct SuperAgentCandidate: Decodable, Identifiable, Equatable {
  let id: String
  let owner: String?
  let project: String?
  let tier: String
  let sourceKind: String
  let stream: String
  let anchor: String?
  let entityKey: String?
  let sender: String?
  let template: String?
  let title: String
  let quote: String?
  let reason: String?
  let confidence: String?
  let urgency: String?
  let dueAt: String?
  let state: String?
  let evidence: [SuperAgentEvidence]?
  let occurredAt: String?
}

struct SuperAgentFunnelItem: Decodable, Identifiable, Equatable {
  let tier: String
  let kind: String
  let id: String
  let title: String
  let project: String
  let category: String
  let confidence: String?
  let urgency: String?
  let freshness: String?
  let checkedAt: String?
  let dueAt: String?
  let reason: String?
  let candidate: SuperAgentCandidate?

  var evidenceCount: Int {
    max(1, candidate?.evidence?.count ?? 1)
  }
}

struct SuperAgentFunnelCounts: Decodable, Equatable {
  let L1: Int
  let L2: Int
  let L3: Int
  let done_today: Int?
  let snoozed: Int?
  let sensitivity_blocked: Int?
}

struct SuperAgentGap: Decodable, Equatable {
  let connector: String?
  let stream: String?
  let reason: String?
}

struct SuperAgentUnrecognizedTemplate: Decodable, Equatable {
  let template: String
  let count: Int
}

struct SuperAgentFunnelPage: Decodable, Equatable {
  let L1: [SuperAgentFunnelItem]
  let L2: [SuperAgentFunnelItem]
  let L3: [SuperAgentFunnelItem]
  let counts: SuperAgentFunnelCounts
  let asOf: String?
  let lastCheckedAt: String?
  let pureRead: Bool?
  let gaps: [SuperAgentGap]?
  let deadLetters: Int?
  let unrecognizedTemplates: [SuperAgentUnrecognizedTemplate]?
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

struct SuperAgentLearning: Decodable, Identifiable, Equatable {
  let id: String
  let section: String
  let project: String
  let key: String
  let proposedValue: String
  let reason: String?
  let sourceRef: String?
  let origin: String?
  let status: String
}

struct SuperAgentLearningList: Decodable {
  let items: [SuperAgentLearning]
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

struct SuperAgentDigest: Decodable, Equatable {
  let slot: String
  let generatedAt: String?
  let text: String?
  let lines: [String]?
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

struct SuperAgentDraftRecord: Decodable {
  struct Intent: Decodable {
    let idempotencyKey: String
    let draftRevision: Int?
    let state: String?
    let redLines: [String]?
  }
  let intent: Intent?
  let idempotencyKey: String?
  let redLines: [String]?
}

// MARK: - Native SwiftUI L0–L3 Funnel & Governance View

struct DeskFunnelView: View {
  @ObservedObject var desk: DeskStore
  @State private var l3Expanded = false
  @State private var digestExpanded = false
  @State private var memoryExpanded = false
  @State private var newMemSection = "memory"
  @State private var newMemKey = ""
  @State private var newMemValue = ""

  var body: some View {
    ScrollView {
      VStack(alignment: .leading, spacing: 18) {
        if let toast = desk.superAgentToast {
          HStack(spacing: 8) {
            Image(systemName: "checkmark.circle.fill").foregroundStyle(Theme.agent)
            Text(verbatim: toast).font(Theme.font(12.5, .medium))
            Spacer()
            Button("关闭") { desk.superAgentToast = nil }
              .font(Theme.font(12, .semibold)).foregroundStyle(Theme.muted)
          }
          .padding(.horizontal, 14).padding(.vertical, 9)
          .background(Theme.purple, in: RoundedRectangle(cornerRadius: 12))
        }

        if let funnel = desk.funnelPage {
          kpiStrip(funnel)
          alertsStrip(funnel)
          if let digest = desk.latestDigest {
            digestCard(digest)
          }
          tierSection(
            title: "L1 · 立即处理",
            subtitle: "高置信度紧急事项（逾期 / P0 / 高危安全 / 关键审批），允许即时提醒",
            items: funnel.L1,
            accent: Color(rgb: 0xc2410c),
            badgeBg: Color(rgb: 0xffedd5),
            emptyText: "暂无需要立刻打断处理的 L1 事项。"
          )
          tierSection(
            title: "L2 · 今日台账",
            subtitle: "明确待办与跨群去重后的系统卡片，进入早晚简报，不弹窗打扰",
            items: funnel.L2,
            accent: Theme.agent,
            badgeBg: Theme.purple,
            emptyText: "今日 L2 台账已清零。"
          )
          l3DrawerSection(funnel.L3)
          if !desk.quickMutes.isEmpty {
            mutesSection
          }
          learningsSection
          memorySection
        } else {
          VStack(alignment: .leading, spacing: 8) {
            Text("L0–L3 分级漏斗未启用").font(Theme.font(15, .bold))
            Text("当前连接的本机 Core 暂未暴露 `/api/funnel` 接口。请使用 Super Agent Core v2 启动后再刷新。")
              .font(Theme.font(13)).foregroundStyle(Theme.muted)
            Button("重新检测 Core v2") { Task { await desk.refresh() } }
              .font(Theme.font(12.5, .semibold)).foregroundStyle(.white)
              .padding(.horizontal, 14).frame(height: 30)
              .background(Theme.ink, in: Capsule())
              .padding(.top, 4)
          }
          .padding(20)
          .frame(maxWidth: .infinity, alignment: .leading)
          .background(Color(rgb: 0xf8f7f5), in: RoundedRectangle(cornerRadius: 16))
        }
      }
      .padding(.horizontal, 24).padding(.vertical, 18)
      .frame(maxWidth: .infinity, alignment: .leading)
    }
    .background(.white)
  }

  private func kpiStrip(_ funnel: SuperAgentFunnelPage) -> some View {
    let blocked = funnel.counts.sensitivity_blocked ?? 0
    let done = funnel.counts.done_today ?? 0
    let dead = funnel.deadLetters ?? 0
    let gaps = funnel.gaps?.count ?? 0
    return DeskFlowLayout(spacing: 10, lineSpacing: 10) {
      kpiPill("L1 立即", count: funnel.counts.L1, fg: Color(rgb: 0xc2410c), bg: Color(rgb: 0xffedd5))
      kpiPill("L2 今日", count: funnel.counts.L2, fg: Theme.agent, bg: Theme.purple)
      kpiPill("L3 待核", count: funnel.counts.L3, fg: Color(rgb: 0x475569), bg: Color(rgb: 0xf1f5f9))
      kpiPill("今日已结", count: done, fg: Theme.green, bg: Color(rgb: 0xe8f3ec))
      kpiPill("敏感拦截", count: blocked, fg: Color(rgb: 0x9a5b13), bg: Color(rgb: 0xfef6e7))
      kpiPill("待审学习", count: desk.pendingLearnings.count, fg: Theme.agent, bg: Color(rgb: 0xf4effe))
      kpiPill("快捷静音", count: desk.quickMutes.count, fg: Theme.muted, bg: Color(rgb: 0xf4f4f4))
      if dead > 0 {
        kpiPill("死信批次", count: dead, fg: Color(rgb: 0xb91c1c), bg: Color(rgb: 0xfee2e2))
      }
      if gaps > 0 {
        kpiPill("历史缺口", count: gaps, fg: Color(rgb: 0x9a5b13), bg: Color(rgb: 0xfef6e7))
      }
    }
  }

  private func kpiPill(_ label: String, count: Int, fg: Color, bg: Color) -> some View {
    HStack(spacing: 7) {
      Text(label).font(Theme.font(12, .medium)).foregroundStyle(Theme.muted)
      Text(verbatim: "\(count)").font(Theme.font(14, .bold)).foregroundStyle(fg)
    }
    .padding(.horizontal, 12).padding(.vertical, 7)
    .background(bg, in: Capsule())
  }

  @ViewBuilder
  private func alertsStrip(_ funnel: SuperAgentFunnelPage) -> some View {
    let dead = funnel.deadLetters ?? 0
    let gaps = funnel.gaps?.count ?? 0
    let blocked = funnel.counts.sensitivity_blocked ?? 0
    if dead > 0 || gaps > 0 || blocked > 0 {
      HStack(spacing: 10) {
        Image(systemName: "shield.lefthalf.filled").foregroundStyle(Color(rgb: 0x9a5b13))
        Text(verbatim: [
          blocked > 0 ? "隐私路由已拦截 \(blocked) 条高敏/未知敏感度消息外发" : nil,
          gaps > 0 ? "\(gaps) 段历史消息待补齐" : nil,
          dead > 0 ? "\(dead) 个分类失败批次已入死信队列" : nil,
        ].compactMap { $0 }.joined(separator: " · "))
          .font(Theme.font(12)).foregroundStyle(Color(rgb: 0x9a5b13))
        Spacer()
      }
      .padding(.horizontal, 13).padding(.vertical, 8)
      .background(Color(rgb: 0xfef6e7), in: RoundedRectangle(cornerRadius: 10))
    }
  }

  private func digestCard(_ digest: SuperAgentDigest) -> some View {
    let slotName = digest.slot == "morning" ? "早报" : digest.slot == "noon" ? "午报" : "晚报"
    let summary = digest.lines?.first ?? digest.text?.components(separatedBy: "\n").first ?? "已生成最新分级简报"
    let fullText = digest.text ?? (digest.lines ?? []).joined(separator: "\n")
    return VStack(alignment: .leading, spacing: 8) {
      Button {
        digestExpanded.toggle()
      } label: {
        HStack(spacing: 8) {
          Badge(text: "分级\(slotName)", foreground: Theme.agent, background: Theme.purple)
          Text(verbatim: summary).font(Theme.font(13, .semibold)).lineLimit(digestExpanded ? nil : 1)
          Spacer()
          Image(systemName: digestExpanded ? "chevron.up" : "chevron.down")
            .font(.system(size: 11, weight: .semibold)).foregroundStyle(Theme.muted)
        }
        .contentShape(Rectangle())
      }.buttonStyle(.plain)

      if digestExpanded && !fullText.isEmpty {
        Text(verbatim: fullText)
          .font(Theme.font(12.5))
          .foregroundStyle(Theme.ink.opacity(0.88))
          .textSelection(.enabled)
          .padding(.top, 4)
      }
    }
    .padding(13)
    .background(Color(rgb: 0xf8f6fe), in: RoundedRectangle(cornerRadius: 14))
    .overlay(RoundedRectangle(cornerRadius: 14).stroke(Theme.agent.opacity(0.14), lineWidth: 1))
  }

  private func tierSection(
    title: String,
    subtitle: String,
    items: [SuperAgentFunnelItem],
    accent: Color,
    badgeBg: Color,
    emptyText: String
  ) -> some View {
    VStack(alignment: .leading, spacing: 9) {
      HStack(alignment: .firstTextBaseline, spacing: 8) {
        Text(title).font(Theme.font(15, .bold))
        Text(verbatim: "\(items.count)")
          .font(Theme.font(11.5, .bold)).foregroundStyle(accent)
          .padding(.horizontal, 7).padding(.vertical, 2)
          .background(badgeBg, in: Capsule())
        Text(subtitle).font(Theme.font(12)).foregroundStyle(Theme.muted).lineLimit(1)
        Spacer()
      }
      if items.isEmpty {
        Text(emptyText).font(Theme.font(12.5)).foregroundStyle(Theme.muted)
          .padding(.horizontal, 14).padding(.vertical, 11)
          .frame(maxWidth: .infinity, alignment: .leading)
          .background(Color(rgb: 0xfafaf9), in: RoundedRectangle(cornerRadius: 12))
      } else {
        ForEach(items) { item in
          funnelRow(item, accent: accent, badgeBg: badgeBg, allowPromote: false)
        }
      }
    }
  }

  private func l3DrawerSection(_ items: [SuperAgentFunnelItem]) -> some View {
    VStack(alignment: .leading, spacing: 9) {
      Button {
        l3Expanded.toggle()
      } label: {
        HStack(spacing: 8) {
          Image(systemName: l3Expanded ? "chevron.down" : "chevron.right")
            .font(.system(size: 11, weight: .semibold)).foregroundStyle(Theme.muted)
          Text("L3 · 可能要处理（默认折叠抽屉）").font(Theme.font(15, .bold))
          Text(verbatim: "\(items.count)")
            .font(Theme.font(11.5, .bold)).foregroundStyle(Color(rgb: 0x475569))
            .padding(.horizontal, 7).padding(.vertical, 2)
            .background(Color(rgb: 0xf1f5f9), in: Capsule())
          Text("@所有人 · 群内泛提及 · 未识别卡片 · 知识冲突").font(Theme.font(12)).foregroundStyle(Theme.muted).lineLimit(1)
          Spacer()
          Text(l3Expanded ? "收起" : "展开抽屉").font(Theme.font(12, .semibold)).foregroundStyle(Theme.agent)
        }
        .padding(.horizontal, 14).padding(.vertical, 11)
        .background(Color(rgb: 0xf6f6f7), in: RoundedRectangle(cornerRadius: 12))
        .contentShape(Rectangle())
      }.buttonStyle(.plain)

      if l3Expanded {
        if items.isEmpty {
          Text("抽屉为空，没有低置信度待核候选。").font(Theme.font(12.5)).foregroundStyle(Theme.muted)
            .padding(.horizontal, 14).padding(.vertical, 8)
        } else {
          ForEach(items) { item in
            funnelRow(item, accent: Color(rgb: 0x475569), badgeBg: Color(rgb: 0xf1f5f9), allowPromote: true)
          }
        }
      }
    }
  }

  private func funnelRow(_ item: SuperAgentFunnelItem, accent: Color, badgeBg: Color, allowPromote: Bool) -> some View {
    VStack(alignment: .leading, spacing: 6) {
      HStack(alignment: .top, spacing: 8) {
        Text(verbatim: item.title)
          .font(Theme.font(13.5, .semibold))
          .fixedSize(horizontal: false, vertical: true)
        Spacer(minLength: 6)
        if item.evidenceCount > 1 {
          Badge(text: "合并 \(item.evidenceCount) 条证据", foreground: Theme.green, background: Color(rgb: 0xe8f3ec))
        }
        if let fresh = item.freshness {
          Badge(text: freshnessLabel(fresh), foreground: Theme.muted, background: Color(rgb: 0xf4f4f4))
        }
        Badge(text: sourceLabel(item), foreground: accent, background: badgeBg)
      }
      if let quote = item.candidate?.quote, !quote.isEmpty {
        Text(verbatim: quote).font(Theme.font(12)).foregroundStyle(Theme.muted).lineLimit(2)
      }
      HStack(spacing: 8) {
        Text(verbatim: item.project).font(Theme.font(11.5, .medium)).foregroundStyle(Theme.muted)
        if let reason = item.reason, !reason.isEmpty {
          Text(verbatim: "· \(reason)").font(Theme.font(11.5)).foregroundStyle(Theme.muted).lineLimit(1)
        }
        Spacer()
        if let cand = item.candidate {
          if allowPromote {
            actionChip("升格 L2", fg: .white, bg: Theme.ink) {
              Task { await desk.sendFunnelFeedback(candidateId: cand.id, action: "promote") }
            }
          }
          actionChip("忽略", fg: Theme.muted, bg: Color(rgb: 0xf3f4f6)) {
            Task { await desk.sendFunnelFeedback(candidateId: cand.id, action: "dismiss") }
          }
          if let tmpl = cand.template, !tmpl.isEmpty {
            actionChip("静音模板", fg: Color(rgb: 0x9a5b13), bg: Color(rgb: 0xfef6e7)) {
              Task { await desk.sendFunnelFeedback(candidateId: cand.id, action: "mute_template") }
            }
          }
          actionChip("静音会话", fg: Theme.muted, bg: Color(rgb: 0xf3f4f6)) {
            Task { await desk.sendFunnelFeedback(candidateId: cand.id, action: "mute_stream") }
          }
          if cand.sender != nil {
            actionChip("静音发送者", fg: Theme.muted, bg: Color(rgb: 0xf3f4f6)) {
              Task { await desk.sendFunnelFeedback(candidateId: cand.id, action: "mute_sender") }
            }
          }
        }
      }
    }
    .padding(.horizontal, 14).padding(.vertical, 11)
    .background(.white, in: RoundedRectangle(cornerRadius: 12))
    .overlay(alignment: .leading) {
      Capsule().fill(accent).frame(width: 3).padding(.vertical, 9)
    }
    .overlay(RoundedRectangle(cornerRadius: 12).stroke(Theme.line, lineWidth: 1))
  }

  private var mutesSection: some View {
    VStack(alignment: .leading, spacing: 8) {
      Text("已生效的快捷静音（可随时撤销）").font(Theme.font(14, .bold))
      DeskFlowLayout(spacing: 8, lineSpacing: 8) {
        ForEach(desk.quickMutes) { mute in
          HStack(spacing: 6) {
            Text(verbatim: "[\(muteKindLabel(mute.kind))] \(mute.label)")
              .font(Theme.font(12)).lineLimit(1)
            Button("撤销") {
              Task { await desk.undoQuickMute(id: mute.id) }
            }
            .font(Theme.font(11.5, .semibold)).foregroundStyle(Theme.agent)
          }
          .padding(.horizontal, 11).padding(.vertical, 6)
          .background(Color(rgb: 0xf6f6f7), in: Capsule())
        }
      }
    }
  }

  private var learningsSection: some View {
    VStack(alignment: .leading, spacing: 9) {
      HStack(spacing: 8) {
        Text("待审学习 · Review Learnings").font(Theme.font(14.5, .bold))
        Text(verbatim: "\(desk.pendingLearnings.count)")
          .font(Theme.font(11.5, .bold)).foregroundStyle(Theme.agent)
          .padding(.horizontal, 7).padding(.vertical, 2)
          .background(Theme.purple, in: Capsule())
        Text("来自群聊/外部消息的规则提议会先隔离于此，防提示词注入").font(Theme.font(12)).foregroundStyle(Theme.muted).lineLimit(1)
        Spacer()
      }
      if desk.pendingLearnings.isEmpty {
        Text("暂无待确认的记忆或偏好提议。").font(Theme.font(12.5)).foregroundStyle(Theme.muted)
          .padding(.horizontal, 14).padding(.vertical, 10)
          .frame(maxWidth: .infinity, alignment: .leading)
          .background(Color(rgb: 0xfafaf9), in: RoundedRectangle(cornerRadius: 12))
      } else {
        ForEach(desk.pendingLearnings) { item in
          VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 8) {
              Badge(text: item.section.uppercased(), foreground: Theme.agent, background: Theme.purple)
              Text(verbatim: item.key).font(Theme.font(13, .semibold))
              if let origin = item.origin {
                Text(verbatim: "来源：\(origin)").font(Theme.font(11.5)).foregroundStyle(Color(rgb: 0x9a5b13))
              }
              Spacer()
            }
            Text(verbatim: item.proposedValue).font(Theme.font(12.5))
            if let reason = item.reason, !reason.isEmpty {
              Text(verbatim: reason).font(Theme.font(11.5)).foregroundStyle(Theme.muted)
            }
            HStack(spacing: 8) {
              actionChip("采纳写入记忆", fg: .white, bg: Theme.ink) {
                Task { await desk.decideLearning(id: item.id, decision: "accept") }
              }
              actionChip("仅备忘", fg: Theme.agent, bg: Theme.purple) {
                Task { await desk.decideLearning(id: item.id, decision: "note_only") }
              }
              actionChip("驳回", fg: Color(rgb: 0xb91c1c), bg: Color(rgb: 0xfee2e2)) {
                Task { await desk.decideLearning(id: item.id, decision: "dismiss") }
              }
              Spacer()
            }.padding(.top, 2)
          }
          .padding(13)
          .background(Color(rgb: 0xfffdf7), in: RoundedRectangle(cornerRadius: 12))
          .overlay(RoundedRectangle(cornerRadius: 12).stroke(Color(rgb: 0x9a5b13).opacity(0.25), lineWidth: 1))
        }
      }
    }
  }

  private var memorySection: some View {
    VStack(alignment: .leading, spacing: 9) {
      Button {
        memoryExpanded.toggle()
      } label: {
        HStack(spacing: 8) {
          Image(systemName: memoryExpanded ? "chevron.down" : "chevron.right")
            .font(.system(size: 11, weight: .semibold)).foregroundStyle(Theme.muted)
          Text("本人记忆 · Owner Memory").font(Theme.font(14.5, .bold))
          Text(verbatim: "\(desk.ownerMemory.count)")
            .font(Theme.font(11.5, .bold)).foregroundStyle(Theme.muted)
            .padding(.horizontal, 7).padding(.vertical, 2)
            .background(Color(rgb: 0xf3f4f6), in: Capsule())
          Text("仅本人本地操作可直接生效，每条均可一键撤销").font(Theme.font(12)).foregroundStyle(Theme.muted).lineLimit(1)
          Spacer()
          Text(memoryExpanded ? "收起" : "管理").font(Theme.font(12, .semibold)).foregroundStyle(Theme.agent)
        }
        .padding(.horizontal, 14).padding(.vertical, 10)
        .background(Color(rgb: 0xf6f6f7), in: RoundedRectangle(cornerRadius: 12))
        .contentShape(Rectangle())
      }.buttonStyle(.plain)

      if memoryExpanded {
        VStack(alignment: .leading, spacing: 8) {
          HStack(spacing: 8) {
            Picker("分区", selection: $newMemSection) {
              Text("记忆").tag("memory")
              Text("偏好").tag("user")
              Text("原则").tag("soul")
              Text("事实").tag("fact")
            }.labelsHidden().frame(width: 82)
            TextField("键名（如：简报时间）", text: $newMemKey)
              .textFieldStyle(.roundedBorder).frame(width: 170)
            TextField("内容（如：每天 09:00 推早报）", text: $newMemValue)
              .textFieldStyle(.roundedBorder)
            Button("记住") {
              let k = newMemKey.trimmingCharacters(in: .whitespacesAndNewlines)
              let v = newMemValue.trimmingCharacters(in: .whitespacesAndNewlines)
              guard !k.isEmpty, !v.isEmpty else { return }
              Task {
                await desk.writeOwnerMemory(section: newMemSection, key: k, value: v)
                newMemKey = ""
                newMemValue = ""
              }
            }
            .font(Theme.font(12, .semibold)).foregroundStyle(.white)
            .padding(.horizontal, 13).frame(height: 27)
            .background(Theme.ink, in: Capsule())
          }
          ForEach(desk.ownerMemory) { mem in
            HStack(alignment: .top, spacing: 8) {
              Badge(text: mem.section, foreground: Theme.agent, background: Theme.purple)
              VStack(alignment: .leading, spacing: 2) {
                Text(verbatim: mem.key).font(Theme.font(12.5, .semibold))
                Text(verbatim: mem.value).font(Theme.font(12)).foregroundStyle(Theme.muted)
              }
              Spacer()
              Button("撤销") {
                Task { await desk.undoOwnerMemory(id: mem.id) }
              }
              .font(Theme.font(11.5, .semibold)).foregroundStyle(Theme.muted)
            }
            .padding(.horizontal, 12).padding(.vertical, 8)
            .background(.white, in: RoundedRectangle(cornerRadius: 10))
            .overlay(RoundedRectangle(cornerRadius: 10).stroke(Theme.line, lineWidth: 1))
          }
        }
        .padding(12)
        .background(Color(rgb: 0xfafaf9), in: RoundedRectangle(cornerRadius: 12))
      }
    }
  }

  private func actionChip(_ title: String, fg: Color, bg: Color, action: @escaping () -> Void) -> some View {
    Button(action: action) {
      Text(title).font(Theme.font(11.5, .semibold)).foregroundStyle(fg)
        .padding(.horizontal, 9).frame(height: 24)
        .background(bg, in: Capsule())
    }.buttonStyle(.plain)
  }

  private func sourceLabel(_ item: SuperAgentFunnelItem) -> String {
    switch item.candidate?.sourceKind {
    case "recognized_card": return "系统卡片"
    case "unknown_card": return "未识别卡片"
    case "broadcast": return "@所有人"
    case "ambient_mention": return "群内泛提及"
    case "knowledge_conflict": return "知识冲突"
    case "chat_low_conf": return "低置信对话"
    default: return item.category
    }
  }

  private func freshnessLabel(_ raw: String) -> String {
    switch raw {
    case "FRESH": return "已查证·新鲜"
    case "SWR": return "后台刷新中"
    case "EXPIRED": return "观测已过期"
    default: return "未查证"
    }
  }

  private func muteKindLabel(_ raw: String) -> String {
    switch raw {
    case "template": return "模板"
    case "stream": return "会话"
    case "sender": return "发送者"
    default: return raw
    }
  }
}
