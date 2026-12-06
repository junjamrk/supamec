import AppKit
import SwiftUI

private struct AgentInstallation: Decodable, Identifiable {
  let id: String
  let name: String
  let available: Bool
  let enabled: Bool
  let version: String?
  let path: String?
}

struct LocalAgentJob: Decodable, Identifiable {
  let id: String
  let agent: String
  let name: String
  let prompt: String
  let output: String
  let detail: String
  let status: String
  let started: Double

  var active: Bool { status == "running" || status == "stopping" }
  var shareable: Bool {
    status == "completed" && !output.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
  }
  func addToChat(added: inout Set<String>, insert: ((String, String, String) -> Void)?) {
    guard shareable, let insert, added.insert(id).inserted else { return }
    insert(agent, id, output)
  }
  @MainActor func stateLabel(_ prefs: DesktopPreferences) -> String {
    switch status {
    case "running": return prefs.text("运行中", "Running")
    case "stopping": return prefs.text("正在停止", "Stopping")
    case "completed": return prefs.text("已完成", "Completed")
    case "interrupted": return prefs.text("已中断", "Interrupted")
    case "stopped": return prefs.text("已停止", "Stopped")
    default: return prefs.text("失败", "Failed")
    }
  }
}

private struct AgentState: Decodable {
  let agents: [AgentInstallation]
  let jobs: [LocalAgentJob]
}

extension Backend {
  fileprivate func agentRequest(
    _ route: String, body: [String: Any]? = nil, refresh: Bool = false
  ) async throws -> Data {
    let url = base.appendingPathComponent("api/local-agents").appendingPathComponent(route)
    var parts = URLComponents(url: url, resolvingAgainstBaseURL: false)!
    if refresh { parts.queryItems = [URLQueryItem(name: "refresh", value: "1")] }
    var request = URLRequest(url: parts.url!)
    request.setValue("1", forHTTPHeaderField: "X-Pachat-Local")
    if let body {
      request.httpMethod = "POST"
      request.setValue("application/json", forHTTPHeaderField: "Content-Type")
      request.httpBody = try JSONSerialization.data(withJSONObject: body)
    }
    let (data, response) = try await session.data(for: request)
    guard let response = response as? HTTPURLResponse, (200..<300).contains(response.statusCode) else {
      let reason = (try? JSONDecoder().decode([String: String].self, from: data))?["error"]
      throw BackendError(message: reason ?? "本机 Agent 服务未响应，请重新打开应用。")
    }
    return data
  }
}

struct AgentCenter: View {
  let api: Backend
  let preferredAgent: String?
  let onInsert: ((String, String, String) -> Void)?
  @ObservedObject private var prefs = DesktopPreferences.shared
  @State private var inserted: Set<String> = []
  @State private var copiedID: String?
  @State private var firstLoad = true
  @Environment(\.dismiss) private var dismiss
  @State private var draft: String
  @State private var selected: String
  @State private var state = AgentState(agents: [], jobs: [])
  @State private var expanded: Set<String> = []
  @State private var error = ""
  @State private var working = false
  @State private var serial = 0

  init(api: Backend, initialText: String = "", preferredAgent: String? = nil,
       onInsert: ((String, String, String) -> Void)? = nil) {
    self.onInsert = onInsert
    self.api = api
    self.preferredAgent = preferredAgent?.lowercased()
    _draft = State(initialValue: initialText)
    _selected = State(initialValue: preferredAgent?.lowercased() ?? "")
  }

