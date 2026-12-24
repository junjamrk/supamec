import Foundation
import SupaMecAPI

/// An execution's status as the web names it (data/runtime-model.js sessionStatus). The code page shows the token
/// itself, like the sandbox and native session id beside it.
enum ExecutionStatus: String {
  case working, blocked, idle, done, failed

  init(_ session: SupaMecAPI.HarnessSession, approvalPending: Bool) {
    if approvalPending {
      self = .blocked
      return
    }
    switch session.state {
    case .running: self = .working
    case .blocked: self = .blocked
    case .waiting: self = .idle
    default: self = (session.exitCode ?? 0) != 0 ? .failed : .done
    }
  }

  var label: String {
    switch self {
    case .working: return sessionText("rtui_running")
    case .blocked: return sessionText("rtui_blocked")
    case .idle: return sessionText("rtui_can_continue")
    case .done: return sessionText("rtui_done")
    case .failed: return sessionText("rtui_failed")
    }
  }

  var ended: Bool { self == .done || self == .failed }
  var canResume: Bool { self == .idle || self == .blocked }
}

/// One turn card, grouped from the transcript the way the web does (data/runtime-model.js applyExecutionDetail):
/// each owner message opens a turn, tool calls and tool results are its steps.
struct ExecutionTurn: Identifiable {
  enum Status: String {
    case running, blocked, failed, completed

    var label: String {
      switch self {
      case .running: return sessionText("rtui_running")
      case .blocked: return sessionText("rtui_blocked")
      case .failed: return sessionText("rtui_failed")
      case .completed: return sessionText("rtui_done")
      }
    }
  }
  struct Step: Hashable {
    let ok: Bool
    let text: String
  }

  let seq: Int
  let prompt: String
  let startedAt: Int
  var steps: [Step] = []
  var response = ""
  var status = Status.completed
  var id: Int { seq }

  static func turns(_ transcript: [HarnessTranscriptMessage], run: SupaMecAPI.HarnessRun,
                    session: SupaMecAPI.HarnessSession, status: ExecutionStatus) -> [Self] {
    var turns: [Self] = []
    for message in transcript {
      if message.role == .user || turns.isEmpty {
        turns.append(Self(seq: turns.count + 1, prompt: message.role == .user ? message.content : run.goal,
                          startedAt: message.createdAt))
        if message.role == .user { continue }
      }
      switch message.role {
      case .assistant:
        if !message.content.isEmpty {
          let response = turns[turns.count - 1].response
          turns[turns.count - 1].response = response.isEmpty ? message.content : response + "\n\n" + message.content
        }
        turns[turns.count - 1].steps += (message.toolCalls ?? []).map { Step(ok: true, text: $0.name) }
      case .tool:
        turns[turns.count - 1].steps.append(Step(ok: message.isError != true, text: message.toolName ?? "tool"))
      default:
        break
      }
    }
    if turns.isEmpty {
      turns.append(Self(seq: 1, prompt: run.goal.isEmpty ? run.title : run.goal, startedAt: session.updatedAt,
                        response: session.summary ?? ""))
    }
    switch status {
    case .working: turns[turns.count - 1].status = .running
    case .blocked: turns[turns.count - 1].status = .blocked
    case .failed: turns[turns.count - 1].status = .failed
    case .idle, .done: break
    }
    return turns
  }
}

/// The diff shown as an artifact chip on the last turn: "pkg/retry/client.go & client_test.go  +14 -2  sha256:aefefbbb".
/// Its line counts are Core's `diffStat` for the session when Core sends one, else the diff's own file counts.
struct ExecutionArtifact {
  let title: String
  let stats: String
  let sha: String

  init(_ diff: GetHarnessSessionDiffResponse, stat: SupaMecAPI.HarnessSession.DiffStat?) {
    let paths = diff.files.map(\.path)
    // Files after the first drop the folder they share with it.
    let folder = paths.first.map { path in path.range(of: "/", options: .backwards).map { String(path[..<$0.upperBound]) } ?? "" } ?? ""
    let names = paths.enumerated().map { index, path in
      index > 0 && !folder.isEmpty && path.hasPrefix(folder) ? String(path.dropFirst(folder.count)) : path
    }
    title = names.isEmpty ? diff.branch : names.joined(separator: " & ")
    let additions = stat?.additions ?? diff.files.reduce(0) { $0 + $1.additions }
    let deletions = stat?.deletions ?? diff.files.reduce(0) { $0 + $1.deletions }
    stats = "+\(additions) -\(deletions)"
    sha = String(diff.headSha.prefix(8))
  }
}
