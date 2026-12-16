import SwiftUI
import SupaMecAPI

/// The action × audience autonomy matrix (/api/policy/autonomy).
struct AutonomyMatrixCard: View {
  typealias Cell = GetAutonomyResponse.Cell
  let connection: CoreConnection
  @State private var cells: [Cell] = []
  @State private var loading = false
  @State private var error: String?

  var body: some View {
    VStack(alignment: .leading, spacing: 10) {
      coreCardHeader("自主度矩阵 (/api/policy/autonomy)", loading: loading) { Task { await load() } }
      CoreHintText(text: "每格决定某类动作面对某类对象时 Agent 能自主到哪一步。弱模型或不可信输入会临时压低实际档位。")
      if cells.isEmpty {
        CoreHintText(text: error ?? (loading ? "正在读取…" : "连接本机 Core 后可调整自主度。"))
      } else {
        Grid(alignment: .leading, horizontalSpacing: 6, verticalSpacing: 6) {
          GridRow {
            Text(verbatim: "")
            ForEach(audiences, id: \.self) { audience in
              Text(verbatim: audienceLabel(audience)).font(Theme.font(11, .semibold)).foregroundStyle(Theme.muted)
            }
          }
          ForEach(actions, id: \.self) { action in
            GridRow {
              Text(verbatim: actionLabel(action)).font(Theme.font(12, .semibold))
              ForEach(audiences, id: \.self) { audience in
                if let cell = cells.first(where: { $0.action == action && $0.audience == audience }) {
                  cellView(cell)
                } else {
                  Text(verbatim: "—").foregroundStyle(Theme.muted)
                }
              }
            }
          }
        }
        if let error { Text(verbatim: error).font(Theme.font(11)).foregroundStyle(Theme.agent) }
      }
    }
    .coreCard()
    .task { await load() }
  }

  private var actions: [Cell.Action] { unique(cells.map(\.action)) }
  private var audiences: [Cell.Audience] { unique(cells.map(\.audience)) }

  private func cellView(_ cell: Cell) -> some View {
    VStack(alignment: .leading, spacing: 3) {
      Menu {
        ForEach(Cell.Level.wireValues.map(\.0), id: \.self) { level in
          Button(autonomyLevelLabel(level.rawValue)) { Task { await save(cell, level: level.rawValue) } }
        }
        Divider()
        Button("恢复出厂默认") { Task { await save(cell, level: nil) } }
      } label: {
        HStack(spacing: 4) {
          Text(verbatim: autonomyLevelLabel(cell.level.rawValue)).font(Theme.font(11.5, .semibold))
          if !cell.cappedBy.isEmpty { Image(systemName: "arrow.down.circle").foregroundStyle(Theme.agent) }
        }
      }
      .menuStyle(.borderlessButton)
      .fixedSize()
      .help(cappedHelp(cell))
      Text(verbatim: cell.source == .owner ? "自定义" : "出厂默认").font(Theme.font(9.5)).foregroundStyle(Theme.muted)
      if let suggested = cell.suggested {
        Button("建议：\(autonomyLevelLabel(suggested.rawValue))") { Task { await save(cell, level: suggested.rawValue) } }
          .buttonStyle(.plain)
          .font(Theme.font(9.5, .semibold))
          .foregroundStyle(Theme.green)
          .help("这一格已连续多次批准且未撤回，可上调一档")
      }
    }
    .padding(7)
    .frame(minWidth: 96, alignment: .leading)
    .background(Color(rgb: 0xf8f8fa), in: RoundedRectangle(cornerRadius: 9))
  }

  private func cappedHelp(_ cell: Cell) -> String {
    guard !cell.cappedBy.isEmpty else { return "设定档位：\(autonomyLevelLabel(cell.configured.rawValue))" }
    return "设定为「\(autonomyLevelLabel(cell.configured.rawValue))」，当前被压低：\(cell.cappedBy.joined(separator: "、"))"
  }

  @MainActor private func load() async {
    guard let client = connection.client else { return }
    loading = true
    defer { loading = false }
    do {
      cells = try await client.send(CoreAPI.getAutonomy()).cells
      error = nil
    } catch {
      self.error = coreFailureText(error)
    }
  }

  @MainActor private func save(_ cell: Cell, level: String?) async {
    guard let client = connection.client else { return }
    let body = PutAutonomyBody(
      action: .init(rawValue: cell.action.rawValue),
      audience: .init(rawValue: cell.audience.rawValue),
      level: level.map { .init(rawValue: $0) }
    )
    do {
      cells = try await client.send(CoreAPI.putAutonomy(body)).cells
      error = nil
    } catch {
      self.error = coreFailureText(error)
    }
  }

  private func actionLabel(_ action: Cell.Action) -> String {
    switch action {
    case .localWork: return "本地工作"
    case .draft: return "起草"
    case .reply1to1: return "单聊回复"
    case .groupPost: return "群内发言"
    case .prCommentPush: return "PR 评论 / 推送"
    case .calendarChange: return "日历变更"
    case .undocumented(let raw): return raw
    }
  }

  private func audienceLabel(_ audience: Cell.Audience) -> String {
    switch audience {
    case .`self`: return "自己"
    case .known1to1: return "熟人单聊"
    case .group: return "群组"
    case .external: return "外部"
    case .undocumented(let raw): return raw
    }
  }
}

