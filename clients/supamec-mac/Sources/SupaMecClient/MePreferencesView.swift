import SwiftUI
import SupaMecAPI

/// What the agent learned from the owner's behaviour. Nothing to fill in; the only input is "not me".
struct MePreferencesView: View {
  let connection: CoreConnection
  @State private var preferences: [LearnedPreference] = []
  @State private var rebuild: PreferenceRebuild?
  @State private var showRetracted = false
  @State private var loading = false
  @State private var error: String?

  private static let groups: [(LearnedPreference.Kind, String, String)] = [
    (.style, "写作风格", "从你改过的草稿中学到"),
    (.drafting, "起草", "哪些草稿你通常直接发、哪些通常不用"),
    (.attention, "关注", "从你提升、忽略、静音的事项中学到，用于排序"),
  ]

  var body: some View {
    VStack(spacing: 0) {
      meStageHeader(title: "偏好", subtitle: "从行为中学到的偏好，附依据；只影响排序与草稿，不会变成规则") {
        Toggle("显示已撤回", isOn: $showRetracted)
          .toggleStyle(.switch).controlSize(.small)
          .onChange(of: showRetracted) { _ in Task { await load() } }
        Button { Task { await load() } } label: { Label("刷新", systemImage: "arrow.clockwise") }
          .modifier(DeskPillStyle())
          .disabled(loading)
      }
      ScrollView {
        LazyVStack(alignment: .leading, spacing: 18) {
          if let error {
            Text(verbatim: error).font(Theme.font(12)).foregroundStyle(Theme.agent)
          } else if preferences.isEmpty {
            CoreHintText(text: loading ? "正在读取偏好…" : "还没有足够的行为信号。你改稿、发送、忽略或静音几次之后，这里会出现学到的偏好。")
          }
          ForEach(Self.groups, id: \.1) { kind, title, hint in
            let items = preferences.filter { $0.kind == kind }
            if !items.isEmpty { group(title: title, hint: hint, items: items) }
          }
          if let rebuild {
            Text(verbatim: "推导 \(rebuild.derivation) · 基于 \(rebuild.signalsSeen) 条信号 · 更新于 \(coreRelativeTime(rebuild.rebuiltAt))")
              .font(Theme.font(10.5)).foregroundStyle(Theme.muted)
          }
        }
        .padding(18)
      }
    }
    .task { await load() }
  }

  private func group(title: String, hint: String, items: [LearnedPreference]) -> some View {
    VStack(alignment: .leading, spacing: 8) {
      VStack(alignment: .leading, spacing: 2) {
        Text(verbatim: title).font(Theme.font(13, .semibold)).foregroundStyle(Theme.ink)
        Text(verbatim: hint).font(Theme.font(11)).foregroundStyle(Theme.muted)
      }
      ForEach(items, id: \.preferenceId) { row($0) }
    }
  }

  private func row(_ p: LearnedPreference) -> some View {
    let retracted = p.retractedAt != nil
    return HStack(alignment: .top, spacing: 12) {
      Image(systemName: p.weight >= 0 ? "arrow.up.circle" : "arrow.down.circle")
        .foregroundStyle(p.weight >= 0 ? Theme.agent : Theme.muted)
      VStack(alignment: .leading, spacing: 4) {
        Text(verbatim: p.statement).font(Theme.font(12.5, .medium)).foregroundStyle(retracted ? Theme.muted : Theme.ink)
          .strikethrough(retracted)
        Text(verbatim: "\(subject(p)) · 支持 \(p.support) · 反对 \(p.against) · 依据 \(p.evidence.count) 条 · 最近 \(coreRelativeTime(p.lastSeenAt))")
          .font(Theme.font(10.5)).foregroundStyle(Theme.muted)
        ProgressView(value: abs(p.weight)).tint(p.weight >= 0 ? Theme.agent : Theme.muted).frame(maxWidth: 160)
      }
      Spacer(minLength: 0)
      Button(retracted ? "恢复" : "不是我") { Task { await toggle(p) } }
        .modifier(DeskPillStyle())
    }
    .padding(11)
    .background(Color.white, in: RoundedRectangle(cornerRadius: 12))
    .overlay(RoundedRectangle(cornerRadius: 12).stroke(Theme.line, lineWidth: 1))
  }

  private func subject(_ p: LearnedPreference) -> String {
    switch p.subjectKind {
    case .global: return "全局"
    case .contact: return "联系人 \(p.subjectRef)"
    case .sender: return "发送者 \(p.subjectRef)"
    case .stream: return "会话 \(p.subjectRef)"
    case .undocumented(let raw): return "\(raw) \(p.subjectRef)"
    }
  }

  @MainActor private func load() async {
    guard let client = connection.client else {
      error = "连接本机 Core 后可查看偏好。"
      return
    }
    loading = true
    defer { loading = false }
    do {
      let result = try await client.send(CoreAPI.listPreferences(retracted: showRetracted ? "true" : nil))
      preferences = result.preferences
      rebuild = result.rebuild
      error = nil
    } catch {
      self.error = coreFailureText(error)
    }
  }

  @MainActor private func toggle(_ p: LearnedPreference) async {
    guard let client = connection.client else { return }
    do {
      if p.retractedAt == nil {
        _ = try await client.send(CoreAPI.retractPreference(preferenceId: p.preferenceId))
      } else {
        _ = try await client.send(CoreAPI.restorePreference(preferenceId: p.preferenceId))
      }
      await load()
    } catch {
      self.error = coreFailureText(error)
    }
  }
}
