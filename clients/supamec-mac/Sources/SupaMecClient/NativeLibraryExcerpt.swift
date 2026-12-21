import SupaMecAPI
import SwiftUI

@MainActor
struct NativeLibraryExcerpt: View {
  let context: SessionContext
  let target: NativeLibraryTarget
  let reference: NativeLibraryReference
  let select: (NativeLibraryReference?) -> Void
  @State private var excerpt: ReadDocumentPartResponse.Excerpt?
  @State private var error: String?
  @State private var retry = UUID()

  var body: some View {
    NativeBrainCard {
      HStack(alignment: .firstTextBaseline) {
        Text(excerpt?.path ?? sessionText("docs_view"))
          .font(.headline).textSelection(.enabled).accessibilityAddTraits(.isHeader)
        Spacer()
        Button(sessionText("docs_hide")) { select(nil) }.buttonStyle(.link)
      }
      if let error {
        NativeBrainMessage(text: error, retry: { retry = UUID() })
      } else if let excerpt {
        let lines = sessionText("docs_line", ["first": String(excerpt.startLine), "last": String(excerpt.endLine)])
        Text(sessionText("mac_brain_excerpt", ["lines": lines, "part": String(excerpt.part),
                                                "total": String(excerpt.parts)]))
          .font(.caption.monospacedDigit()).foregroundStyle(.secondary)
        Divider()
        Text(excerpt.text).font(.system(.body, design: .monospaced)).lineSpacing(3)
          .fixedSize(horizontal: false, vertical: true).textSelection(.enabled)
          .accessibilityIdentifier("native.library.excerpt")
        Divider()
        HStack {
          Button(sessionText("docs_prev")) { move(-1) }.disabled(excerpt.part <= 1)
          Spacer()
          Button(sessionText("docs_next")) { move(1) }.disabled(excerpt.part >= excerpt.parts)
        }
        .controlSize(.small)
      } else {
        ProgressView(sessionText("mac_brain_loading")).controlSize(.small)
      }
    }
    .task(id: retry) {
      error = nil
      do {
        try target.check(context)
        let value = try await context.client.send(target.scope.excerpt(reference)).excerpt
        try target.check(context)
        guard reference.matches(value) else { throw NativeBrainProblem("docs_stale") }
        excerpt = value
      } catch {
        guard !Task.isCancelled else { return }
        self.error = (error as? CoreError) == .missing
          ? sessionText("docs_stale") : NativeBrainProblem.message(error, fallback: "docs_unavailable")
      }
    }
  }

  private func move(_ delta: Int) {
    var next = reference
    next.part += delta
    select(next)
  }
}
