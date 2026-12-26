import SupaMecAPI
import SwiftUI

func nativeBrainReplay(_ replay: LearningFeedItem.Replay?) -> String? {
  guard let replay else { return nil }
  return sessionText("learning_score", [
    "count": String(replay.episodesChecked), "wins": String(replay.sprt.wins),
    "losses": String(replay.sprt.losses),
  ])
}

/// 学习动态, as learning-ui.js `learning`: active changes (undoable), candidate skills in verification, proposals,
/// then the history of withdrawn changes.
@MainActor
struct NativeBrainLearning: View {
  @ObservedObject var model: NativeBrainModel
  let feed: GetLearningFeedResponse

  var body: some View {
    let past = feed.items.filter { ($0.state == .undone || $0.state == .inactive || $0.state == .confirmed) && $0.kind != .task }
    let changes = feed.items.filter { $0.decisionTitle != nil }
    let tasks = feed.items.filter { $0.kind == .task }.count - changes.count
    group(.applied, "brain_active", note: "brain_active_note")
    group(.candidate, "brain_verifying")
    group(.proposed, "brain_proposed", note: "learning_confirm_note")
    if !changes.isEmpty {
      NativeBrainSection(title: sessionText("intake_activity"))
      ForEach(changes, id: \.id) { row in
        if let title = row.decisionTitle {
          NativeBrainCard {
            NativeBrainItem(title: title, desc: row.summary, meta: nativeBrainDayTime(row.at)) { EmptyView() }
              .accessibilityIdentifier("brain.decision." + row.title)
          }
        }
      }
    }
    if !past.isEmpty || tasks > 0 {
      DisclosureGroup(sessionText("learning_history", ["n": String(past.count + tasks)])) {
        VStack(alignment: .leading, spacing: 10) {
          ForEach(past, id: \.id) { row in
            NativeBrainLearningRow(model: model, row: row)
          }
          if tasks > 0 {
            Text(sessionText("learning_evidence", ["n": String(tasks)])).font(.caption).foregroundStyle(.secondary)
          }
        }.padding(.top, 8)
      }
      .padding(.vertical, 8)
    }
    if feed.nextCursor != nil {
      Button(sessionText("learning_more")) { model.start(.more) }
        .buttonStyle(.link).disabled(model.busy).accessibilityIdentifier("native.brain.older")
    }
  }

  @ViewBuilder private func group(_ state: LearningFeedItem.State, _ title: String, note: String? = nil) -> some View {
    let rows = feed.items.filter { $0.state == state }
    NativeBrainSection(title: sessionText(title), note: note.map { sessionText($0) }, empty: rows.isEmpty)
    ForEach(rows, id: \.id) { row in
      NativeBrainLearningRow(model: model, row: row)
    }
  }
}

private extension LearningFeedItem {
  var decisionTitle: String? {
    guard kind == .task else { return nil }
    let fields = title.components(separatedBy: "/")
    guard fields.count == 3, fields[0] == "reading",
          ["needs_owner", "worth_knowing", "commitment", "urgency", "same_matter", "answered", "should_speak"].contains(fields[1]),
          ["measured", "below", "shadow", "held", "promoted", "withdrawn"].contains(fields[2]) else { return nil }
    return sessionText("intake_question_" + fields[1]) + " · " + sessionText("intake_gate_" + fields[2])
  }
}

@MainActor
private struct NativeBrainLearningRow: View {
  @ObservedObject var model: NativeBrainModel
  let row: LearningFeedItem
  @State private var confirm = false
  @State private var expanded = false

  private static let upkeep: Set<String> = ["nightly", "idle", "session_end", "manual"]

  private var skill: Bool { row.skillSlug != nil || row.kind == .skill }

  private var label: String {
    switch (row.state, skill ? .skill : row.kind) {
    case (.applied, .skill): return sessionText("brain_new_skill")
    case (.applied, .preference): return sessionText("learning_new_preference")
    case (.candidate, .skill): return sessionText("learning_candidate_skill")
    case (_, let kind): return kind.undocumentedValue ?? sessionText("learning_kind_" + kind.rawValue)
    }
  }

