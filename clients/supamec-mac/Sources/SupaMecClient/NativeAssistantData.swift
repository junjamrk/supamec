import Foundation
import SupaMecAPI
import SwiftUI

struct NativeAssistantTarget: Hashable {
  let owner: String
  let sessionID: String
  let specID: String

  init?(_ session: SessionRecord) {
    guard session.kind == .assistant, let specID = session.specId, !specID.isEmpty else { return nil }
    self.owner = session.owner
    self.sessionID = session.id
    self.specID = specID
  }

  @MainActor
  func isCurrent(_ context: SessionContext) -> Bool {
    context.navigation.current.flatMap(NativeAssistantTarget.init) == self && !Task.isCancelled
  }
}

struct NativeAssistantPrograms: Equatable {
  let probe: ProbeRuntimesResponse

  var choices: [String] {
    let registered = probe.runtimes.keys.filter {
      !["acp", "pty", "microvm", "internal"].contains($0) && available($0)
    }
    return registered.sorted() + ["internal"]
  }

  /// web data/runtime-model.js: a program the probe lists is usable unless it says otherwise; an unlisted ACP program is offline.
  func available(_ id: String) -> Bool {
    if let program = probe.runtimes[id] { return program.available != false }
    return !id.hasPrefix("acp:")
  }

  /// web data/workspace.js programName: an ACP agent is named by its program (`acp:opencode` → OpenCode).
  func programLabel(_ id: String) -> String? {
    guard id.hasPrefix("acp:"), id.count > 4 else { return nil }
    let preset = String(id.dropFirst(4))
    return probe.programs.first { $0.id == preset }?.label ?? preset
  }

  func name(_ id: String) -> String {
    guard let name = programLabel(id) else { return Self.label(id) }
    return sessionText("setup_program_acp", ["name": name])
  }

  /// The sandbox provider that serves a tier, by its own name (web runtime-model.js sandboxName).
  func sandboxName(_ tier: AgentSpec.SandboxTier) -> String {
    let providers = probe.providers
    let all: [(String, [String])] = [
      (providers.localSeatbelt.displayName, providers.localSeatbelt.sandboxTiers.map(\.rawValue)),
      (providers.localSrt.displayName, providers.localSrt.sandboxTiers.map(\.rawValue)),
      (providers.appleContainer.displayName, providers.appleContainer.sandboxTiers.map(\.rawValue)),
      (providers.sshRemote.displayName, providers.sshRemote.sandboxTiers.map(\.rawValue)),
    ]
    return all.first { $0.1.contains(tier.rawValue) }?.0 ?? ""
  }

  static func label(_ id: String) -> String {
    id == "internal" ? sessionText("setup_program_internal") : id
  }
}

struct NativeAssistantExecution {
  let run: SupaMecAPI.HarnessRun
  let session: SupaMecAPI.HarnessSession
  let approval: HarnessApproval?

  var id: String { session.sessionId }
  var title: String { run.title.isEmpty ? session.role : run.title }
  var ended: Bool { run.state == .stopped || session.state == .stopped }
  var turns: Int { max(session.turns ?? 0, 1) }
  var canSend: Bool {
    !ended && !run.outboxFrozen && approval == nil && session.stopRequestedAt == nil &&
      [.running, .waiting, .blocked].contains(session.state)
  }
  var canResume: Bool {
    canSend && session.hasLiveExec != true &&
      (session.state == .waiting || session.state == .blocked || session.hasLiveExec == false) &&
      (session.runtimeId == "internal" || session.nativeSessionId?.isEmpty == false)
  }

  /// web data/runtime-model.js sessionStatus.
  var status: NativeAssistantStatus {
    if approval != nil || session.state == .blocked { return .blocked }
    switch session.state {
    case .running: return .running
    case .waiting: return .waiting
    default: return (session.exitCode ?? 0) != 0 ? .failed : .done
    }
  }

  var sandbox: String {
    let tier = session.sandboxTier.rawValue
    return sessionText(tier.contains("rw") || tier.contains("egress") ? "rtui_workspace_write" : "rtui_read_only")
  }

  /// Core's branch; absent when Core does not know it, and a folder name is never shown as one.
  var branch: String? { session.branch }

  func matches(_ response: SupaMecAPI.HarnessSession) -> Bool {
    response.sessionId == id && response.runId == run.runId && response.agentSpecId == session.agentSpecId
  }
}

enum NativeAssistantStatus: String {
  case ready = "rtui_ready"
  case running = "rtui_running"
  case waiting = "rtui_idle"
  case blocked = "rtui_blocked"
  case done = "rtui_done"
  case failed = "rtui_failed"
  case offline = "status_offline"