/// The single action scale, most cautious first (mirrors core/policy/autonomy.ts).
let autonomyLevelOptions = ["observe", "draft", "ask", "auto_undo", "silent_auto"]
/// Agent sessions skip `draft`: for an agent's own work it is the same as `ask`.
let agentSessionLevelOptions = ["observe", "ask", "auto_undo", "silent_auto"]

func autonomyLevelLabel(_ raw: String) -> String {
  switch raw {
  case "observe": return "仅观察"
  case "draft": return "起草"
  case "ask": return "先问我"
  case "auto_undo": return "自动·可撤回"
  case "silent_auto": return "静默自动"
  default: return raw
  }
}

private func unique<T: Hashable>(_ values: [T]) -> [T] {
  var seen = Set<T>()
  return values.filter { seen.insert($0).inserted }
}

/// What the agent learned from recent work, and the published generations it can roll back (/api/learning).
struct LearningCard: View {
  let connection: CoreConnection
  @State private var learning: GetLearningResponse?
  @State private var loading = false
  @State private var error: String?

  var body: some View {
    VStack(alignment: .leading, spacing: 10) {
      coreCardHeader("学习记录 (/api/learning)", loading: loading) { Task { await load() } }
      if let learning {
        group("近期任务", empty: learning.tasks.isEmpty) {
          ForEach(learning.tasks.prefix(8), id: \.taskId) { task in
            HStack(spacing: 8) {
              verdictBadge(task.verdict)
              Text(verbatim: task.taskKind).font(Theme.font(12))
              Text(verbatim: task.audience).font(Theme.font(10.5)).foregroundStyle(Theme.muted)
              Spacer()
              Text(verbatim: coreRelativeTime(task.judgedAt ?? task.recordedAt)).font(Theme.font(10.5)).foregroundStyle(Theme.muted)
            }
          }
        }
        group("学到的内容", empty: learning.artifacts.isEmpty) {
          ForEach(learning.artifacts.prefix(8), id: \.artifactId) { artifact in
            HStack(spacing: 8) {
              Badge(text: artifact.kind.rawValue, foreground: Theme.green, background: Color(rgb: 0xe8f3ec))
              Text(verbatim: artifact.topic).font(Theme.font(12)).lineLimit(1)
              Spacer()
              Text(verbatim: artifact.status.rawValue).font(Theme.font(10.5)).foregroundStyle(Theme.muted)
            }
          }
        }
        group("已发布版本", empty: learning.generations.isEmpty) {
          ForEach(learning.generations, id: \.generationId) { generation in
            HStack(spacing: 8) {
              Text(verbatim: "#\(generation.seq) \(generation.action.rawValue)").font(.system(size: 11, weight: .semibold, design: .monospaced))
              VStack(alignment: .leading, spacing: 1) {
                Text(verbatim: generation.reason).font(Theme.font(12)).lineLimit(2)
                Text(verbatim: "+\(generation.added.count) −\(generation.removed.count) · 共 \(generation.entryCount) 条 · \(coreRelativeTime(generation.createdAt))")
                  .font(Theme.font(10.5)).foregroundStyle(Theme.muted)
              }
              Spacer()
              if generation.canRollback {
                Button("回滚") { Task { await rollback(generation) } }
                  .font(Theme.font(11, .semibold)).buttonStyle(.bordered).controlSize(.small)
              }
            }
          }
        }
      } else {
        CoreHintText(text: error ?? (loading ? "正在读取…" : "连接本机 Core 后可查看学习记录。"))
      }
      if learning != nil, let error { Text(verbatim: error).font(Theme.font(11)).foregroundStyle(Theme.agent) }
    }
    .coreCard()
    .task { await load() }
  }

  private func group<Content: View>(_ title: String, empty: Bool, @ViewBuilder content: () -> Content) -> some View {
    VStack(alignment: .leading, spacing: 6) {
      Text(verbatim: title).font(Theme.font(11.5, .semibold)).foregroundStyle(Theme.muted)
      if empty { CoreHintText(text: "暂无") } else { content() }
    }
  }

  private func verdictBadge(_ verdict: LearningTask.Verdict) -> some View {
    let (text, color): (String, Color) = switch verdict {
    case .verified: ("已验证", Theme.green)
    case .failed: ("失败", Theme.agent)
    case .tentative: ("待定", Theme.muted)
    case .unverified: ("未验证", Theme.muted)
    case .undocumented(let raw): (raw, Theme.muted)
    }
    return Badge(text: text, foreground: color, background: color.opacity(0.1))
  }

  @MainActor private func load() async {
    guard let client = connection.client else { return }
    loading = true
    defer { loading = false }
    do {
      learning = try await client.send(CoreAPI.getLearning(limit: 20))
      error = nil
    } catch {
      self.error = coreFailureText(error)
    }
  }

  @MainActor private func rollback(_ generation: LearningGeneration) async {
    guard let client = connection.client else { return }
    do {
      _ = try await client.send(CoreAPI.rollbackLearningGeneration(generationId: generation.generationId, RollbackLearningGenerationBody()))
      await load()
    } catch {
      self.error = coreFailureText(error)
    }
  }
}