  private var tint: Color {
    switch row.state {
    case .applied: return .green
    case .candidate: return .purple
    case .proposed: return .orange
    default: return .secondary
    }
  }

  private var title: String {
    switch row.kind {
    case .dream:
      return Self.upkeep.contains(row.title)
        ? sessionText("learning_dream_" + row.title) : sessionText("learning_dream", ["n": String(row.pagesUpdated ?? 0)])
    case .task: return sessionText("learning_task")
    case .proposal where row.title == "dream_owner_locked": return sessionText("learning_locked_change")
    case .proposal where row.title == "initiative_demotion":
      return sessionText(row.state == .applied ? "learning_reduced_initiative" : "learning_reduce_initiative")
    default: return skill ? row.skillSlug ?? row.title : row.title
    }
  }

  private var when: String {
    nativeBrainTime(row.at) + " · " + (row.state.undocumentedValue ?? sessionText("learning_state_" + row.state.rawValue))
  }

  private var undoLabel: String {
    switch row.undo {
    case .dismiss: return sessionText("learning_dismiss")
    case .retract: return sessionText("brain_incorrect")
    default: return sessionText("brain_undo")
    }
  }

  private var confirmation: String {
    if row.kind == .dream { return sessionText("brain_revert_dream") }
    if row.replay != nil { return sessionText("learning_undo_pair") }
    return sessionText("mac_brain_confirm", ["action": undoLabel, "title": title])
  }

  var body: some View {
    let upkeepDone = row.kind == .dream && row.state == .applied
    let candidate = row.state == .candidate
    let history = row.state == .undone || row.state == .inactive || row.state == .confirmed
    let proposed = row.state == .proposed
    let diff = row.diff ?? ""
    NativeBrainCard {
      NativeBrainItem(
        badge: upkeepDone ? nativeBrainDayTime(row.at) : label, tint: upkeepDone ? .secondary : tint,
        title: title, mono: skill,
        desc: candidate ? sessionText("learning_candidate_note") : row.kind == .preference || row.kind == .task ? nil : row.summary,
        meta: candidate ? nativeBrainReplay(row.replay) : history ? when : nil
      ) {
        if row.state == .applied && skill {
          Button(sessionText("brain_see_skill")) {
            model.skillFilter = .learned
            model.context.navigation.showBrain(.skills)
          }
        }
        if !diff.isEmpty || proposed {
          Button(sessionText(proposed ? "brain_view_proposal" : "brain_view_changes")) { expanded.toggle() }
            .accessibilityAddTraits(expanded ? .isSelected : [])
        }
        if proposed && row.kind == .proposal && row.canUndo {
          Button(sessionText("learning_confirm")) { model.start(.confirmProposal(row)) }.disabled(model.busy)
        }
        if row.canUndo {
          Button(undoLabel) { confirm = true }.disabled(model.busy)
            .confirmationDialog(confirmation, isPresented: $confirm, titleVisibility: .visible) {
              Button(undoLabel, role: .destructive) { model.start(.undo(row)) }
              Button(sessionText("brain_cancel"), role: .cancel) {}
            } message: {
              if row.replay != nil || row.kind == .dream { Text(title) }
            }
        }
      }
      if expanded { details(diff) }
    }
  }

  private func details(_ diff: String) -> some View {
    VStack(alignment: .leading, spacing: 6) {
      Text(when).foregroundStyle(.secondary)
      if row.replay != nil { Text(row.summary) }
      if !diff.isEmpty {
        Text(diff).font(.system(.callout, design: .monospaced)).fixedSize(horizontal: false, vertical: true)
          .padding(10).frame(maxWidth: .infinity, alignment: .leading)
          .background(Color.secondary.opacity(0.08), in: RoundedRectangle(cornerRadius: 8))
      }
      if row.diffTruncated == true { Text(sessionText("learning_truncated")) }
      if row.replay != nil { Text(sessionText("learning_undo_pair")) }
    }
    .font(.callout).textSelection(.enabled).frame(maxWidth: .infinity, alignment: .leading)
  }
}
