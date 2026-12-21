import SupaMecAPI
import SwiftUI

typealias NativeAutomationResult = ListAutomationResultsResponse.Item

@MainActor
struct NativeSessionResults: View {
  let context: SessionContext
  let sessionID: String

  var body: some View {
    NativeAutomationHost(context: context) { scope in
      NativeAutomationRead(scope: scope, failureKey: "auto_results_failed") {
        let detail = try await context.client.send(CoreAPI.getSession(sessionId: sessionID))
        try scope.check()
        guard let current = scope.session(sessionID), detail.session.id == sessionID,
              detail.session.owner == scope.owner, current.specId == detail.session.specId else {
          throw CoreError.identityChanged
        }
        let visible = detail.results.filter {
          $0.session && $0.sessionId == sessionID && ($0.kind != .briefing || scope.chiefID != sessionID)
        }
        // Preserve the generated note union when a briefing is viewed from a session.
        return try CoreJSON.decode([NativeAutomationResult].self, from: CoreJSON.encode(visible))
      } content: { results in
        if !results.isEmpty {
          VStack(alignment: .leading, spacing: 10) {
            HStack {
              Label(sessionText("auto_results"), systemImage: "tray.full")
                .font(.headline)
                .accessibilityAddTraits(.isHeader)
              Spacer()
              NativeAutomationRefresh(scope: scope)
            }
            ForEach(results, id: \.id) { result in
              VStack(alignment: .leading, spacing: 10) {
                HStack(alignment: .firstTextBaseline) {
                  if result.kind == .suggestion {
                    Text(sessionText("suggestions"))
                      .font(.caption.weight(.medium))
                      .padding(.horizontal, 7).padding(.vertical, 3)
                      .background(.purple.opacity(0.12), in: Capsule())
                  }
                  Text(verbatim: nativeResultTitle(result)).font(.headline)
                  Spacer(minLength: 4)
                  Text(verbatim: nativeAutomationStamp(result.at))
                    .font(.caption.monospacedDigit())
                    .foregroundStyle(.secondary)
                }
                NativeAutomationReport(scope: scope, result: result)
              }
              .nativeAutomationCard()
            }
          }
        }
      }
      .id(sessionID)
    }
  }
}

func nativeResultTitle(_ result: NativeAutomationResult) -> String {
  let builtin: String?
  switch result.kind {
  case .briefing: builtin = "briefing"
  case .suggestion: builtin = "look_around"
  case .learning: builtin = "dream"
  default: builtin = nil
  }
  return nativeAutomationCopy(result.title, builtin: builtin)
}

@MainActor
struct NativeAutomationReport: View {
  let scope: NativeAutomationScope
  let result: NativeAutomationResult

  var body: some View {
    let linked = result.lines.map { NativeAutomationResult.ReadingLine(sessionId: $0.sessionId, title: $0.title, text: $0.text) }
    let visible = linked + (result.readingLines ?? [])
    VStack(alignment: .leading, spacing: 7) {
      if !result.text.isEmpty && result.text != result.lines.map({ $0.title + " · " + $0.text }).joined(separator: "\n") {
        Text(verbatim: result.text)
          .textSelection(.enabled)
          .fixedSize(horizontal: false, vertical: true)
      } else if visible.isEmpty {
        Text(sessionText("auto_completed")).foregroundStyle(.secondary)
      }
      ForEach(visible.indices, id: \.self) { index in
        let line = visible[index]
        NativeBriefingLine(scope: scope, line: line, fallbackID: "briefing.line." + line.sessionId + "." + String(index))
      }
    }
    .frame(maxWidth: .infinity, alignment: .leading)
  }
}

@MainActor
struct NativeBriefingLine: View {
  let scope: NativeAutomationScope
  let line: NativeAutomationResult.ReadingLine
  let fallbackID: String
  @State private var hovering = false
  @State private var missing = false

  var body: some View {
    let copy = NativeBriefingCopy(line, fallbackID: fallbackID)
    let sessionID = line.sessionId
    let available = scope.isCurrent && (copy.opensModels || scope.session(sessionID) != nil)
    let hint = sessionText(copy.opensModels ? "reading_open" : available ? "session_open" : "mac_automation_missingSession")
    Button {
      guard scope.isCurrent else { return }
      if copy.opensModels {
        scope.context.navigation.showSettings(.models)
        return
      }
      guard scope.session(sessionID) != nil else {
        missing = true
        return
      }
      scope.context.navigation.open(sessionID)
    } label: {
      HStack(spacing: 12) {
        VStack(alignment: .leading, spacing: 4) {
          Text(verbatim: copy.title).font(.body.weight(.semibold))
          if !copy.text.isEmpty {
            Text(verbatim: copy.text).font(.callout).fixedSize(horizontal: false, vertical: true)
          }
          if !available || missing {
            Text(sessionText("mac_automation_missingSession")).font(.caption).foregroundStyle(.secondary)
          }
        }
        Spacer(minLength: 0)
        if available {
          Image(systemName: "arrow.right").foregroundStyle(Color.accentColor).accessibilityHidden(true)
        }
      }
      .padding(.horizontal, 11)
      .padding(.vertical, 9)
      .background(Color.accentColor.opacity(hovering ? 0.12 : 0.055), in: RoundedRectangle(cornerRadius: 9))
      .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
    .disabled(!available)
    .onChange(of: available) { if $0 { missing = false } }
    .onHover { hovering = $0 }
    .help(hint)
    .accessibilityLabel(Text(verbatim: copy.title + " · " + copy.text))
    .accessibilityHint(hint)
    .accessibilityIdentifier(copy.identifier)
  }
}