  var symbol: String {
    switch self {
    case .ready: return "checkmark.circle"
    case .running: return "waveform"
    case .waiting: return "clock"
    case .blocked: return "hand.raised.fill"
    case .done: return "checkmark.circle.fill"
    case .failed, .offline: return "exclamationmark.triangle"
    }
  }

  var tint: Color {
    switch self {
    case .ready, .done: return Theme.green
    case .blocked: return DeskColors.warning
    case .failed: return DeskColors.danger
    case .running: return Theme.agent
    case .waiting, .offline: return Theme.muted
    }
  }

  /// The session card's dot (web runtime-ui.js renderSessionListCard): working, done, or neither.
  var dot: Color {
    switch self {
    case .running: return Theme.agent
    case .done: return .green
    default: return .gray
    }
  }

  @MainActor var badge: some View {
    Label {
      Text(sessionText(rawValue))
    } icon: {
      Image(systemName: symbol).foregroundStyle(tint)
    }
      .font(.caption.weight(.medium))
      .padding(.horizontal, 7).padding(.vertical, 3)
      .background(tint.opacity(0.1), in: Capsule())
  }
}

struct NativeAssistantSnapshot {
  let spec: AgentSpec
  let executions: [NativeAssistantExecution]
  let directories: [String]

  init(target: NativeAssistantTarget, specs: [AgentSpec], data: ListHarnessRunsResponse,
       approvals: [HarnessApproval]) throws {
    guard let spec = specs.first(where: { $0.owner == target.owner && $0.specId == target.specID }),
          spec.enabled != false, spec.deletedAt == nil else { throw CoreError.missing }
    self.spec = spec
    let runs = Dictionary(data.runs.filter { $0.owner == target.owner }.map { ($0.runId, $0) },
                          uniquingKeysWith: { first, _ in first })
    let pending = Dictionary(grouping: approvals.filter { $0.owner == target.owner && $0.status == .pending },
                             by: \.sessionId)
    var seen = Set<String>()
    executions = data.sessions.compactMap { session -> NativeAssistantExecution? in
      guard session.agentSpecId == target.specID, session.kind != .chief,
            let run = runs[session.runId], seen.insert(session.sessionId).inserted else { return nil }
      let approval = pending[session.sessionId]?.first { $0.runId == run.runId }
      return NativeAssistantExecution(run: run, session: session, approval: approval)
    }.sorted {
      if $0.session.updatedAt == $1.session.updatedAt { return $0.id < $1.id }
      return $0.session.updatedAt > $1.session.updatedAt
    }
    var paths = Set<String>()
    directories = ([spec.defaultCwd].compactMap { $0 } + executions.map(\.session.cwd))
      .filter { !$0.isEmpty && paths.insert($0).inserted }
  }

  var blocked: [NativeAssistantExecution] { executions.filter { $0.status == .blocked } }
  var others: [NativeAssistantExecution] { executions.filter { $0.status != .blocked } }

  /// web runtime-ui.js runtimeVisualState.
  func status(available: Bool) -> NativeAssistantStatus {
    if !available { return .offline }
    if !blocked.isEmpty { return .blocked }
    if executions.contains(where: { $0.status == .running }) { return .running }
    return .ready
  }
}

enum NativeAssistantIssue: Error {
  case taskMissing, changed, unconfirmed

  static func describe(_ error: Error) -> String {
    switch error {
    case NativeAssistantIssue.taskMissing: return sessionText("mac_assistant_taskMissing")
    case NativeAssistantIssue.changed: return sessionText("mac_assistant_conflict")
    case NativeAssistantIssue.unconfirmed: return sessionText("mac_assistant_unconfirmed")
    case CoreError.forbidden, CoreError.missingToken: return sessionText("mac_assistant_forbidden")
    case CoreError.missing, CoreError.identityChanged: return sessionText("session_missing")
    case CoreError.server(_, let message, _): return sessionText("mac_assistant_failed", ["message": message])
    case CoreError.badStatus(let status): return sessionText("mac_assistant_http", ["status": String(status)])
    case CoreError.unavailable: return sessionText("session_connection_error", ["msg": ""])
    default: return sessionText("mac_assistant_loadFailed")
    }
  }
}

@MainActor
struct NativeAssistantNotice: View {
  let message: String
  var retryLabel: String = sessionText("tree_retry")
  var retry: (() -> Void)? = nil

  var body: some View {
    HStack(spacing: 10) {
      Image(systemName: "exclamationmark.triangle.fill").foregroundStyle(.orange).accessibilityHidden(true)
      Text(message).textSelection(.enabled).fixedSize(horizontal: false, vertical: true)
        .frame(maxWidth: .infinity, alignment: .leading)
      if let retry { Button(retryLabel, action: retry) }
    }
    .font(.callout)
    .padding(10)
    .background(Color.orange.opacity(0.1), in: RoundedRectangle(cornerRadius: 9))
  }
}
