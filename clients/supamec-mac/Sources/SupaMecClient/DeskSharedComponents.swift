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
      .background(Theme.ink.opacity(0.07), in: Capsule())
  }
}

/// Toggles the UI language between zh and en (writes `desktop.language`, shared with Settings).
struct DeskLanguageButton: View {
  @AppStorage(L10n.languageKey) private var appLanguage: String = "system"
  var body: some View {
    Button {
      appLanguage = L10n.isEnglish(language: appLanguage) ? "zh" : "en"
    } label: {
      Text(sessionText("mobile_switch_language"))
        .font(.system(size: 11.5, weight: .bold, design: .monospaced))
        .foregroundStyle(Theme.ink)
        .padding(.horizontal, 10).frame(height: 30)
        .background(Theme.ink.opacity(0.07), in: Capsule())
    }
    .help(sessionText("rail_lang_tip"))
    .accessibilityIdentifier("header.language")
  }
}

struct DeskStopButton: View {
  @ObservedObject var desk: DeskStore
  var body: some View {
    let paused = desk.pause == .paused
    Button {
      desk.setFrozen(!paused)
    } label: {
      HStack(spacing: 5) {
        Circle().fill(paused ? .white : Color(rgb: 0xc0352b)).frame(width: 7, height: 7)
        Text(sessionText(paused ? "btn_stopped" : "btn_stop")).font(Theme.font(12, .semibold))
      }
      .foregroundStyle(paused ? .white : Theme.ink)
      .padding(.horizontal, 12).frame(height: 30)
      .background(paused ? Color(rgb: 0xc0352b) : Theme.ink.opacity(0.07), in: Capsule())
    }
    .help(sessionText(paused ? "resume_send" : "btn_stop_tip"))
    .disabled(desk.pause == .changing)
    .accessibilityIdentifier("desk.stop")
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
        .frame(width: 30, height: 30).background(Theme.ink.opacity(0.07), in: Circle())
    }
    .help(sessionText("btn_privacy_tip"))
    .accessibilityLabel(sessionText("btn_privacy_tip"))
    .accessibilityIdentifier("privacy.mask")
  }
}

struct DeskFrozenBanner: View {
  @ObservedObject var desk: DeskStore
  var body: some View {
    HStack {
      switch desk.pause {
      case .active:
        EmptyView()
      case .paused:
        Text(sessionText("frozen_banner"))
        Spacer()
        Button(sessionText("resume_send")) { desk.setFrozen(false) }.buttonStyle(.bordered)
          .accessibilityIdentifier("desk.resume")
      case .initial, .changing:
        ProgressView().controlSize(.small)
        Text(sessionText("pauseChecking"))
      case .unconfirmed:
        Text(sessionText("pauseUnknown"))
        Spacer()
        Button(sessionText("macRetry")) { Task { await desk.refreshFrozenState() } }.buttonStyle(.bordered)
      }
    }
    .font(Theme.font(12, .medium))
    .foregroundStyle(Theme.ink)
    .padding(.horizontal, 18).padding(.vertical, 8)
    .frame(maxWidth: .infinity)
    .background(Color.red.opacity(0.1))
    .overlay(alignment: .bottom) { Rectangle().fill(Color.red.opacity(0.22)).frame(height: 1) }
  }
}

struct DeskRedLineApprovalBanner: View {
  @ObservedObject var desk: DeskStore
  let pending: DeskPendingRedLineApproval
  @State private var acknowledged = false

  var body: some View {
    VStack(alignment: .leading, spacing: 8) {
      HStack(spacing: 8) {
        Image(systemName: "exclamationmark.shield.fill").foregroundStyle(Theme.agent)
        Text(sessionText("package_red_lines")).font(Theme.font(12.5, .bold))
        Text(sessionText("delivery_check")).font(Theme.font(12))
        Spacer()
        Button(sessionText("btn_cancel")) {
          Task { @MainActor in
            guard desk.currentRedLineApproval == pending else { return }
            await desk.rejectPendingRedLineApproval()
          }
        }
        .font(Theme.font(11.5, .medium)).foregroundStyle(Theme.ink)
        .padding(.horizontal, 10).frame(height: 24)
        .background(Theme.surface, in: Capsule())
        .disabled(desk.episodeReplyBusy)
        Button(sessionText("delivery_submit")) {
          Task { @MainActor in
            guard desk.currentRedLineApproval == pending else { return }
            await desk.confirmPendingRedLineApproval()
          }
        }
        .font(Theme.font(11.5, .semibold)).foregroundStyle(Theme.surface)
        .padding(.horizontal, 12).frame(height: 24)
        .background(Theme.ink, in: Capsule())
        .disabled(!pending.knownRedLines || !acknowledged || desk.episodeReplyBusy)
        .accessibilityIdentifier("desk.review.submit")
      }
      ScrollView {
        VStack(alignment: .leading, spacing: 5) {
          Text(verbatim: pending.targetLabel).font(Theme.font(12, .semibold))
          Text(verbatim: pending.source.stream).font(Theme.font(11.5)).foregroundStyle(Theme.muted)
          Text(verbatim: pending.text).font(Theme.font(13))
            .padding(8).frame(maxWidth: .infinity, alignment: .leading)
            .background(Theme.surface, in: RoundedRectangle(cornerRadius: 8))
          ForEach(pending.redLines, id: \.code) { hit in
            Text(verbatim: "• \(hit.reason)").font(Theme.font(11.5))
          }
          if pending.knownRedLines {
            Toggle(sessionText("delivery_ack"), isOn: $acknowledged).toggleStyle(.checkbox)
              .accessibilityIdentifier("desk.review.acknowledge")
          }
        }
        .textSelection(.enabled)
        .fixedSize(horizontal: false, vertical: true)
      }
      .frame(maxHeight: 144)
    }
    .foregroundStyle(Theme.ink)
    .padding(.horizontal, 18).padding(.vertical, 10)
    .background(Theme.purple)
    .overlay(alignment: .bottom) { Rectangle().fill(Theme.line).frame(height: 1) }
  }
}

struct DeskPrivacyOverlay: View {
  @ObservedObject var desk: DeskStore
  var body: some View {
    ZStack {
      Theme.bg
      VStack(spacing: 12) {
        Text(sessionText("privacy_title")).font(Theme.font(15, .bold))
        Text(sessionText("privacy_desc"))
          .font(Theme.font(12.5)).foregroundStyle(Theme.muted).multilineTextAlignment(.center)
        Button(sessionText("privacy_resume")) { desk.privacyMasked = false }
          .font(Theme.font(12.5, .semibold)).foregroundStyle(Theme.surface)
          .padding(.horizontal, 18).frame(height: 32)
          .background(Theme.ink, in: Capsule())
      }
      .padding(24).frame(maxWidth: 340)
      .background(Theme.surface, in: RoundedRectangle(cornerRadius: 18))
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
        Button(sessionText("conv_undo"), action: onUndo)
          .accessibilityIdentifier("desk.undo")
          .font(Theme.font(12, .semibold)).foregroundStyle(Theme.surface)
          .padding(.horizontal, 12).frame(height: 26)
          .background(Theme.ink, in: Capsule())
      }
      GeometryReader { geo in
        ZStack(alignment: .leading) {
          Capsule().fill(Theme.ink.opacity(0.08))
          Capsule().fill(Theme.agent).frame(width: max(0, geo.size.width * progress))
        }
      }.frame(height: 4)
    }
    .padding(.horizontal, 15).padding(.vertical, 12)
    .frame(width: 340)
    .background(Theme.surface, in: RoundedRectangle(cornerRadius: 16))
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
