import SwiftUI

// MARK: - Surface 5: Self-Evolution Lifecycle Section ("自进化动态") & Dream Cycle GIF Card

struct MeEvolutionRulesSection: View {
  @ObservedObject var memory: DualBrainMemoryStore
  @ObservedObject var desk: DeskStore

  private var rules: [EvolutionRule] {
    desk.evolutionRules.isEmpty ? memory.evolutionRules : desk.evolutionRules
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 10) {
      HStack {
        Text("自进化动态（Self-Evolution）")
          .font(Theme.font(12.5, .bold))
          .foregroundStyle(Theme.ink)
        Badge(text: "\(rules.count)", foreground: Theme.agent, background: Theme.purple)
        Spacer()
        Text("probation · active · tombstoned · owner_locked")
          .font(.system(size: 10, design: .monospaced))
          .foregroundStyle(Theme.muted)
      }

      if rules.isEmpty {
        Text("暂无已触发的自进化规则。日常拍板、改稿纠偏后，系统会记录试用期与采纳率。")
          .font(Theme.font(12))
          .foregroundStyle(Theme.muted)
          .padding(12)
          .frame(maxWidth: .infinity, alignment: .leading)
          .background(Color(rgb: 0xfaf7f2), in: RoundedRectangle(cornerRadius: 12))
          .overlay(RoundedRectangle(cornerRadius: 12).stroke(Theme.line, lineWidth: 1))
      } else {
        ForEach(rules) { rule in
          EvolutionRuleRowCard(rule: rule) { action in
            Task {
              let ok = await desk.actOnEvolutionRule(id: rule.id, action: action)
              if !ok { _ = await memory.actOnEvolutionRule(rule.id, action: action) }
            }
          }
        }
      }
    }
  }
}

struct EvolutionRuleRowCard: View {
  let rule: EvolutionRule
  let onAction: (String) -> Void

  private var statusBadge: (label: String, fg: Color, bg: Color) {
    switch rule.status.lowercased() {
    case "owner_locked":
      return ("owner_locked", Color(rgb: 0x0f766e), Color(rgb: 0xe6f7f4))
    case "active":
      return ("active", Theme.agent, Theme.purple)
    case "tombstoned":
      return ("tombstoned", Color(rgb: 0xb91c1c), Color(rgb: 0xfee2e2))
    default:
      return ("probation", Color(rgb: 0x9a5b13), Color(rgb: 0xfef6e7))
    }
  }

  var body: some View {
    let badge = statusBadge
    let ratePct = Int((rule.positiveRate * 100).rounded())
    VStack(alignment: .leading, spacing: 7) {
      HStack(spacing: 6) {
        Badge(text: badge.label, foreground: badge.fg, background: badge.bg)
        Text(verbatim: rule.title)
          .font(Theme.font(12.5, .semibold))
          .lineLimit(1)
        Spacer()
        Text(verbatim: "\(rule.scopeKey) · 采纳 \(rule.adoptionCount) 次 · 正向 \(ratePct)%")
          .font(.system(size: 10, design: .monospaced))
          .foregroundStyle(Theme.muted)
      }
      if !rule.summary.isEmpty {
        Text(verbatim: rule.summary)
          .font(Theme.font(11.5))
          .foregroundStyle(Theme.muted)
          .fixedSize(horizontal: false, vertical: true)
      }
      if let until = rule.tombstonedUntil, !until.isEmpty, rule.status == "tombstoned" {
        Text(verbatim: "冷静期至：\(until)")
          .font(.system(size: 10, design: .monospaced))
          .foregroundStyle(Color(rgb: 0xb91c1c))
      }
      HStack(spacing: 7) {
        if rule.status != "owner_locked" {
          Button("Lock 锁定") { onAction("lock") }
            .font(Theme.font(11, .semibold)).foregroundStyle(.white)
            .padding(.horizontal, 10).frame(height: 23)
            .background(Theme.green, in: Capsule())
        }
        if rule.status != "tombstoned" {
          Button("Blacklist 拉黑") { onAction("blacklist") }
            .font(Theme.font(11, .semibold)).foregroundStyle(Color(rgb: 0xb91c1c))
            .padding(.horizontal, 10).frame(height: 23)
            .background(Color(rgb: 0xfee2e2), in: Capsule())
        }
        if rule.status == "owner_locked" || rule.status == "tombstoned" {
          Button("Undo 撤销") { onAction("undo") }
            .font(Theme.font(11, .medium)).foregroundStyle(Theme.ink)
            .padding(.horizontal, 10).frame(height: 23)
            .background(Color(rgb: 0xf2f2f5), in: Capsule())
        }
      }
    }
    .padding(11)
    .background(.white, in: RoundedRectangle(cornerRadius: 12))
    .overlay(RoundedRectangle(cornerRadius: 12).stroke(Theme.line, lineWidth: 1))
  }
}