  private var choices: [AgentInstallation] { state.agents.filter { $0.available && $0.enabled } }
  private var hasActiveJob: Bool { state.jobs.contains(where: { $0.active }) }
  private var canRun: Bool {
    choices.contains(where: { $0.id == selected }) && !working && !hasActiveJob
      && !draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && draft.utf16.count <= 16_000
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 0) {
      HStack {
        VStack(alignment: .leading, spacing: 3) {
          Text(prefs.text("本机 Agent", "Local agents")).font(Theme.font(24, .semibold))
          Text(prefs.text("管理已安装的 CLI 和手动提交的任务", "Manage installed CLIs and tasks you start.")).foregroundStyle(Theme.muted)
        }
        Spacer()
        Button(prefs.text("完成", "Done")) { dismiss() }.keyboardShortcut(.cancelAction)
      }.padding(22)
      Divider()
      ScrollView {
        VStack(alignment: .leading, spacing: 20) {
          VStack(alignment: .leading, spacing: 8) {
            HStack {
              Text(prefs.text("已安装的 CLI", "Agent CLIs")).font(.headline)
              Spacer()
              Button(prefs.text("重新检测", "Scan again")) { Task { await load(true) } }.disabled(working)
            }
            if firstLoad {
              HStack { ProgressView().controlSize(.small); Text(prefs.text("正在检测 CLI…", "Checking CLI installations…")) }
                .font(.caption).foregroundStyle(Theme.muted)
            } else if !state.agents.contains(where: { $0.available }) && error.isEmpty {
              Text(prefs.text("检测到可运行的 Codex 或 Claude Code 后，可以在这里启用它。", "Install Codex or Claude Code, then scan again to enable it here."))
                .font(.caption).foregroundStyle(Theme.muted)
            }
            ForEach(state.agents) { agent in
              HStack(spacing: 10) {
                Picture(agent.id, 32).clipShape(Circle())
                VStack(alignment: .leading, spacing: 2) {
                  Text(agent.name).font(Theme.font(15, .semibold))
                  Text(agent.version.map { "v" + $0 } ?? (agent.path == nil ? prefs.text("未检测到", "Not installed") : prefs.text("无法读取版本", "Version unavailable")))
                    .font(.caption).foregroundStyle(Theme.muted)
                }.help(agent.path ?? "")
                Spacer()
                Toggle(prefs.text("启用 ", "Enable ") + agent.name, isOn: Binding(
                  get: { agent.enabled }, set: { enabled in
                    Task { await change("enable", ["id": agent.id, "enabled": enabled]) }
                  }
                )).labelsHidden().toggleStyle(.switch).disabled(working || (!agent.available && !agent.enabled))
              }.padding(10).background(Color.white, in: RoundedRectangle(cornerRadius: 10))
            }
          }
          VStack(alignment: .leading, spacing: 8) {
            HStack {
              Text(prefs.text("新任务", "New task")).font(.headline)
              Spacer()
              if !choices.isEmpty {
                Picker(prefs.text("执行 Agent", "Run with"), selection: $selected) {
                  ForEach(choices) { a in Text(a.name).tag(a.id) }
                }.fixedSize()
              }
            }
            TextEditor(text: $draft).font(.body).frame(minHeight: 84, maxHeight: 136)
              .padding(5).background(.white).overlay(RoundedRectangle(cornerRadius: 7).stroke(Theme.line))
              .accessibilityLabel(prefs.text("任务文本", "Task text"))
            Text(prefs.text("运行后，上框文字将交给所选 CLI 及其模型服务。结果保存在本机。", "Running sends the text above to the selected CLI and its model service. Results are saved on this Mac."))
              .font(.caption).foregroundStyle(Theme.muted)
            HStack {
              if draft.utf16.count > 16_000 { Text(prefs.text("文本超过 16000 个字符", "Text exceeds the 16,000-character limit")).font(.caption).foregroundStyle(.red) }
              else if choices.isEmpty { Text(prefs.text("先启用一个可用的 CLI", "Enable an available CLI first.")).font(.caption).foregroundStyle(Theme.muted) }
              Spacer()
              Button(prefs.text("运行任务", "Run task")) {
                let submitted = draft
                Task { await change("run", ["id": selected, "prompt": submitted]) }
              }.buttonStyle(.borderedProminent).tint(Theme.agent).disabled(!canRun)
            }
          }
          VStack(alignment: .leading, spacing: 10) {
            Text(prefs.text("任务记录", "Task history")).font(.headline)
            if state.jobs.isEmpty && !firstLoad && error.isEmpty {
              Text(prefs.text("尚无任务", "No tasks yet")).foregroundStyle(Theme.muted)
            }
            ForEach(state.jobs) { job in
              VStack(alignment: .leading, spacing: 6) {
                HStack {
                  DisclosureGroup(isExpanded: Binding(get: { expanded.contains(job.id) }, set: { open in
                    if open { expanded.insert(job.id) } else { expanded.remove(job.id) }
                  })) {
                    EmptyView()
                  } label: {
                    Text(job.prompt.components(separatedBy: .newlines).first ?? job.prompt).lineLimit(1)
                      .font(Theme.font(14, .semibold))
                  }
                  Text(job.stateLabel(prefs)).font(.caption).foregroundStyle(job.active ? Theme.agent : Theme.muted)
                  if job.active {
                    Button(prefs.text("停止", "Stop")) { Task { await change("stop", ["id": job.id]) } }
                      .disabled(job.status == "stopping" || working)
                  }
                }
                Text(job.name + " · " + Date(timeIntervalSince1970: job.started / 1000).formatted(date: .abbreviated, time: .shortened))
                  .font(.caption).foregroundStyle(Theme.muted)
                if expanded.contains(job.id) {
                  Divider()
                  Text(job.prompt).textSelection(.enabled).font(.callout).foregroundStyle(Theme.muted)
                  if !job.output.isEmpty { Text(job.output).textSelection(.enabled).fixedSize(horizontal: false, vertical: true) }
                  if !job.detail.isEmpty { Text(translatedDetail(job.detail)).textSelection(.enabled).font(.callout).foregroundStyle(Theme.muted) }
                }
                if job.shareable {
                  HStack(spacing: 12) {
                    if onInsert != nil {
                      Button(inserted.contains(job.id) ? prefs.text("已加入本机会话", "Added to local chat") : prefs.text("加入本机会话", "Add to local chat")) {
                        job.addToChat(added: &inserted, insert: onInsert)
                      }.disabled(inserted.contains(job.id))
                    }
                    Button(copiedID == job.id ? prefs.text("已复制", "Copied") : prefs.text("复制结果", "Copy result")) {
                      let pasteboard = NSPasteboard.general
                      pasteboard.clearContents()
                      if pasteboard.setString(job.output, forType: .string) { copiedID = job.id }
                    }
                  }.controlSize(.small).buttonStyle(.bordered)
                }
              }.padding(12).background(Color.white, in: RoundedRectangle(cornerRadius: 10))
            }
          }
        }.padding(22).frame(maxWidth: .infinity, alignment: .leading)
      }.background(Color(rgb: 0xf7f6fa))
      if !error.isEmpty { Text(translatedDetail(error)).foregroundStyle(.red).font(.caption).padding(12).textSelection(.enabled) }
    }
    .frame(minWidth: 470, idealWidth: 550, maxWidth: 720, minHeight: 420, idealHeight: 620)
    .task {
      await load()
      while !Task.isCancelled {
        do { try await Task.sleep(nanoseconds: hasActiveJob ? 1_000_000_000 : 6_000_000_000) } catch { break }
        if !working { await load() }
      }
    }
  }

  private func translatedDetail(_ message: String) -> String {
    let english = [
      "请先启用本机可用的 CLI": "Enable an available CLI first.",
      "本机没有可用的 CLI": "The selected CLI is unavailable.",
      "当前有任务在运行或服务正在关闭": "An agent task is already running, or the service is shutting down.",
      "这项任务已结束": "This task has already finished.",
      "本机 Agent 服务未响应，请重新打开应用。": "The local agent service is unavailable. Reopen the app.",
      "本机 Agent 服务无法完成请求。": "The local agent service could not complete the request.",
      "上次服务退出，任务已中断。": "The service exited before this task finished.",
      "已达到十分钟运行上限。": "The task reached its ten-minute limit.",
      "已停止。": "Stopped.",
      "CLI 没有返回结果，请检查登录状态与 CLI 版本。": "The CLI returned no result. Check its sign-in and version.",
      "无法读取本机任务记录": "Local task history could not be read.",
      "任务记录格式无效": "Local task history could not be decoded."
    ]
    return prefs.text(message, english[message] ?? message)
  }

  @MainActor private func load(_ refresh: Bool = false) async {
    serial += 1
    let request = serial
    do {
      let data = try await api.agentRequest("state", refresh: refresh)
      let updated = try JSONDecoder().decode(AgentState.self, from: data)
      guard request == serial && !Task.isCancelled else { return }
      firstLoad = false
      state = updated
      if !choices.contains(where: { $0.id == selected }) {
        selected = choices.first(where: { $0.id == preferredAgent })?.id ?? choices.first?.id ?? ""
      }
      error = ""
    } catch {
      guard request == serial && !Task.isCancelled else { return }
      firstLoad = false
      self.error = error.localizedDescription
    }
  }

  @MainActor private func change(_ action: String, _ body: [String: Any]) async {
    guard !working else { return }
    working = true
    serial += 1
    defer { working = false }
    do {
      let data = try await api.agentRequest(action, body: body)
      if action == "run", let job = try? JSONDecoder().decode(LocalAgentJob.self, from: data) {
        expanded.insert(job.id)
        if let submitted = body["prompt"] as? String, submitted == draft { draft = "" }
      }
      await load()
    } catch { self.error = error.localizedDescription }
  }
}
