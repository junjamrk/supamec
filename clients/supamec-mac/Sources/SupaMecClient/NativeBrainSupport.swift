import Foundation
import SupaMecAPI
import SwiftUI

struct NativeBrainOwner: Hashable {
  let id: String
  private let client: ObjectIdentifier
  private let navigation: ObjectIdentifier

  @MainActor init?(_ context: SessionContext) {
    guard let owner = context.navigation.chief?.owner, !owner.isEmpty else { return nil }
    id = owner
    client = ObjectIdentifier(context.client)
    navigation = ObjectIdentifier(context.navigation)
  }

  @MainActor func check(_ context: SessionContext) throws {
    try Task.checkCancellation()
    guard self == NativeBrainOwner(context) else { throw CoreError.identityChanged }
  }
}

struct NativeBrainProblem: Error {
  let key: String
  init(_ key: String) { self.key = key }

  static func message(_ error: Error, fallback: String = "mac_brain_failed") -> String {
    if let problem = error as? Self { return sessionText(problem.key) }
    switch error as? CoreError {
    case .forbidden, .missingToken, .invalidOrigin: return sessionText("mac_brain_access")
    case .identityChanged: return sessionText("mac_brain_ownerChanged")
    case .badResponse: return sessionText("mac_brain_response")
    case .badStatus(409), .server(409, _, _): return sessionText("learning_conflict")
    case .badStatus(400), .server(400, _, _): return sessionText("source_invalid")
    case .server(422, let reason, _):
      switch reason {
      case "secret", "unsafe_path", "binary", "unsupported", "malformed", "empty", "too_large", "needs_developer_tools":
        return sessionText("docs_" + reason)
      default: return sessionText("docs_unavailable")
      }
    default: return sessionText(fallback)
    }
  }
}

/// The web formats brain dates with the language's own locale (`toLocaleDateString('zh-CN' | 'en-US')`).
private func nativeBrainDate(_ milliseconds: Int) -> Date {
  Date(timeIntervalSince1970: Double(milliseconds) / 1_000)
}

private var nativeBrainLocale: Locale { Locale(identifier: L10n.isEnglish ? "en_US" : "zh_CN") }

/// "2026/12/17" or "12/17/2026".
func nativeBrainDay(_ milliseconds: Int) -> String {
  nativeBrainDate(milliseconds).formatted(.dateTime.year().month(.defaultDigits).day().locale(nativeBrainLocale))
}

/// "12月16日 03:10" or "Dec 16, 03:10 AM".
func nativeBrainTime(_ milliseconds: Int) -> String {
  nativeBrainDate(milliseconds).formatted(
    .dateTime.month(.abbreviated).day().hour(.twoDigits(amPM: .abbreviated)).minute(.twoDigits).locale(nativeBrainLocale))
}

/// "今天 03:10", "昨天 03:10", or the date and time for anything older (learning-ui.js `dayTime`).
func nativeBrainDayTime(_ milliseconds: Int, now: Date = Date()) -> String {
  let date = nativeBrainDate(milliseconds)
  let calendar = Calendar.current
  let days = calendar.dateComponents([.day], from: calendar.startOfDay(for: date), to: calendar.startOfDay(for: now)).day
  let clock = calendar.dateComponents([.hour, .minute], from: date)
  let time = String(format: "%02d:%02d", clock.hour ?? 0, clock.minute ?? 0)
  switch days {
  case 0: return sessionText("learning_today", ["time": time])
  case 1: return sessionText("learning_yesterday", ["time": time])
  default: return nativeBrainTime(milliseconds)
  }
}

