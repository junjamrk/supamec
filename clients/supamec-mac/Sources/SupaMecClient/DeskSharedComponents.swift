import AppKit
import SwiftUI

/// Simple macOS 13+ wrapping layout for badges and clickable draft tokens.
struct DeskFlowLayout: Layout {
  var spacing: CGFloat = 6
  var lineSpacing: CGFloat = 6

  func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
    let maxW = proposal.width ?? .infinity
    var x: CGFloat = 0, y: CGFloat = 0, rowH: CGFloat = 0, usedW: CGFloat = 0
    for view in subviews {
      let s = view.sizeThatFits(ProposedViewSize(width: maxW, height: nil))
      if x > 0 && x + s.width > maxW {
        y += rowH + lineSpacing
        x = 0
        rowH = 0
      }
      x += s.width + spacing
      usedW = max(usedW, x - spacing)
      rowH = max(rowH, s.height)
    }
    return CGSize(width: min(maxW, usedW), height: y + rowH)
  }

  func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
    var x = bounds.minX, y = bounds.minY, rowH: CGFloat = 0
    for view in subviews {
      let s = view.sizeThatFits(ProposedViewSize(width: bounds.width, height: nil))
      if x > bounds.minX && x + s.width > bounds.maxX {
        y += rowH + lineSpacing
        x = bounds.minX
        rowH = 0
      }
      view.place(at: CGPoint(x: x, y: y), proposal: ProposedViewSize(s))
      x += s.width + spacing
      rowH = max(rowH, s.height)
    }
  }
}

enum DeskDrawerContent: Equatable {
  case observation(item: LedgerItem, entry: LedgerItem.Entry, ref: String)
  case message(item: LedgerItem, ref: String)
  case knowledge(KnowledgeReference)
  case ruleEditor(itemId: String)
  case rulesManager
  case ruleDetail(id: String)
  case externalHint(title: String, note: String)
  case brainEvolution
  case driftQuote(OutboundDriftWarning, episodeId: String)
}

/// Pure SwiftUI Chief's Desk (default main stage inside SupaMec), embedding Queue & Spatial Canvas.

struct DeskRefButtonStyle: ViewModifier {
  func body(content: Content) -> some View {
    content.font(.system(size: 11.5, design: .monospaced))
      .foregroundStyle(Theme.agent)
      .padding(.horizontal, 6).padding(.vertical, 2)
      .background(Theme.purple, in: RoundedRectangle(cornerRadius: 6))
  }
}

struct DeskPillStyle: ViewModifier {
  func body(content: Content) -> some View {
    content.font(Theme.font(12, .medium)).foregroundStyle(Theme.ink)
      .padding(.horizontal, 11).frame(height: 30)
      .background(Color(rgb: 0xf4f4f4), in: Capsule())
  }
}

/// Toggles the UI language between zh and en (writes `desktop.language`, shared with Settings).
struct DeskLanguageButton: View {
  @AppStorage(L10n.languageKey) private var appLanguage: String = "system"
  var body: some View {
    Button {
      appLanguage = L10n.isEnglish(language: appLanguage) ? "zh" : "en"
    } label: {
      Text(L10n.isEnglish(language: appLanguage) ? "中文" : "EN")
        .font(.system(size: 11.5, weight: .bold, design: .monospaced))
        .foregroundStyle(Theme.ink)
        .padding(.horizontal, 10).frame(height: 30)
        .background(Color(rgb: 0xf4f4f4), in: Capsule())
    }
    .help(L10n.isEnglish(language: appLanguage) ? "切换为简体中文" : "Switch to English")
  }
}

struct DeskStopButton: View {
  @ObservedObject var desk: DeskStore
  var body: some View {
    Button {
      desk.setFrozen(!desk.frozen)
    } label: {
      HStack(spacing: 5) {
        Circle().fill(desk.frozen ? .white : Color(rgb: 0xc0352b)).frame(width: 7, height: 7)
        Text(desk.frozen ? L10n.text("已暂停", "Paused") : L10n.text("暂停自动", "Pause")).font(Theme.font(12, .semibold))
      }
      .foregroundStyle(desk.frozen ? .white : Theme.ink)
      .padding(.horizontal, 12).frame(height: 30)
      .background(desk.frozen ? Color(rgb: 0xc0352b) : Color(rgb: 0xf4f4f4), in: Capsule())
    }.help(L10n.text("暂停全部待发送回复", "Pause all outbound replies"))
  }
}

struct DeskPrivacyButton: View {
  @ObservedObject var desk: DeskStore
  var body: some View {
    Button {
      desk.privacyMasked.toggle()
    } label: {
      Image(systemName: desk.privacyMasked ? "eye.slash" : "eye")
        .font(.system(size: 13, weight: .medium)).foregroundStyle(Theme.muted)
        .frame(width: 30, height: 30).background(Color(rgb: 0xf4f4f4), in: Circle())
    }.help("手动隐私遮罩（默认窗口失焦保留画面）")
  }
}

struct DeskFrozenBanner: View {
  @ObservedObject var desk: DeskStore
  var body: some View {
    HStack {
      Text(L10n.text("已暂停自动发送。5 秒倒计时队列已取消，仅保留只读核查、本地执行与改稿。", "Outbound sending paused. Countdown queues cancelled; read-only checks and draft editing remain active."))
        .font(Theme.font(12, .medium)).foregroundStyle(Color(rgb: 0xc0352b))
      Spacer()
      Button(L10n.text("恢复发送", "Resume")) { desk.setFrozen(false) }
        .font(Theme.font(12, .semibold)).foregroundStyle(Color(rgb: 0xc0352b))
        .padding(.horizontal, 11).frame(height: 24)
        .overlay(Capsule().stroke(Color(rgb: 0xc0352b), lineWidth: 1))
    }
    .padding(.horizontal, 18).padding(.vertical, 8)
    .background(Color(rgb: 0xfdeeed))
    .overlay(alignment: .bottom) { Rectangle().fill(Color(rgb: 0xc0352b).opacity(0.22)).frame(height: 1) }
  }
}

