import SwiftUI

/// Each room independently opts in. Only an exact command typed by the owner can start a task.
struct RoomCommand {
  let agent: String
  let prompt: String
  init?(_ text: String) {
    let words = text.split(maxSplits: 1, whereSeparator: { $0.isWhitespace })
    guard words.count == 2, ["/codex", "/claude"].contains(String(words[0]).lowercased()) else {
      return nil
    }
    let body = String(words[1]).trimmingCharacters(in: .whitespacesAndNewlines)
    guard !body.isEmpty, body.utf16.count <= 16000 else { return nil }
    agent = String(words[0].dropFirst()).lowercased()
    prompt = body
  }
}
struct RoomJob: Codable {
  var job: String?
  let message: String
  let agent: String
  var status: String
  var output: String = ""
}
struct AgentReceipt: Decodable {
  let id: String
  let status: String
  let output: String
  let detail: String
}
private struct AgentSnapshot: Decodable { let jobs: [AgentReceipt] }

@MainActor
final class RoomListener: ObservableObject {
  private struct Saved: Codable {
    var enabled: Set<String> = []
    var handled: [String] = []
    var last: [String: RoomJob] = [:]
    var queue: [String: [Message]]?
  }
  @Published private var saved: Saved {
    didSet {
      if let data = try? JSONEncoder().encode(saved) {
        defaults.set(data, forKey: "roomListener.v1")
      }
    }
  }
  private let defaults: UserDefaults
  private let api: Backend
  private var watching: Set<String> = []
  init(api: Backend, defaults: UserDefaults) {
    self.api = api
    self.defaults = defaults
    saved =
      defaults.data(forKey: "roomListener.v1").flatMap {
        try? JSONDecoder().decode(Saved.self, from: $0)
      } ?? Saved()
  }
  func enabled(_ key: String) -> Bool { saved.enabled.contains(key) }
  func toggle(_ key: String) {
    if enabled(key) {
      saved.enabled.remove(key)
      saved.queue?.removeValue(forKey: key)
    } else {
      saved.enabled.insert(key)
    }
  }
  func current(_ key: String) -> RoomJob? { saved.last[key] }
  func dismiss(_ key: String) { saved.last.removeValue(forKey: key) }
  func handle(_ m: Message, key: String, finished: @escaping (String, String, String) -> Void) {
    let mark = key + "/" + m.id
    guard m.own, enabled(key), RoomCommand(m.text) != nil, !saved.handled.contains(mark)
    else { return }
    // Record before submitting. A repeated event or reconnect must never enqueue the same command twice.
    saved.handled.append(mark)
    if saved.handled.count > 2000 { saved.handled.removeFirst() }
    if saved.queue == nil { saved.queue = [:] }
    saved.queue?[key, default: []].append(m)
    drain(key, finished)
  }
  func queued(_ key: String) -> Int { saved.queue?[key]?.count ?? 0 }
  private func drain(_ key: String, _ finished: @escaping (String, String, String) -> Void) {
    guard enabled(key), !watching.contains(key), let m = saved.queue?[key]?.first,
      let command = RoomCommand(m.text)
    else { return }
    saved.queue?[key]?.removeFirst()
    saved.last[key] = RoomJob(message: m.id, agent: command.agent, status: "running")
    watching.insert(key)
    Task {
      defer {
        watching.remove(key)
        drain(key, finished)
      }
      do {
        var request = api.request("local-agents/run", post: true)
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try JSONSerialization.data(withJSONObject: [
          "id": command.agent, "prompt": command.prompt,
        ])
        let reply = try JSONDecoder().decode(AgentReceipt.self, from: await api.data(request))
        saved.last[key]?.job = reply.id
        try await observe(key, reply.id, finished)
      } catch { fail(key, error) }
    }
  }
  func resume(_ key: String, finished: @escaping (String, String, String) -> Void) {
    guard !watching.contains(key) else { return }
    guard let last = saved.last[key], last.status == "running" else {
      drain(key, finished)
      return
    }
    guard let id = last.job else {
      saved.last[key]?.status = "failed"
      saved.last[key]?.output = "提交已中断，请在任务记录中核对。"
      drain(key, finished)
      return
    }
    watching.insert(key)
    Task {
      defer {
        watching.remove(key)
        drain(key, finished)
      }
      do { try await observe(key, id, finished) } catch { fail(key, error) }
    }
  }
  private func observe(
    _ key: String, _ id: String, _ finished: @escaping (String, String, String) -> Void
  ) async throws {
    while let pending = saved.last[key], pending.job == id {
      var req = api.request("local-agents/state")
      req.setValue("1", forHTTPHeaderField: "X-Pachat-Local")
      let state = try JSONDecoder().decode(AgentSnapshot.self, from: await api.data(req))
      guard let job = state.jobs.first(where: { $0.id == id }) else {
        throw BackendError(message: "任务记录已过期。")
      }
      if !["running", "stopping"].contains(job.status) {
        saved.last[key]?.status = job.status
        saved.last[key]?.output = job.status == "completed" ? job.output : job.detail
        if job.status == "completed" { finished(pending.agent, id, job.output) }
        return
      }
      try await Task.sleep(nanoseconds: 800_000_000)
    }
  }
  private func fail(_ key: String, _ error: Error) {
    saved.last[key]?.status = "failed"
    saved.last[key]?.output = error.localizedDescription
  }
}

