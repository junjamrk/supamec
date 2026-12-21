import Foundation
import SupaMecAPI

struct NativeHarnessReview {
  typealias Checkpoint = GetHarnessSessionTranscriptResponse.WorkspaceCheckpoint

  struct Execution: Hashable {
    let session: SupaMecAPI.HarnessSession
    let owner: String
    let title: String
    let runCreatedAt: Int
    let canAllow: Bool

    init(run: SupaMecAPI.HarnessRun, session: SupaMecAPI.HarnessSession) {
      self.session = session
      owner = run.owner
      title = run.title.isEmpty ? session.role : run.title
      runCreatedAt = run.createdAt
      canAllow = !run.outboxFrozen && run.state != .stopped && run.state.undocumentedValue == nil &&
        session.state != .stopped && session.state.undocumentedValue == nil && session.stopRequestedAt == nil
    }

    var child: Bool { session.parentSessionId != nil || session.depth != 0 || session.kind == .helper }
    var workspace: String { session.worktreePath ?? session.cwd }

    func canRestore(_ checkpoint: Checkpoint) -> Bool {
      checkpoint.phase == .ready && UUID(uuidString: checkpoint.id) != nil && !checkpoint.files.isEmpty &&
        session.hasLiveExec == false && [.waiting, .blocked, .stopped].contains(session.state)
    }
  }

  struct Approval: Hashable {
    let item: HarnessApproval
    let execution: Execution

    var canAllow: Bool {
      guard execution.canAllow, item.source.undocumentedValue == nil else { return false }
      if let nativeID = item.nativeSessionId, let current = execution.session.nativeSessionId {
        return nativeID == current
      }
      return true
    }

    var canAlwaysAllow: Bool {
      !execution.child && execution.session.kind?.undocumentedValue == nil &&
        !item.toolName.contains("*") && !item.toolName.contains("?")
    }
  }

  enum Action: Hashable {
    case resolve(Approval, HarnessApprovalResolveRequest)
    case restore(Execution, Checkpoint)
  }

  var approvals: [Approval] = []
  var execution: Execution?
  /// The execution's run, its sessions, transcript and checkpoint; the transcript is nil when it could not be read.
  var run: SupaMecAPI.HarnessRun?
  var sessions: [SupaMecAPI.HarnessSession] = []
  var transcript: [HarnessTranscriptMessage]?
  var checkpoint: Checkpoint?
}

@MainActor
struct NativeHarnessScope {
  enum Target: Hashable {
    case chief(String)
    /// An assistant's page: the approvals its executions wait on.
    case assistant(sessionID: String, specID: String)
    case execution(runID: String, sessionID: String)

    var destination: SessionDestination {
      switch self {
      case .chief(let id), .assistant(let id, _): return .session(id)
      case .execution(_, let id): return .execution(id)
      }
    }
  }

  let context: SessionContext
  let connection: SessionConnection
  let target: Target
  var isSelected: () -> Bool = { true }

  func check(writing: Bool = false) throws {
    try connection.check(context, destination: target.destination, writing: writing)
    guard !context.desk.privacyMasked, !writing || (isSelected() && context.navigation.sheet == nil)
    else { throw CoreError.identityChanged }
    switch target {
    case .chief(let id):
      guard context.navigation.chief?.id == id else { throw CoreError.identityChanged }
    case let .assistant(id, spec):
      guard context.navigation.current?.id == id, context.navigation.current?.specId == spec
      else { throw CoreError.identityChanged }
    case .execution:
      break
    }
  }

  private func pending(runID: String? = nil) async throws -> [HarnessApproval] {
    let items = try await context.client.send(CoreAPI.listHarnessApprovals(runId: runID)).approvals
    try check()
    guard items.allSatisfy({ $0.owner == connection.owner && (runID == nil || $0.runId == runID) &&
      !$0.approvalId.isEmpty && !$0.runId.isEmpty && !$0.sessionId.isEmpty && !$0.toolName.isEmpty }),
      Set(items.map(\.approvalId)).count == items.count else { throw CoreError.identityChanged }
    return items.filter { $0.status == .pending }
  }

  private func run(_ runID: String) async throws -> GetHarnessRunResponse {
    let data = try await context.client.send(CoreAPI.getHarnessRun(runId: runID))
    try check()
    guard data.run.runId == runID, data.run.owner == connection.owner,
          data.sessions.allSatisfy({ $0.runId == runID }),
          Set(data.sessions.map(\.sessionId)).count == data.sessions.count else { throw CoreError.identityChanged }
    return data
  }