struct DeskRedLineApprovalBanner: View {
  @ObservedObject var desk: DeskStore
  let pending: DeskPendingRedLineApproval

  var body: some View {
    VStack(alignment: .leading, spacing: 8) {
      HStack(spacing: 8) {
        Image(systemName: "exclamationmark.shield.fill").foregroundStyle(Color(rgb: 0xc0352b))
        Text(verbatim: "触发外发红线（\(pending.redLines.map(\.code).joined(separator: "、"))）· 需本人二次确认")
          .font(Theme.font(12.5, .bold))
          .foregroundStyle(Color(rgb: 0xc0352b))
        Spacer()
        Button("取消") { desk.dismissPendingRedLineApproval() }
          .font(Theme.font(11.5, .medium)).foregroundStyle(Theme.muted)
          .padding(.horizontal, 10).frame(height: 24)
          .background(.white, in: Capsule())
        Button(L10n.text("确认并发送", "Confirm & Send")) {
          Task { await desk.confirmPendingRedLineApproval() }
        }
        .font(Theme.font(11.5, .semibold)).foregroundStyle(.white)
        .padding(.horizontal, 12).frame(height: 24)
        .background(Color(rgb: 0xc0352b), in: Capsule())
      }
      ForEach(pending.redLines, id: \.code) { hit in
        Text(verbatim: "• [\(hit.code)] \(hit.reason)")
          .font(Theme.font(11.5))
          .foregroundStyle(Color(rgb: 0x7f1d1d))
      }
    }
    .padding(.horizontal, 18).padding(.vertical, 10)
    .background(Color(rgb: 0xfef2f2))
    .overlay(alignment: .bottom) { Rectangle().fill(Color(rgb: 0xc0352b).opacity(0.22)).frame(height: 1) }
  }
}

struct DeskPrivacyOverlay: View {
  @ObservedObject var desk: DeskStore
  var body: some View {
    ZStack {
      Color.white.opacity(0.65)
      VStack(spacing: 12) {
        Text("隐私遮罩已开启").font(Theme.font(15, .bold))
        Text("窗口失焦时默认保留画面便于多屏对照。仅在锁屏、休眠或手动点击隐私按钮时遮罩。")
          .font(Theme.font(12.5)).foregroundStyle(Theme.muted).multilineTextAlignment(.center)
        Button("恢复显示") { desk.privacyMasked = false }
          .font(Theme.font(12.5, .semibold)).foregroundStyle(.white)
          .padding(.horizontal, 18).frame(height: 32)
          .background(Theme.ink, in: Capsule())
      }
      .padding(24).frame(maxWidth: 340)
      .background(.white, in: RoundedRectangle(cornerRadius: 18))
      .overlay(RoundedRectangle(cornerRadius: 18).stroke(Theme.line, lineWidth: 1))
      .shadow(color: .black.opacity(0.12), radius: 22, y: 8)
    }
  }
}

struct DeskUndoToast: View {
  let undo: DeskPendingUndo
  let progress: Double
  let onUndo: () -> Void
  var body: some View {
    let leftSec = max(1, Int(ceil(progress * undo.duration)))
    VStack(spacing: 8) {
      HStack(spacing: 12) {
        Text(verbatim: "\(undo.text)（\(leftSec)s）").font(Theme.font(12, .semibold))
        Spacer(minLength: 8)
        Button("撤回", action: onUndo)
          .font(Theme.font(12, .semibold)).foregroundStyle(.white)
          .padding(.horizontal, 12).frame(height: 26)
          .background(Theme.ink, in: Capsule())
      }
      GeometryReader { geo in
        ZStack(alignment: .leading) {
          Capsule().fill(Color.black.opacity(0.08))
          Capsule().fill(Theme.agent).frame(width: max(0, geo.size.width * progress))
        }
      }.frame(height: 4)
    }
    .padding(.horizontal, 15).padding(.vertical, 12)
    .frame(width: 340)
    .background(.white, in: RoundedRectangle(cornerRadius: 16))
    .overlay(RoundedRectangle(cornerRadius: 16).stroke(Theme.line, lineWidth: 1))
    .shadow(color: .black.opacity(0.14), radius: 20, y: 8)
  }
}

public enum DeskSurfaceBadgeFormatter {
  public static func verificationLabel(_ raw: String?) -> String? {
    guard let trimmed = raw?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmed.isEmpty else {
      return nil
    }
    switch trimmed {
    case "verifier_independent": return "[Verifier 已独立核验 ✓]"
    case "slow_tail_converged": return "[慢源超时已收敛]"
    case "verified": return "[已核验 ✓]"
    case "unverified": return "[待核验]"
    default: return trimmed
    }
  }

  public static func slowSourceBadge(_ raw: String?) -> String? {
    guard let trimmed = raw?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmed.isEmpty else {
      return nil
    }
    if trimmed.hasPrefix("[") && trimmed.hasSuffix("]") { return trimmed }
    if trimmed.hasPrefix("慢源超时已收敛") { return "[\(trimmed)]" }
    return "[慢源超时已收敛: \(trimmed)]"
  }
}
