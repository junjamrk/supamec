import SwiftUI

/// `Annotate AI Diff` review surface backed by Core:
/// - `GET /api/harness/sessions/:id/diff`
/// - `GET / POST /api/harness/sessions/:id/diff-notes`
/// - `POST /api/harness/sessions/:id/diff-notes/send`
struct DiffReviewView: View {
  @ObservedObject var store: SuperAgentStore
  let sessionId: String

  @State private var selectedFilePath: String = ""
  @State private var selection = ReviewLineSelection()
  private var startLine: Int { selection.range.lowerBound }
  private var endLine: Int { selection.range.upperBound }
  @State private var noteBody: String = ""
  @State private var loading = false
  @State private var sending = false

  private var diff: HarnessDiffResponse? { store.sessionDiffs[sessionId] }
  private var notes: [HarnessDiffNote] { store.sessionDiffNotes[sessionId] ?? [] }
  private var pendingNotes: [HarnessDiffNote] { notes.filter { $0.status == "pending" && $0.diffIdentity == diff?.diffIdentity } }
  private var pendingNotesCount: Int { pendingNotes.count }

  var body: some View {
    VStack(alignment: .leading, spacing: 10) {
      headerBar
      if loading && diff == nil {
        HStack(spacing: 8) {
          ProgressView().controlSize(.small)
          Text("正在从 Core 拉取会话 Worktree Diff…")
            .font(Theme.font(11.5))
            .foregroundStyle(Theme.muted)
        }
        .padding(.vertical, 12)
      } else if let diff {
        metadataBar(diff)
        fileStrip(diff)
        diffCodePane(diff)
        noteComposer(diff)
        notesList
      } else {
        Text("暂无可审查的 Worktree Diff（会话可能尚未修改文件或 Core 未连接）。")
          .font(Theme.font(11.5))
          .foregroundStyle(Theme.muted)
          .padding(.vertical, 8)
      }
    }
    .padding(12)
    .background(Color.white.opacity(0.95), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
    .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).stroke(Theme.line, lineWidth: 1))
    .task(id: sessionId) {
      await reloadDiff()
    }
  }

  private var headerBar: some View {
    HStack(spacing: 8) {
      Image(systemName: "doc.text.magnifyingglass")
        .font(.system(size: 12, weight: .semibold))
        .foregroundStyle(Theme.agent)
      Text("Annotate AI Diff · 代码改动批注")
        .font(Theme.font(12, .semibold))
        .foregroundStyle(Theme.ink)
      Spacer()
      Button {
        Task { await reloadDiff() }
      } label: {
        Label("刷新 Diff", systemImage: "arrow.clockwise")
          .font(Theme.font(10.5, .medium))
      }
      .buttonStyle(.bordered)
      .controlSize(.small)
      .disabled(loading)

      Button {
        Task {
          sending = true
          _ = await store.sendDiffNotes(sessionId: sessionId, noteIds: pendingNotes.map(\.noteId))
          sending = false
        }
      } label: {
        Label(sending ? "发送中…" : "回发批注给 Agent (\(pendingNotesCount))", systemImage: "paperplane.fill")
          .font(Theme.font(10.5, .semibold))
      }
      .buttonStyle(.borderedProminent)
      .tint(Theme.agent)
      .controlSize(.small)
      .disabled(sending || pendingNotesCount == 0)
    }
  }

  private func metadataBar(_ diff: HarnessDiffResponse) -> some View {
    HStack(spacing: 10) {
      if let branch = diff.branch, !branch.isEmpty {
        Label(branch, systemImage: "arrow.triangle.branch")
          .font(.system(size: 10.5, design: .monospaced))
          .foregroundStyle(Theme.ink)
      }
      if !diff.baseSha.isEmpty {
        Text("\(String(diff.baseSha.prefix(7)))..\(String(diff.headSha.prefix(7)))")
          .font(.system(size: 10.5, design: .monospaced))
          .foregroundStyle(Theme.muted)
      }
      if !diff.worktreePath.isEmpty {
        Text(diff.worktreePath)
          .font(.system(size: 10, design: .monospaced))
          .foregroundStyle(Theme.muted)
          .lineLimit(1)
          .truncationMode(.middle)
      }
      Spacer()
      Text("\(diff.files.count) 个文件")
        .font(Theme.font(10.5, .medium))
        .foregroundStyle(Theme.muted)
    }
    .padding(.horizontal, 8)
    .padding(.vertical, 5)
    .background(Color(rgb: 0xf4f4f6), in: RoundedRectangle(cornerRadius: 6, style: .continuous))
  }

  private func fileStrip(_ diff: HarnessDiffResponse) -> some View {
    ScrollView(.horizontal, showsIndicators: false) {
      HStack(spacing: 6) {
        ForEach(diff.files) { file in
          let active = selectedFilePath == file.path
          Button {
            selectedFilePath = file.path
            selection = ReviewLineSelection()
          } label: {
            HStack(spacing: 5) {
              Text(file.path)
                .font(.system(size: 10.5, weight: active ? .semibold : .regular, design: .monospaced))
                .lineLimit(1)
              Text("+\(file.additions)/-\(file.deletions)")
                .font(.system(size: 9.5, design: .monospaced))
                .foregroundStyle(active ? .white.opacity(0.9) : Theme.muted)
            }
            .padding(.horizontal, 8)
            .padding(.vertical, 4)
            .foregroundStyle(active ? .white : Theme.ink)
            .background(active ? Theme.agent : Color(rgb: 0xf4f4f6), in: Capsule())
          }
          .buttonStyle(.plain)
        }
      }
    }
  }

  private func diffCodePane(_ diff: HarnessDiffResponse) -> some View {
    let lines = ReviewDiffLine.lines(in: diff.unifiedDiff, file: selectedFilePath)
    return ScrollView {
      LazyVStack(alignment: .leading, spacing: 1) {
        ForEach(lines) { row in
          let line = row.text
          let inRange = selection.anchor != nil && (row.newLine.map { (startLine...max(startLine, endLine)).contains($0) } ?? false)
          let bg: Color = inRange
            ? Theme.purple
            : line.hasPrefix("+") && !line.hasPrefix("+++")
              ? Color(rgb: 0xe6f7ed)
              : line.hasPrefix("-") && !line.hasPrefix("---")
                ? Color(rgb: 0xfdecec)
                : .clear
          Button {
            guard let lineNumber = row.newLine else { return }
            selection.select(lineNumber, extending: NSEvent.modifierFlags.contains(.shift))
          } label: {
            HStack(alignment: .top, spacing: 8) {
              Text(row.newLine.map(String.init) ?? "·")
                .font(.system(size: 10, design: .monospaced))
                .foregroundStyle(Theme.muted)
                .frame(width: 32, alignment: .trailing)
              Text(line.isEmpty ? " " : line)
                .font(.system(size: 10.5, design: .monospaced))
                .foregroundStyle(Theme.ink)
                .frame(maxWidth: .infinity, alignment: .leading)
                .textSelection(.enabled)
            }
            .padding(.horizontal, 6)
            .padding(.vertical, 1.5)
            .background(bg)
          }
          .buttonStyle(.plain)
        }
      }
    }
    .frame(maxHeight: 210)
    .background(Color(rgb: 0xfafbfc), in: RoundedRectangle(cornerRadius: 8, style: .continuous))
    .overlay(RoundedRectangle(cornerRadius: 8, style: .continuous).stroke(Theme.line, lineWidth: 1))
  }

  private func noteComposer(_ diff: HarnessDiffResponse) -> some View {
    VStack(alignment: .leading, spacing: 6) {
      HStack(spacing: 8) {
        Text("文件")
          .font(Theme.font(10.5, .semibold))
          .foregroundStyle(Theme.muted)
        Text(selectedFilePath)
          .font(.system(size: 11, design: .monospaced))
        Text(selection.anchor == nil ? "点击行号选择，Shift 可选范围" : "L\(startLine)–L\(endLine)")
          .font(Theme.font(10.5))
      }
      HStack(spacing: 8) {
        TextField("输入针对 L\(startLine)-L\(endLine) 的批注意见…", text: $noteBody)
          .textFieldStyle(.roundedBorder)
          .font(Theme.font(11.5))
        Button("保存批注") {
          let targetFile = selectedFilePath.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            ? (diff.files.first?.path ?? "UNKNOWN")
            : selectedFilePath
          let cleanBody = noteBody.trimmingCharacters(in: .whitespacesAndNewlines)
          guard !cleanBody.isEmpty else { return }
          Task {
            let added = await store.addDiffNote(
              sessionId: sessionId,
              filePath: targetFile,
              startLine: startLine,
              endLine: max(startLine, endLine),
              body: cleanBody,
              diffIdentity: diff.diffIdentity
            )
            if added != nil {
              noteBody = ""
            }
          }
        }
        .buttonStyle(.borderedProminent)
        .controlSize(.small)
        .disabled(selection.anchor == nil || noteBody.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
      }
    }
  }

  @ViewBuilder
  private var notesList: some View {
    if !notes.isEmpty {
      VStack(alignment: .leading, spacing: 6) {
        Text("已登记批注 (\(notes.count))")
          .font(Theme.font(11, .semibold))
          .foregroundStyle(Theme.muted)
        ForEach(notes) { note in
          HStack(alignment: .top, spacing: 8) {
            Text("\(note.filePath):L\(note.startLine)-\(note.endLine)")
              .font(.system(size: 10.5, weight: .semibold, design: .monospaced))
              .foregroundStyle(Theme.agent)
            Text(note.body)
              .font(Theme.font(11.5))
              .foregroundStyle(Theme.ink)
            Spacer()
            Text(note.diffIdentity == diff?.diffIdentity ? note.status : "旧版本")
              .font(.system(size: 9.5, weight: .semibold, design: .monospaced))
              .padding(.horizontal, 6)
              .padding(.vertical, 2)
              .foregroundStyle(note.status == "sent" ? Theme.agent : Theme.muted)
              .background(Color(rgb: 0xf4f4f6), in: Capsule())
          }
          .padding(7)
          .background(Color.white, in: RoundedRectangle(cornerRadius: 6, style: .continuous))
          .overlay(RoundedRectangle(cornerRadius: 6, style: .continuous).stroke(Theme.line, lineWidth: 1))
        }
      }
    }
  }

  private func reloadDiff() async {
    loading = true
    defer { loading = false }
    let previousIdentity = diff?.diffIdentity
    if let res = await store.fetchSessionDiff(sessionId: sessionId) {
      if previousIdentity != res.diffIdentity { selection = ReviewLineSelection() }
      if !res.files.contains(where: { $0.path == selectedFilePath }) {
        selectedFilePath = res.files.first?.path ?? ""
        selection = ReviewLineSelection()
      }
    }
  }
}
