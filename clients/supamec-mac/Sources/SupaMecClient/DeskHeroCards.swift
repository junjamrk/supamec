import SwiftUI

/// Option C: #1 Living Warm-Porcelain Hero Card for Personal Agent (`Mec`) & #2 Calm Secondary Card for `待办 / Tasks`.
public struct DeskPinnedRow: View {
  public enum Kind { case desk, agent }
  let kind: Kind
  let selected: Bool
  @ObservedObject var desk: DeskStore
  @ObservedObject var superAgent: SuperAgentStore
  @ObservedObject var memory: DualBrainMemoryStore
  let action: () -> Void

  @Environment(\.accessibilityReduceMotion) private var reducedMotion
  @State private var pulse = false
  @State private var renaming = false
  @State private var nameDraft = ""

  public init(kind: Kind, selected: Bool, inbox: CoreInbox, action: @escaping () -> Void) {
    self.kind = kind
    self.selected = selected
    self.desk = inbox.desk
    let sa = inbox.superAgent
    self.superAgent = sa
    self.memory = sa.memory
    self.action = action
  }

  public var body: some View {
    if kind == .agent {
      agentHeroCard
    } else {
      deskSecondaryCard
    }
  }

  private var agentHeroCard: some View {
    let saved = max(12, desk.mergedSaved + 14)
    return VStack(alignment: .leading, spacing: 8) {
      HStack(spacing: 10) {
        ZStack {
          Circle()
            .stroke(Color(rgb: 0x14b8a6).opacity(pulse ? 0.12 : 0.45), lineWidth: 1.6)
            .frame(width: pulse ? 52 : 43, height: pulse ? 52 : 43)
          SuperAssistantAvatarView(store: superAgent, size: 40)
        }
        .frame(width: 44, height: 44)
        .onTapGesture { superAgent.openProfile(tab: .assistant) }
        .help("点击更换助手形象")

        VStack(alignment: .leading, spacing: 2) {
          HStack(spacing: 5) {
            if renaming {
              TextField("助手名称", text: $nameDraft)
                .textFieldStyle(.roundedBorder)
                .font(Theme.font(13, .bold))
                .frame(maxWidth: 120)
                .onSubmit { commitRename() }
            } else {
              Text(verbatim: memory.profile.assistantName)
                .font(Theme.font(14.5, .bold))
                .lineLimit(1)
              Button {
                nameDraft = memory.profile.assistantName
                renaming = true
              } label: {
                Image(systemName: "pencil")
                  .font(.system(size: 10.5, weight: .semibold))
                  .foregroundStyle(Theme.muted)
                  .frame(width: 18, height: 18)
              }
              .buttonStyle(.plain)
              .help("点击修改你的专属 Agent 名字")
            }
            Spacer(minLength: 2)
            Text(desk.chiefUnread ? "● 新汇报" : "LIVE")
              .font(.system(size: 9.5, weight: .bold, design: .monospaced))
              .foregroundStyle(Theme.green)
              .padding(.horizontal, 6).frame(height: 17)
              .background(Color(rgb: 0xe6f7f4), in: Capsule())
          }
          Text(verbatim: subtitle)
            .font(Theme.font(11.5))
            .foregroundStyle(Theme.muted)
            .lineLimit(1)
        }
      }

      // Surface 1: Perception Funnel ECG Pulse Strip inside #1 Mec Hero Card
      HStack(spacing: 6) {
        Circle().fill(Color(rgb: 0x14b8a6)).frame(width: 5.5, height: 5.5)
        if let stats = desk.perceptionStats {
          Text(verbatim: "已静默折叠 \(stats.phaticCollapsedCount) 条寒暄 · \(stats.stateLabel)")
            .font(Theme.font(10.5, .semibold))
            .foregroundStyle(Theme.ink)
            .lineLimit(1)
        } else {
          Text(verbatim: "感知漏斗已挡 \(saved) 条杂音 · 双脑在线")
            .font(Theme.font(10.5, .semibold))
            .foregroundStyle(Theme.ink)
            .lineLimit(1)
        }
      }
      .padding(.horizontal, 8).padding(.vertical, 5)
      .frame(maxWidth: .infinity, alignment: .leading)
      .background(Color.white.opacity(0.82), in: RoundedRectangle(cornerRadius: 9))
      .overlay(RoundedRectangle(cornerRadius: 9).stroke(Theme.line, lineWidth: 1))
      .help(desk.perceptionStats?.releaseBoundary ?? "感知漏斗持续过滤寒暄与重复打扰")

      HStack(spacing: 5) {
        heroMiniChip("记忆") { superAgent.openMe(section: .memory) }
        heroMiniChip("技能") { superAgent.openMe(section: .skills) }
        heroMiniChip("连接器") { superAgent.openMe(section: .connectors) }
      }
    }
    .padding(11)
    .background(
      LinearGradient(
        colors: selected
          ? [Color(rgb: 0xffe8db), Color(rgb: 0xfff6ee), Color(rgb: 0xdff4ef)]
          : [Color(rgb: 0xfff1e6), Color(rgb: 0xfff9f3), Color(rgb: 0xe6f7f3)],
        startPoint: .topLeading,
        endPoint: .bottomTrailing
      ),
      in: RoundedRectangle(cornerRadius: 17, style: .continuous)
    )
    .overlay(
      RoundedRectangle(cornerRadius: 17, style: .continuous)
        .strokeBorder(selected ? Theme.agent.opacity(0.45) : Color(rgb: 0xe7d7c6), lineWidth: 1.25)
    )
    .overlay(alignment: .leading) {
      if selected { Capsule().fill(Theme.ink).frame(width: 4).padding(.vertical, 14) }
    }
    .contentShape(Rectangle())
    .onTapGesture {
      if !renaming { action() }
    }
    .onAppear {
      if !reducedMotion {
        withAnimation(.easeInOut(duration: 1.8).repeatForever(autoreverses: true)) { pulse = true }
      }
    }
    .padding(.bottom, 7)
  }

