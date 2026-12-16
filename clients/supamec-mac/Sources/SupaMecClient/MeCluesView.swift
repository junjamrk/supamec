import SwiftUI
import SupaMecAPI

/// What the agent is tracking across sources. The only owner input is "not related" on a piece of evidence.
struct MeCluesView: View {
  let connection: CoreConnection
  @State private var clues: [ClueSummary] = []
  @State private var detail: ClueDetail?
  @State private var loading = false
  @State private var error: String?

  var body: some View {
    VStack(spacing: 0) {
      meStageHeader(title: "线索", subtitle: "跨来源自动串联的事情，附证据与关联理由") {
        Button { Task { await load() } } label: { Label("刷新", systemImage: "arrow.clockwise") }
          .modifier(DeskPillStyle())
          .disabled(loading)
      }
      HStack(spacing: 0) {
        list.frame(width: 330)
        Rectangle().fill(Theme.line).frame(width: 1)
        Group {
          if let detail {
            ClueDetailView(clue: detail, open: { id in Task { await open(id) } }, unlink: { item in Task { await unlink(item) } })
          } else {
            CoreHintText(text: clues.isEmpty ? "" : "选择左侧线索查看证据时间线。")
              .frame(maxWidth: .infinity, maxHeight: .infinity)
          }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
      }
    }
    .task { await load() }
  }

  private var list: some View {
    ScrollView {
      LazyVStack(alignment: .leading, spacing: 8) {
        if let error {
          Text(verbatim: error).font(Theme.font(12)).foregroundStyle(Theme.agent)
        } else if clues.isEmpty {
          CoreHintText(text: loading ? "正在读取线索…" : "还没有打开的线索。连接来源后，Agent 会把相关的消息、提交与工单自动串起来。")
        }
        ForEach(clues, id: \.id) { clue in
          Button { Task { await open(clue.id) } } label: { row(clue) }
            .buttonStyle(.plain)
        }
      }
      .padding(14)
    }
  }

  private func row(_ clue: ClueSummary) -> some View {
    let active = detail?.id == clue.id
    return VStack(alignment: .leading, spacing: 6) {
      Text(verbatim: clue.title).font(Theme.font(13, .semibold)).foregroundStyle(Theme.ink).lineLimit(2)
      ClueChips(values: clue.streams, symbol: "dot.radiowaves.left.and.right")
      HStack(spacing: 10) {
        if !clue.anchors.isEmpty { Label("\(clue.anchors.count)", systemImage: "link") }
        if !clue.openLoops.isEmpty { Label("\(clue.openLoops.count) 待办", systemImage: "circle.dashed") }
        if !clue.relations.isEmpty { Label("\(clue.relations.count) 关联", systemImage: "arrow.triangle.branch") }
        Spacer(minLength: 0)
        Text(verbatim: coreRelativeTime(clue.lastActivityAt))
      }
      .font(Theme.font(10.5))
      .foregroundStyle(Theme.muted)
    }
    .padding(11)
    .frame(maxWidth: .infinity, alignment: .leading)
    .background(active ? Theme.purple : Color.white, in: RoundedRectangle(cornerRadius: 12))
    .overlay(RoundedRectangle(cornerRadius: 12).stroke(active ? Theme.agent.opacity(0.35) : Theme.line, lineWidth: 1))
    .contentShape(RoundedRectangle(cornerRadius: 12))
  }

  @MainActor private func load() async {
    guard let client = connection.client else {
      error = "连接本机 Core 后可查看线索。"
      return
    }
    loading = true
    defer { loading = false }
    do {
      clues = try await client.send(CoreAPI.listClues()).clues
      error = nil
      if let current = detail?.id ?? clues.first?.id { await open(current) }
    } catch {
      self.error = coreFailureText(error)
    }
  }

  @MainActor private func open(_ id: String) async {
    guard let client = connection.client else { return }
    do {
      detail = try await client.send(CoreAPI.getClue(clueId: id)).clue
    } catch CoreError.missing {
      detail = nil
    } catch {
      self.error = coreFailureText(error)
    }
  }

  @MainActor private func unlink(_ item: ClueDetail.EvidenceItem) async {
    guard let client = connection.client, let clue = detail else { return }
    do {
      let result = try await client.send(CoreAPI.unlinkClueEvidence(clueId: clue.id, UnlinkClueEvidenceBody(node: item.node)))
      detail = result.clue
      clues = try await client.send(CoreAPI.listClues()).clues
    } catch {
      self.error = coreFailureText(error)
    }
  }
}

private struct ClueDetailView: View {
  let clue: ClueDetail
  let open: (String) -> Void
  let unlink: (ClueDetail.EvidenceItem) -> Void

