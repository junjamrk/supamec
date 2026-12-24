import Foundation
import SupaMecAPI
import SwiftUI

/// Active context when jumping from an App Surface's `"改这个" (Modify with Chief)` button (`Q113`),
/// plus live streaming tool-call cards, heartbeat counter, and inline App Preview cards (`A2`, `H5`).
public struct ChiefSurfaceFocusTarget: Equatable, Sendable {
  public let kind: String
  public let targetId: String
  public let title: String
  public let activeTabId: String?
  public let note: String?
  public let stateSummary: String?
  public let editAppRequested: Bool

  public init(
    kind: String = "app",
    targetId: String,
    title: String,
    activeTabId: String? = nil,
    note: String? = nil,
    stateSummary: String? = nil,
    editAppRequested: Bool = true
  ) {
    self.kind = kind
    self.targetId = targetId
    self.title = title
    self.activeTabId = activeTabId
    self.note = note
    self.stateSummary = stateSummary ?? note
    self.editAppRequested = editAppRequested
  }

  /// Structured focus prefix embedded into `question` so `/api/chief/ask` (`.strict()`) stays contract-valid.
  public var promptPrefix: String {
    let tab = (activeTabId?.isEmpty == false) ? activeTabId! : "-"
    let rawState = (stateSummary ?? note ?? "")
      .replacingOccurrences(of: "\n", with: " ")
      .trimmingCharacters(in: .whitespacesAndNewlines)
    return "[Focus Surface: kind=\(kind) id=\(targetId) tab=\(tab) state=\(rawState)]\n"
  }

  public var jsonValue: JSONValue {
    var obj: [String: JSONValue] = [
      "kind": .string(kind),
      "targetId": .string(targetId),
      "title": .string(title),
      "editAppRequested": .bool(editAppRequested),
    ]
    if let activeTabId, !activeTabId.isEmpty { obj["activeTabId"] = .string(activeTabId) }
    if let summary = stateSummary ?? note, !summary.isEmpty {
      obj["stateSummary"] = .string(summary)
      obj["note"] = .string(summary)
    }
    return .object(obj)
  }
}

public struct ChiefStreamingToolCard: Identifiable, Equatable, Sendable {
  public enum Status: String, Equatable, Sendable {
    case running, done, failed
  }

  public let id: String
  public var name: String
  public var preview: String
  public var status: Status
  public var durationMs: Int?
  public var startedAt: Date

  public init(
    id: String,
    name: String,
    preview: String = "",
    status: Status = .running,
    durationMs: Int? = nil,
    startedAt: Date = Date()
  ) {
    self.id = id
    self.name = name
    self.preview = preview
    self.status = status
    self.durationMs = durationMs
    self.startedAt = startedAt
  }
}

public struct ChiefInlineAppPreviewItem: Identifiable, Equatable, Sendable {
  public var id: String { appId }
  public let appId: String
  public let sessionId: String?
  public let title: String
  public let summary: String
  public let tabs: [String]
}

@MainActor
struct ChiefFocusBannerView: View {
  let focus: ChiefSurfaceFocusTarget
  let onClear: () -> Void

  var body: some View {
    HStack(spacing: 8) {
      Circle().fill(Theme.agent).frame(width: 7, height: 7)
      Text(verbatim: bannerTitle)
        .font(Theme.font(12, .bold))
        .foregroundStyle(Theme.ink)
        .lineLimit(1)
      Spacer(minLength: 6)
      Button(sessionText("chief_focus_clear"), action: onClear)
        .buttonStyle(.link)
        .font(Theme.font(12, .semibold))
    }
    .padding(.horizontal, 12)
    .padding(.vertical, 7)
    .background(Theme.agent.opacity(0.12), in: RoundedRectangle(cornerRadius: 11))
    .overlay(RoundedRectangle(cornerRadius: 11).stroke(Theme.agent, lineWidth: 1.4))
    .accessibilityIdentifier("chief.focus.banner")
  }

  private var bannerTitle: String {
    let base = sessionText(focus.kind == "session" ? "chief_focus_session" : "chief_focus_editing_app", ["title": focus.title])
    if let tab = focus.activeTabId, !tab.isEmpty {
      return base + " · " + sessionText("chief_focus_tab", ["tab": tab])
    }
    return base
  }
}

@MainActor
struct ChiefLiveToolStreamView: View {
  let toolCards: [ChiefStreamingToolCard]
  let heartbeatSeconds: Int
  let selfCheckAttempt: Int

