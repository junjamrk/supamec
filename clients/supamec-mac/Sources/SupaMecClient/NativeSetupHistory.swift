import SupaMecAPI
import SwiftUI

/// Earlier revisions of one setup, newest first (web assistant-ui.js edit('history')): each can be restored.
@MainActor
struct NativeSetupHistory: View {
  let title: String
  let revisions: [AgentSpecRevision]?
  let error: String?
  let restore: (Int) -> Void
  let close: () -> Void
  @State private var requested: AgentSpecRevision?

  var body: some View {
    VStack(alignment: .leading, spacing: 0) {
      Text(title + " · " + sessionText("setup_history")).font(.headline).padding(18)
      Divider()
      ScrollView {
        LazyVStack(alignment: .leading, spacing: 10) {
          if let error {
            NativeAssistantNotice(message: error)
          } else if let revisions {
            if revisions.count < 2 {
              Text(sessionText("setup_no_history")).foregroundStyle(.secondary).padding(.vertical, 6)
            }
            ForEach(revisions.dropFirst(), id: \.revision) { item in
              revisionRow(item)
            }
          } else {
            ProgressView().controlSize(.small)
          }
        }
        .padding(18)
      }
      Divider()
      HStack {
        Spacer()
        Button(sessionText("setup_close"), action: close).keyboardShortcut(.cancelAction)
      }
      .padding(14)
    }
    .frame(width: 520, height: 440)
    .confirmationDialog(
      sessionText("mac_assistant_restore", ["name": requested?.spec.name ?? "", "n": requested.map { String($0.revision) } ?? ""]),
      isPresented: Binding(get: { requested != nil }, set: { if !$0 { requested = nil } }),
      titleVisibility: .visible, presenting: requested
    ) { item in
      Button(sessionText("setup_revert")) { restore(item.revision) }
      Button(sessionText("session_cancel"), role: .cancel) {}
    } message: { _ in
      Text(sessionText("mac_assistant_restoreNote"))
    }
  }

  private func revisionRow(_ item: AgentSpecRevision) -> some View {
    let spec = item.spec
    return HStack(alignment: .firstTextBaseline, spacing: 12) {
      VStack(alignment: .leading, spacing: 4) {
        Text(verbatim: "v" + String(item.revision)).font(.callout.monospaced().weight(.semibold))
        Text(verbatim: [spec.name, spec.runtimeId, spec.model, String(spec.systemPrompt.prefix(70))]
          .filter { !$0.isEmpty }.joined(separator: " · "))
          .font(.callout).foregroundStyle(.secondary).lineLimit(2).textSelection(.enabled)
      }
      Spacer(minLength: 8)
      Button(sessionText("setup_revert")) { requested = item }
        .accessibilityIdentifier("setup.revert." + String(item.revision))
    }
    .padding(12)
    .background(Color(nsColor: .controlBackgroundColor), in: RoundedRectangle(cornerRadius: 10))
  }
}