  var body: some View {
    ScrollView {
      VStack(alignment: .leading, spacing: 14) {
        VStack(alignment: .leading, spacing: 6) {
          Text(verbatim: clue.title).font(Theme.font(17, .bold))
          Text(verbatim: "\(clue.lifecycle) · 首次出现 \(coreRelativeTime(clue.firstSeenAt)) · 最近活动 \(coreRelativeTime(clue.lastActivityAt))")
            .font(Theme.font(11)).foregroundStyle(Theme.muted)
          ClueChips(values: clue.streams, symbol: "dot.radiowaves.left.and.right")
        }
        if !clue.anchors.isEmpty { section("锚点") { ForEach(clue.anchors, id: \.self) { anchor(anchor: $0) } } }
        if !clue.openLoops.isEmpty {
          section("待办") {
            ForEach(clue.openLoops, id: \.loopId) { loop in
              HStack {
                Image(systemName: "circle.dashed").foregroundStyle(Theme.agent)
                Text(verbatim: loop.title).font(Theme.font(12))
                Spacer()
                Text(verbatim: "\(loop.state) · \(loop.direction)").font(Theme.font(10.5)).foregroundStyle(Theme.muted)
              }
            }
          }
        }
        if !clue.relations.isEmpty {
          section("关联") {
            ForEach(clue.relations, id: \.self) { relation in
              Button { open(relation.clueId) } label: {
                HStack {
                  Badge(text: relationLabel(relation.kind), foreground: Theme.green, background: Color(rgb: 0xe8f3ec))
                  Text(verbatim: relation.title).font(Theme.font(12)).foregroundStyle(Theme.ink)
                  Spacer()
                  Image(systemName: "chevron.right").font(.system(size: 10)).foregroundStyle(Theme.muted)
                }
              }
              .buttonStyle(.plain)
            }
          }
        }
        if !clue.aliases.isEmpty {
          section("已合并") {
            ForEach(clue.aliases, id: \.id) { alias in
              Text(verbatim: "\(alias.id) · \(alias.reason) · \(coreRelativeTime(alias.mergedAt))")
                .font(Theme.font(11)).foregroundStyle(Theme.muted)
            }
          }
        }
        section("证据时间线") {
          ForEach(clue.evidence.sorted { $0.at > $1.at }, id: \.node) { item in evidence(item) }
        }
      }
      .padding(22)
      .frame(maxWidth: 760, alignment: .leading)
    }
  }

  private func section<Content: View>(_ title: String, @ViewBuilder content: () -> Content) -> some View {
    VStack(alignment: .leading, spacing: 8) {
      Text(verbatim: title).font(Theme.font(11.5, .semibold)).foregroundStyle(Theme.muted)
      content()
    }
    .coreCard()
  }

  private func anchor(anchor: String) -> some View {
    Group {
      if let url = URL(string: anchor), url.scheme == "https" || url.scheme == "http" {
        Link(anchor, destination: url)
      } else {
        Text(verbatim: anchor).textSelection(.enabled)
      }
    }
    .font(.system(size: 11.5, design: .monospaced))
    .lineLimit(1)
  }

  private func evidence(_ item: ClueDetail.EvidenceItem) -> some View {
    HStack(alignment: .top, spacing: 10) {
      Image(systemName: item.kind == .artifact ? "doc.text" : "text.bubble")
        .font(.system(size: 12, weight: .semibold))
        .foregroundStyle(Theme.agent)
        .frame(width: 24, height: 24)
        .background(Theme.purple, in: RoundedRectangle(cornerRadius: 7))
      VStack(alignment: .leading, spacing: 4) {
        Text(verbatim: item.digest).font(Theme.font(12.5)).foregroundStyle(Theme.ink).lineLimit(4)
        Text(verbatim: "为何关联：\(item.why)").font(Theme.font(11)).foregroundStyle(Theme.green)
        Text(verbatim: "\(item.streamId) · \(coreRelativeTime(item.at))").font(Theme.font(10.5)).foregroundStyle(Theme.muted)
      }
      Spacer(minLength: 8)
      Button("不相关") { unlink(item) }
        .font(Theme.font(11, .semibold))
        .buttonStyle(.bordered)
        .controlSize(.small)
        .help("把这条证据移出线索，Agent 会记住这次纠正")
    }
    .padding(.vertical, 4)
  }

  private func relationLabel(_ kind: ClueDetail.Relation.Kind) -> String {
    switch kind {
    case .blocks: return "阻塞"
    case .blockedBy: return "被阻塞"
    case .follows: return "接续"
    case .followedBy: return "后续"
    case .undocumented(let raw): return raw
    }
  }
}

private struct ClueChips: View {
  let values: [String]
  let symbol: String
  var body: some View {
    HStack(spacing: 5) {
      ForEach(values.prefix(4), id: \.self) { value in
        Label(value, systemImage: symbol)
          .font(Theme.font(10.5, .semibold))
          .foregroundStyle(Theme.green)
          .padding(.horizontal, 7).frame(height: 19)
          .background(Color(rgb: 0xe8f3ec), in: Capsule())
          .lineLimit(1)
      }
      if values.count > 4 {
        Text(verbatim: "+\(values.count - 4)").font(Theme.font(10.5)).foregroundStyle(Theme.muted)
      }
    }
  }
}