  private func transcript(_ sessionID: String) async throws -> GetHarnessSessionTranscriptResponse {
    let data = try await context.client.send(CoreAPI.getHarnessSessionTranscript(sessionId: sessionID))
    try check()
    guard data.sessionId == sessionID, data.transcript.allSatisfy({ $0.sessionId == sessionID }),
          Set(data.transcript.map(\.seq)).count == data.transcript.count,
          data.checkpoints.allSatisfy({ $0.sessionId == sessionID }) else { throw CoreError.identityChanged }
    return data
  }

  func load() async throws -> NativeHarnessReview {
    try check()
    var result = NativeHarnessReview()
    let items: [HarnessApproval]
    var runs: [String: GetHarnessRunResponse] = [:]
    if case let .execution(runID, sessionID) = target {
      let data = try await run(runID)
      guard let session = data.sessions.first(where: { $0.sessionId == sessionID }) else { throw CoreError.missing }
      runs[runID] = data
      result.execution = .init(run: data.run, session: session)
      result.run = data.run
      result.sessions = data.sessions
      items = try await pending(runID: runID).filter { $0.sessionId == sessionID }
      do {
        let read = try await transcript(sessionID)
        result.transcript = read.transcript.sorted { $0.seq < $1.seq }
        result.checkpoint = read.workspaceCheckpoint
      } catch {
        try check()
      }
    } else {
      items = try await pending()
    }
    for item in items {
      if runs[item.runId] == nil { runs[item.runId] = try await run(item.runId) }
      guard let data = runs[item.runId], let session = data.sessions.first(where: { $0.sessionId == item.sessionId })
      else { throw CoreError.missing }
      if case let .assistant(_, spec) = target, session.agentSpecId != spec { continue }
      result.approvals.append(.init(item: item, execution: .init(run: data.run, session: session)))
    }
    return result
  }

  private func recheck(_ execution: NativeHarnessReview.Execution) async throws {
    try check(writing: true)
    let session = execution.session
    if case let .execution(runID, sessionID) = target {
      guard session.runId == runID, session.sessionId == sessionID else { throw CoreError.identityChanged }
    }
    let data = try await run(session.runId)
    guard let current = data.sessions.first(where: { $0.sessionId == session.sessionId }),
          NativeHarnessReview.Execution(run: data.run, session: current) == execution
    else { throw CoreError.identityChanged }
  }

  func perform(_ action: NativeHarnessReview.Action) async throws -> String {
    switch action {
    case .resolve(let approval, let body):
      let item = approval.item
      let session = approval.execution.session
      guard item.runId == session.runId, item.sessionId == session.sessionId,
            item.owner == connection.owner, item.status == .pending, body.decision.undocumentedValue == nil,
            body.decision == .deny || approval.canAllow,
            body.decision != .alwaysAllowRule || approval.canAlwaysAllow else { throw CoreError.forbidden }
      try await recheck(approval.execution)
      guard try await pending(runID: item.runId).contains(item) else { throw CoreError.missing }
      try check(writing: true)
      let result = try await context.client.send(CoreAPI.resolveHarnessApproval(approvalId: item.approvalId, body),
                                                 timeout: 90)
      try check()
      guard result.approvalId == item.approvalId, result.decision.rawValue == body.decision.rawValue,
            result.approved == (body.decision != .deny), result.session.runId == item.runId,
            result.session.sessionId == item.sessionId, result.session.agentSpecId == session.agentSpecId
      else { throw CoreError.badResponse }
      let key: String
      switch body.decision {
      case .approveOnce: key = "rtui_approved_once"
      case .alwaysAllowRule: key = "rtui_always_allowed"
      case .deny: key = "rtui_rejected"
      case .undocumented: throw CoreError.badResponse
      }
      context.store.harness.updateReviewedSession(result.session)
      context.store.harness.pendingApprovals.removeAll { $0.approvalId == item.approvalId }
      context.store.harness.onAudit?(sessionText(key) + " · " + item.approvalId)
      return key
    case .restore(let execution, let reviewed):
      guard case .execution = target, execution.canRestore(reviewed) else { throw CoreError.forbidden }
      let sessionID = execution.session.sessionId
      try await recheck(execution)
      guard try await transcript(sessionID).workspaceCheckpoint == reviewed else { throw CoreError.missing }
      try check(writing: true)
      let body = RollbackHarnessCheckpointBody(checkpointId: reviewed.id)
      let result = try await context.client.send(CoreAPI.rollbackHarnessCheckpoint(sessionId: sessionID, body),
                                                 timeout: 90, serverMessages: true).checkpoint
      try check()
      guard result.id == reviewed.id, result.phase == .reverted, result.startedAt == reviewed.startedAt,
            result.files == reviewed.files else { throw CoreError.badResponse }
      context.store.harness.sessionDiffs[sessionID] = nil
      return "checkpoint_reverted"
    }
  }
}
