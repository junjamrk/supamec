import SupaMecAPI
import SwiftUI

/// The code page's diff tab (web runtime-ui.js 1155-1184): every file in one box, a comment on a line shows under it
/// and is sent to the assistant on its own.
@MainActor
struct DiffReviewView: View {
  let lines: [ReviewDiffLine]
  let notes: [SupaMecAPI.HarnessDiffNote]
  let stats: String?
  let comment: (ReviewDiffLine, String) -> Void
  let send: (SupaMecAPI.HarnessDiffNote) -> Void

  @State private var commenting: Int?
  @State private var draft = ""

  var body: some View {
    if lines.isEmpty {
      Text(sessionText("rtui_no_diff")).font(Theme.font(13)).foregroundStyle(Theme.muted)
        .frame(maxWidth: .infinity).padding(.vertical, 28)
        .background(DeskColors.inset, in: RoundedRectangle(cornerRadius: 13))
    } else {
      VStack(alignment: .leading, spacing: 10) {
        HStack {
          Text(verbatim: stats ?? "").font(.system(size: 12, weight: .bold, design: .monospaced))
          Spacer(minLength: 12)
          Text(sessionText("rtui_diff_hint")).font(Theme.font(12)).foregroundStyle(Theme.muted)
        }
        LazyVStack(alignment: .leading, spacing: 0) {
          ForEach(lines) { line in
            row(line)
            ForEach(notes(on: line), id: \.noteId) { note in
              noteRow(note)
            }
          }
        }
        .font(.system(size: 12, design: .monospaced))
        .background(Color(nsColor: .textBackgroundColor))
        .clipShape(RoundedRectangle(cornerRadius: 13))
        .overlay(RoundedRectangle(cornerRadius: 13).strokeBorder(Theme.line))
      }
    }
  }

  private func notes(on line: ReviewDiffLine) -> [SupaMecAPI.HarnessDiffNote] {
    guard let anchor = line.anchor else { return [] }
    return notes.filter { $0.startLine == anchor && (line.file == nil || $0.filePath == line.file) }
  }

  @ViewBuilder private func row(_ line: ReviewDiffLine) -> some View {
    if let anchor = line.anchor {
      Button {
        draft = ""
        commenting = line.id
      } label: {
        HStack(alignment: .top, spacing: 0) {
          Text(verbatim: line.oldLine.map(String.init) ?? "").frame(width: 30, alignment: .trailing).padding(.trailing, 8)
            .foregroundStyle(Theme.muted)
          Text(verbatim: line.newLine.map(String.init) ?? "").frame(width: 30, alignment: .trailing).padding(.trailing, 8)
            .foregroundStyle(Theme.muted)
          Text(verbatim: line.kind == .add ? "+" : line.kind == .del ? "-" : "").frame(width: 18, alignment: .leading)
          Text(verbatim: line.text).frame(maxWidth: .infinity, alignment: .leading)
        }
        .padding(.horizontal, 10).padding(.vertical, 2)
        .background(line.kind == .add ? Color.green.opacity(0.12) : line.kind == .del ? Color.red.opacity(0.12) : .clear)
        .contentShape(Rectangle())
      }
      .buttonStyle(.plain)
      .accessibilityIdentifier("diff.line." + String(anchor))
      .popover(isPresented: Binding(get: { commenting == line.id }, set: { if !$0 { commenting = nil } }),
               arrowEdge: .bottom) { prompt(line, anchor) }
    } else {
      Text(verbatim: line.text).fontWeight(.semibold).foregroundStyle(Theme.agent)
        .padding(.horizontal, 12).padding(.vertical, 6)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Theme.agent.opacity(0.08))
    }
  }

  /// The web asks for the comment in a prompt; a popover anchored to the line is the Mac's equivalent.
  private func prompt(_ line: ReviewDiffLine, _ anchor: Int) -> some View {
    let text = draft.trimmingCharacters(in: .whitespacesAndNewlines)
    let save = {
      guard !text.isEmpty else { return }
      commenting = nil
      comment(line, text)
    }
    return VStack(alignment: .leading, spacing: 10) {
      Text(sessionText("rtui_comment_prompt", ["line": String(anchor)])).font(.headline)
      TextField("", text: $draft).textFieldStyle(.roundedBorder).frame(width: 320)
        .onSubmit(save)
      HStack {
        Spacer()
        Button(sessionText("session_cancel"), role: .cancel) { commenting = nil }.keyboardShortcut(.cancelAction)
        Button(sessionText("settings_save"), action: save).keyboardShortcut(.defaultAction).disabled(text.isEmpty)
      }
    }
    .padding(14)
  }

  private func noteRow(_ note: SupaMecAPI.HarnessDiffNote) -> some View {
    HStack(spacing: 8) {
      Image(systemName: "text.bubble").foregroundStyle(Theme.muted).accessibilityHidden(true)
      Text(verbatim: sessionText("rtui_line", ["n": String(note.startLine)]) + note.body).textSelection(.enabled)
      Spacer(minLength: 8)
      Button(sessionText("rtui_send_note")) { send(note) }
        .buttonStyle(.link)
        .accessibilityIdentifier("diff.send." + note.noteId)
    }
    .font(Theme.font(12))
    .padding(.horizontal, 14).padding(.vertical, 7)
    .background(DeskColors.noteBackground)
    .overlay(alignment: .top) { Divider() }
  }
}
