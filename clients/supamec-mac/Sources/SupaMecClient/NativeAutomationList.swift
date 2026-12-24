import SupaMecAPI
import SwiftUI

@MainActor
struct NativeAutomationList: View {
  let context: SessionContext
  let specID: String?

  var body: some View {
    NativeAutomationHost(context: context) { scope in
      NativeAutomationRows(scope: scope, specID: specID)
        .id(specID)
    }
  }
}

@MainActor
private struct NativeAutomationRows: View {
  enum Sheet: Identifiable {
    case create(String)
    case details(Routine)

    var id: String {
      switch self {
      case .create(let spec): return "create:" + spec
      case .details(let row): return "details:" + row.routineId
      }
    }
  }

  let scope: NativeAutomationScope
  let specID: String?
  @State private var sheet: Sheet?

  var body: some View {
    VStack(alignment: .leading, spacing: 8) {
      if specID == nil {
        HStack(alignment: .firstTextBaseline, spacing: 8) {
          Text(sessionText("auto_title")).font(Theme.font(12.5, .bold)).accessibilityAddTraits(.isHeader)
          Text(sessionText("auto_note")).font(Theme.font(12)).foregroundStyle(.secondary).lineLimit(2)
        }
      } else {
        HStack {
          Text(sessionText("auto_title")).font(Theme.font(12.5, .semibold)).accessibilityAddTraits(.isHeader)
          Spacer(minLength: 0)
          newButton
        }
      }
      NativeAutomationRead(scope: scope, failureKey: "auto_list_failed", load: load) { rows in
        if rows.isEmpty {
          Text(sessionText("setup_empty")).font(Theme.font(12)).foregroundStyle(.secondary)
        }
        ForEach(rows, id: \.routineId) { row in
          NativeAutomationRow(summary: NativeAutomationSummary(row: row, sessions: scope.sessions),
                              showAgent: specID == nil) {
            sheet = .details(row)
          }
        }
      }
      if specID == nil { newButton }
    }
    .frame(maxWidth: .infinity, alignment: .leading)
    .sheet(item: $sheet) { item in
      switch item {
      case .create(let spec): NativeAutomationEditor(context: scope.context, specID: spec)
      case .details(let row): NativeAutomationDetails(scope: scope, initial: row)
      }
    }
  }

  /// New automation (web automation-ui.js addButton): a dashed row under the home's list, a 新建 link at the right of
  /// an assistant's setup row; nothing when no assistant can own one.
  private var newButton: some View {
    NativeAutomationRead(scope: scope, failureKey: "mac_automation_agentsFailed") {
      try await NativeAutomationDirectory.load(in: scope).agents
    } content: { agents in
      let preferred = specID ?? scope.context.navigation.chief?.specId
      if let agent = agents.first(where: { $0.specId == preferred }) ?? (specID == nil ? agents.first : nil) {
        Button {
          if scope.context.navigation.sheet == nil {
            scope.context.navigation.sheet = .automation(agent.specId)
          } else {
            sheet = .create(agent.specId)
          }
        } label: {
          if specID == nil {
            Label(sessionText("auto_create"), systemImage: "plus")
              .font(Theme.font(12.5, .semibold)).foregroundStyle(Theme.muted)
              .padding(.horizontal, 12).frame(maxWidth: .infinity, minHeight: 34, alignment: .leading)
              .overlay(RoundedRectangle(cornerRadius: 11).stroke(Theme.line, style: StrokeStyle(lineWidth: 1, dash: [4, 3])))
              .contentShape(Rectangle())
          } else {
            Text(sessionText("setup_new")).font(Theme.font(12.5, .semibold)).foregroundStyle(Theme.agent)
          }
        }
        .buttonStyle(.plain)
        .accessibilityLabel(sessionText("auto_create"))
        .accessibilityIdentifier("automation.new")
      }
    }
  }

  private func load() async throws -> [Routine] {
    let rows = try await scope.context.client.send(CoreAPI.listRoutines(by: specID)).items
    guard rows.allSatisfy({ $0.owner == scope.owner && !$0.routineId.isEmpty }),
          Set(rows.map(\.routineId)).count == rows.count else { throw CoreError.identityChanged }
    return rows.filter { specID == nil || $0.agentSpecId == specID }.sorted {
      NativeAutomationSummary.priority($0) < NativeAutomationSummary.priority($1)
    }
  }
}

/// One automation as the web lists it (automation-ui.js list): name · when, then → where the result goes · notes.
@MainActor
private struct NativeAutomationRow: View {
  let summary: NativeAutomationSummary
  let showAgent: Bool
  let open: () -> Void
  @State private var hovering = false

  var body: some View {
    Button(action: open) {
      Group {
        // In the setup form the row is always stacked: see `NativeLevelBar.inForm`.
        if showAgent {
          ViewThatFits(in: .horizontal) {
            HStack(spacing: 12) {
              when.fixedSize()
              Spacer(minLength: 0)
              destination.fixedSize()
            }
            stacked
          }
        } else {
          stacked
        }
      }
      .padding(.horizontal, 14).padding(.vertical, 10)
      .frame(maxWidth: .infinity, alignment: .leading)
      .background(Theme.surface, in: RoundedRectangle(cornerRadius: 12))
      .overlay(RoundedRectangle(cornerRadius: 12).strokeBorder(hovering ? Theme.agent : Theme.line))
      .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
    .onHover { hovering = $0 }
    .help(sessionText("auto_detail"))
    .accessibilityHint(sessionText("auto_detail"))
    .accessibilityIdentifier("automation.row." + summary.row.routineId)
  }

  private var stacked: some View {
    VStack(alignment: .leading, spacing: 4) {
      when
      destination
    }
  }

  private var when: some View {
    HStack(spacing: 7) {
      Image(systemName: "clock").font(.system(size: 12.5, weight: .semibold)).foregroundStyle(Theme.agent)
        .accessibilityHidden(true)
      Text(verbatim: summary.title).font(Theme.font(13.5, .bold)).lineLimit(1).layoutPriority(1)
      Text(verbatim: "· " + (showAgent ? summary.when + " · " + summary.by : summary.when))
        .font(Theme.font(11.5)).foregroundStyle(.secondary).lineLimit(1)
    }
  }

  private var destination: some View {
    VStack(alignment: .leading, spacing: 3) {
      if let reason = summary.row.readingWait {
        Text(verbatim: nativeRoutineWait(reason))
      }
      if let usage = summary.row.averageUsage {
        Text(verbatim: nativeRoutineAverage(usage)).monospacedDigit()
      }
      Text(verbatim: "→ " + summary.destinations + " · " + summary.notes).lineLimit(1)
    }
    .font(Theme.font(11.5)).foregroundStyle(.secondary)
  }
}