struct RoomListenerToggle: View {
  @ObservedObject var listener: RoomListener
  let scope: String
  @ObservedObject private var prefs = DesktopPreferences.shared
  var body: some View {
    VStack(alignment: .leading, spacing: 6) {
      Toggle(
        prefs.text("本机 Agent 代听", "Listen for my agent commands"),
        isOn: Binding(get: { listener.enabled(scope) }, set: { _ in listener.toggle(scope) }))
      Text(
        prefs.text(
          "你发出的 /codex 或 /claude 命令会将后面的文字交给已启用的 CLI 及其模型服务。飞书结果先返回草稿区。",
          "Your /codex or /claude command sends its text to the enabled CLI and its model provider. Lark results are available to add to your draft."
        )
      )
      .font(.caption).foregroundStyle(Theme.muted).fixedSize(horizontal: false, vertical: true)
    }
  }
}

struct RoomJobStrip: View {
  @ObservedObject var listener: RoomListener
  let scope: String
  let live: Bool
  let insert: (String) -> Void
  let inspect: () -> Void
  @ObservedObject private var prefs = DesktopPreferences.shared
  var body: some View {
    if let job = listener.current(scope) {
      HStack(spacing: 8) {
        if job.status == "running" {
          ProgressView().controlSize(.small)
        } else {
          Image(
            systemName: job.status == "completed" ? "checkmark.circle" : "exclamationmark.circle")
        }
        Text(label(job)).lineLimit(2)
        if listener.queued(scope) > 0 {
          Text(String(listener.queued(scope)) + prefs.text(" 项等待中", " queued")).foregroundStyle(
            Theme.muted)
        }
        Spacer()
        if live && job.status == "completed" {
          Button(prefs.text("加入草稿", "Add to draft")) {
            insert(job.output)
            listener.dismiss(scope)
          }
        }
        Button(prefs.text("任务记录", "Task history"), action: inspect)
        if job.status != "running" {
          Button {
            listener.dismiss(scope)
          } label: {
            Image(systemName: "xmark")
          }
        }
      }.font(Theme.font(12)).padding(9).background(Theme.purple)
    }
  }
  func label(_ job: RoomJob) -> String {
    if job.status == "running" { return job.agent + prefs.text(" 正在处理", " is working…") }
    if job.status == "completed" { return job.agent + prefs.text(" 已完成", " finished") }
    return job.output
  }
}