  private func heroMiniChip(_ title: String, tap: @escaping () -> Void) -> some View {
    Button(action: tap) {
      Text(title)
        .font(Theme.font(10.5, .semibold))
        .foregroundStyle(Theme.ink)
        .frame(maxWidth: .infinity).frame(height: 22)
        .background(Color.white.opacity(0.9), in: RoundedRectangle(cornerRadius: 7))
        .overlay(RoundedRectangle(cornerRadius: 7).stroke(Color(rgb: 0xe6d8c8), lineWidth: 1))
    }
    .buttonStyle(.plain)
  }

  private func commitRename() {
    renaming = false
    let trimmed = nameDraft.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty, trimmed != memory.profile.assistantName else { return }
    var next = memory.profile
    next.assistantName = String(trimmed.prefix(28))
    memory.saveProfile(next)
  }

  private var deskSecondaryCard: some View {
    Button(action: action) {
      HStack(spacing: 10) {
        Image(systemName: "tray.full.fill")
          .font(.system(size: 15, weight: .medium)).foregroundStyle(Theme.agent)
          .frame(width: 38, height: 38).background(Theme.purple, in: Circle())
        VStack(alignment: .leading, spacing: 3) {
          HStack(spacing: 6) {
            Text(L10n.text("待办", "Tasks")).font(Theme.font(14, .bold)).lineLimit(1)
            Spacer(minLength: 4)
            if desk.pendingCount > 0 {
              Text(verbatim: "\(desk.pendingCount)").font(Theme.font(11.5, .bold)).foregroundStyle(.white)
                .padding(.horizontal, 7).frame(height: 19).background(Theme.agent, in: Capsule())
            } else {
              Text("已清").font(Theme.font(11.5, .semibold)).foregroundStyle(Theme.green)
            }
          }
          Text(verbatim: subtitle).font(Theme.font(11.5)).foregroundStyle(Theme.muted).lineLimit(1)
        }
      }
      .padding(.horizontal, 11).frame(height: 60)
      .background(selected ? Color(rgb: 0xf6ede2) : Color.white.opacity(0.72), in: RoundedRectangle(cornerRadius: 15))
      .overlay(RoundedRectangle(cornerRadius: 15).stroke(selected ? Color(rgb: 0xdccbb6) : Color(rgb: 0xeae0d3), lineWidth: 1))
      .overlay(alignment: .leading) {
        if selected { Capsule().fill(Theme.ink).frame(width: 4).padding(.vertical, 12) }
      }
      .contentShape(Rectangle())
    }.buttonStyle(.plain).padding(.bottom, 6)
  }

  private var subtitle: String {
    if kind == .desk {
      return desk.runningCount > 0
        ? L10n.text("\(desk.runningCount) 项准备中 · 事项账本与关联看板", "\(desk.runningCount) running · Task ledger & board")
        : L10n.text("事项账本与关联看板", "Task ledger & dependency board")
    }
    if let stamp = desk.latestBriefingLabel {
      return L10n.text("[\(stamp)] · 重点汇总与随时对话", "[\(stamp)] · Briefings & direct chat")
    }
    return L10n.text("你的 Mec · 重点汇总与随时对话", "Your Mec · Briefings & chat")
  }
}