/// Where a memory came from, as the owner may read it. Core's machine references (`owner:http`, `ref:feishu/…`,
/// `work:slug`) are single ASCII tokens and stay hidden; labels written for people ("来自「发布 A 工作群」") show as sent.
func nativeBrainSource(_ reference: String) -> String? {
  if reference.hasPrefix("private:system/") { return sessionText("memory_private") }
  // A machine reference is one token with a scheme or path ("owner:http", "ref:feishu/…", "brain:slug"); a plain word
  // such as "Slack" is a name and shows.
  let machine = reference.range(of: #"^[A-Za-z][\w.@#-]*[:/][\w.:/@#-]*$"#, options: .regularExpression) != nil
  return machine || reference.isEmpty ? nil : reference
}

@MainActor
struct NativeBrainMessage: View {
  let text: String
  var failure = true
  var retry: (() -> Void)?

  var body: some View {
    HStack(alignment: .firstTextBaseline, spacing: 8) {
      Image(systemName: failure ? "exclamationmark.triangle.fill" : "checkmark.circle.fill")
        .foregroundStyle(failure ? Color.orange : Color.green)
        .accessibilityHidden(true)
      Text(text).font(.callout).fixedSize(horizontal: false, vertical: true).textSelection(.enabled)
      Spacer(minLength: 0)
      if let retry { Button(sessionText("brain_retry"), action: retry).controlSize(.small) }
    }
    .padding(10)
    .background((failure ? Color.orange : Color.green).opacity(0.09), in: RoundedRectangle(cornerRadius: 9))
    .accessibilityElement(children: .contain)
  }
}

@MainActor
struct NativeBrainCard<Content: View>: View {
  var tint: Color = .secondary
  var background: Color? = nil
  @ViewBuilder let content: Content

  var body: some View {
    VStack(alignment: .leading, spacing: 8) { content }
      .frame(maxWidth: .infinity, alignment: .leading)
      .padding(14)
      .background(background ?? Theme.surface, in: RoundedRectangle(cornerRadius: 15, style: .continuous))
      .overlay(RoundedRectangle(cornerRadius: 15, style: .continuous)
        .strokeBorder(tint == .secondary ? Theme.line : tint.opacity(0.32), lineWidth: tint == .secondary ? 0.5 : 1))
      .shadow(color: .black.opacity(0.035), radius: 6, y: 2)
      .accessibilityElement(children: .contain)
  }
}

@MainActor
struct NativeBrainSection: View {
  let title: String
  var note: String? = nil
  var empty = false

  var body: some View {
    VStack(alignment: .leading, spacing: 5) {
      (Text(title).font(.headline) + Text(note.map { "   " + $0 } ?? "").font(.callout).foregroundColor(.secondary))
        .accessibilityAddTraits(.isHeader)
      if empty { Text(sessionText("brain_empty")).foregroundStyle(.secondary).padding(.vertical, 6) }
    }
    .fixedSize(horizontal: false, vertical: true)
    .padding(.top, 8)
  }
}

@MainActor
struct NativeBrainTag: View {
  let text: String
  var tint: Color = .secondary

  var body: some View {
    Text(text).font(.caption.weight(.medium)).lineLimit(2)
      .foregroundStyle(.primary)
      .padding(.horizontal, 8).padding(.vertical, 4)
      .background(tint.opacity(0.13), in: RoundedRectangle(cornerRadius: 7))
  }
}

/// One brain row, laid out like the web's `item()`: badge and title on one line, then description and meta, actions on the right.
@MainActor
struct NativeBrainItem<Actions: View>: View {
  var badge: String?
  var tint: Color = .secondary
  let title: String
  var mono = false
  var desc: String?
  var meta: String?
  @ViewBuilder var actions: Actions

  var body: some View {
    HStack(alignment: .center, spacing: 12) {
      VStack(alignment: .leading, spacing: 5) {
        HStack(alignment: .firstTextBaseline, spacing: 8) {
          if let badge { NativeBrainTag(text: badge, tint: tint) }
          Text(title).font(mono ? .system(.body, design: .monospaced).weight(.semibold) : .body.weight(.semibold))
            .textSelection(.enabled).fixedSize(horizontal: false, vertical: true)
        }
        if let desc, !desc.isEmpty {
          Text(desc).textSelection(.enabled).fixedSize(horizontal: false, vertical: true)
        }
        if let meta, !meta.isEmpty {
          Text(meta).font(.callout).foregroundStyle(.secondary).textSelection(.enabled)
            .fixedSize(horizontal: false, vertical: true)
        }
      }
      .frame(maxWidth: .infinity, alignment: .leading)
      HStack(spacing: 12) { actions }.buttonStyle(.link).fixedSize()
    }
  }
}

/// A pill that selects one of several views: the brain's pages and the skill sources.
@MainActor
struct NativeBrainChoice: View {
  let title: String
  var count: Int?
  let selected: Bool
  let action: () -> Void

  var body: some View {
    Button(action: action) {
      HStack(spacing: 5) {
        Text(title)
        if let count { Text(count.formatted()).monospacedDigit().foregroundStyle(.secondary) }
      }
      .font(.callout.weight(selected ? .semibold : .regular))
      .padding(.vertical, 5).padding(.horizontal, 11)
      .background(selected ? Color.accentColor.opacity(0.16) : Color.clear, in: Capsule())
      .contentShape(Capsule())
    }
    .buttonStyle(.plain)
    .accessibilityAddTraits(selected ? .isSelected : [])
  }
}

/// The parts of the brain Core reads separately; each can fail on its own, as on the web (`brain.failed`).
enum NativeBrainPart: Hashable, CaseIterable {
  case memory, preferences, knowledge, skills, learning, readers

  var label: String {
    switch self {
    case .memory: return "mec_chip_memory"
    case .preferences: return "brain_preferences"
    case .knowledge: return "brain_knowledge"
    case .skills: return "brain_skills"
    case .learning: return "brain_learning"
    case .readers: return "brain_readers"
    }
  }

  var failure: String { sessionText("brain_load_failed", ["section": sessionText(label)]) }
}