  var body: some View {
    VStack(alignment: .leading, spacing: 6) {
      HStack(spacing: 8) {
        Badge(
          text: sessionText("chief_stream_heartbeat", ["sec": String(max(1, heartbeatSeconds))]),
          foreground: Theme.agent,
          background: Theme.purple
        )
        if selfCheckAttempt > 0 {
          Badge(
            text: sessionText("chief_stream_self_check", ["n": String(selfCheckAttempt)]),
            foreground: Theme.agent,
            background: Theme.agent.opacity(0.14)
          )
        }
      }
      ForEach(toolCards) { card in
        HStack(spacing: 8) {
          Badge(text: statusBadge(for: card), foreground: fg(for: card), background: bg(for: card))
          Text(verbatim: detailTitle(for: card))
            .font(Theme.font(11.5, .semibold))
            .foregroundStyle(Theme.ink)
            .lineLimit(1)
          if !card.preview.isEmpty {
            Text(verbatim: card.preview)
              .font(.system(size: 11, design: .monospaced))
              .foregroundStyle(Theme.muted)
              .lineLimit(1)
          }
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 6)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Theme.ink.opacity(0.045), in: RoundedRectangle(cornerRadius: 10))
        .overlay(RoundedRectangle(cornerRadius: 10).stroke(Theme.line, lineWidth: 1))
      }
    }
    .accessibilityElement(children: .contain)
    .accessibilityLabel(sessionText("chief_live_tools_a11y"))
    .accessibilityIdentifier("chief.stream.tools")
  }

  private func statusBadge(for card: ChiefStreamingToolCard) -> String {
    switch card.status {
    case .running: return sessionText("chief_tool_running")
    case .failed: return sessionText("chief_tool_failed")
    case .done: return sessionText("chief_tool_done")
    }
  }

  private func detailTitle(for card: ChiefStreamingToolCard) -> String {
    switch card.status {
    case .running:
      return sessionText("chief_stream_tool_running", ["name": card.name])
    case .failed:
      return sessionText("chief_stream_tool_failed", ["name": card.name])
    case .done:
      return sessionText("chief_stream_tool_done", ["name": card.name, "ms": String(max(0, card.durationMs ?? 0))])
    }
  }

  private func fg(for card: ChiefStreamingToolCard) -> Color {
    switch card.status {
    case .running: return Theme.agent
    case .failed: return Color(rgb: 0xc0352b)
    case .done: return Theme.green
    }
  }

  private func bg(for card: ChiefStreamingToolCard) -> Color {
    switch card.status {
    case .running: return Theme.purple
    case .failed: return Color(rgb: 0xc0352b).opacity(0.14)
    case .done: return Theme.green.opacity(0.14)
    }
  }
}

@MainActor
struct ChiefInlineAppPreviewCardView: View {
  let preview: ChiefInlineAppPreviewItem
  let sessions: [SessionRecord]
  let onOpenSession: (String) -> Void

  var body: some View {
    let targetSession = sessions.first {
      $0.id == preview.sessionId || ($0.kind == .app && $0.packId == preview.appId)
    }
    VStack(alignment: .leading, spacing: 8) {
      HStack(spacing: 8) {
        Badge(text: sessionText("chief_app_preview_title"), foreground: Theme.green, background: Theme.green.opacity(0.14))
        Text(verbatim: preview.title).font(Theme.font(14, .bold))
        Spacer(minLength: 6)
        if let targetSession {
          Button(sessionText("chief_app_preview_open") + " →") {
            onOpenSession(targetSession.id)
          }
          .buttonStyle(.borderedProminent)
          .controlSize(.small)
        }
      }
      if !preview.summary.isEmpty {
        Text(verbatim: preview.summary).font(Theme.font(12)).foregroundStyle(.secondary)
      }
      if !preview.tabs.isEmpty {
        HStack(spacing: 6) {
          ForEach(preview.tabs, id: \.self) { tab in
            Badge(text: tab, foreground: Theme.muted, background: Theme.ink.opacity(0.06))
          }
        }
      }
    }
    .padding(14)
    .background(Theme.surface, in: RoundedRectangle(cornerRadius: 14))
    .overlay(RoundedRectangle(cornerRadius: 14).stroke(Theme.ink, lineWidth: 1.4))
    .accessibilityIdentifier("chief.appPreview." + preview.appId)
  }
}
