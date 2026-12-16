import Foundation

// MARK: - Dynamic Harness Models & Flexible Coding Helpers

public enum HarnessRunState: String, Codable, CaseIterable, Equatable, Sendable {
  case running, waiting, blocked, stopped
}

public enum HarnessSessionState: String, Codable, CaseIterable, Equatable, Sendable {
  case queued, running, waiting, blocked, completed, failed, killed, stopped

  public var isTerminal: Bool {
    switch self {
    case .completed, .failed, .killed, .stopped: return true
    case .queued, .running, .waiting, .blocked: return false
    }
  }

  public var isActive: Bool {
    !isTerminal
  }
}

struct FlexibleCodingKey: CodingKey {
  var stringValue: String
  var intValue: Int? { nil }
  init?(stringValue: String) { self.stringValue = stringValue }
  init?(intValue: Int) { nil }
}

extension KeyedDecodingContainer where Key == FlexibleCodingKey {
  func decodeString(_ keys: String..., default fallback: String = "") -> String {
    for k in keys {
      if let key = FlexibleCodingKey(stringValue: k),
         let v = try? decodeIfPresent(String.self, forKey: key) {
        return v
      }
    }
    return fallback
  }

  func decodeOptionalString(_ keys: String...) -> String? {
    for k in keys {
      if let key = FlexibleCodingKey(stringValue: k),
         let v = try? decodeIfPresent(String.self, forKey: key) {
        return v
      }
    }
    return nil
  }

  func decodeInt(_ keys: String..., default fallback: Int = 0) -> Int {
    for k in keys {
      if let key = FlexibleCodingKey(stringValue: k),
         let v = try? decodeIfPresent(Int.self, forKey: key) {
        return v
      }
    }
    return fallback
  }

  func decodeOptionalInt(_ keys: String...) -> Int? {
    for k in keys {
      if let key = FlexibleCodingKey(stringValue: k),
         let v = try? decodeIfPresent(Int.self, forKey: key) {
        return v
      }
    }
    return nil
  }

  func decodeInt64(_ keys: String..., default fallback: Int64 = 0) -> Int64 {
    for k in keys {
      if let key = FlexibleCodingKey(stringValue: k),
         let v = try? decodeIfPresent(Int64.self, forKey: key) {
        return v
      }
    }
    return fallback
  }

  func decodeOptionalInt64(_ keys: String...) -> Int64? {
    for k in keys {
      if let key = FlexibleCodingKey(stringValue: k),
         let v = try? decodeIfPresent(Int64.self, forKey: key) {
        return v
      }
    }
    return nil
  }

  func decodeOptionalDouble(_ keys: String...) -> Double? {
    for k in keys {
      if let key = FlexibleCodingKey(stringValue: k),
         let v = try? decodeIfPresent(Double.self, forKey: key) {
        return v
      }
    }
    return nil
  }

  func decodeBool(_ keys: String..., default fallback: Bool = false) -> Bool {
    for k in keys {
      if let key = FlexibleCodingKey(stringValue: k) {
        if let v = try? decodeIfPresent(Bool.self, forKey: key) { return v }
        if let n = try? decodeIfPresent(Int.self, forKey: key) { return n != 0 }
      }
    }
    return fallback
  }

  func decodeStringArray(_ keys: String...) -> [String] {
    for k in keys {
      if let key = FlexibleCodingKey(stringValue: k),
         let v = try? decodeIfPresent([String].self, forKey: key) {
        return v
      }
    }
    return []
  }
}

public struct HarnessRun: Codable, Equatable, Identifiable, Sendable {
  public var id: String { runId }
  public let runId: String
  public var owner: String
  public var title: String
  public var goal: String
  public var state: HarnessRunState
  public var originStream: String?
  public var originRef: String?
  public var maxDepth: Int
  public var maxChildren: Int
  public var outboxFrozen: Bool
  public var blockedReason: String?
  public var budgetTokens: Int
  public var usedTokens: Int
  public var createdAt: Int64
  public var updatedAt: Int64
  public var stoppedAt: Int64?

  public init(
    runId: String,
    owner: String = "owner",
    title: String = "",
    goal: String = "",
    state: HarnessRunState = .running,
    originStream: String? = nil,
    originRef: String? = nil,
    maxDepth: Int = 2,
    maxChildren: Int = 6,
    outboxFrozen: Bool = false,
    blockedReason: String? = nil,
    budgetTokens: Int = 100_000,
    usedTokens: Int = 0,
    createdAt: Int64 = 0,
    updatedAt: Int64 = 0,
    stoppedAt: Int64? = nil
  ) {
    self.runId = runId
    self.owner = owner
    self.title = title
    self.goal = goal
    self.state = state
    self.originStream = originStream
    self.originRef = originRef
    self.maxDepth = maxDepth
    self.maxChildren = maxChildren
    self.outboxFrozen = outboxFrozen
    self.blockedReason = blockedReason
    self.budgetTokens = budgetTokens
    self.usedTokens = usedTokens
    self.createdAt = createdAt
    self.updatedAt = updatedAt
    self.stoppedAt = stoppedAt
  }

  public init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: FlexibleCodingKey.self)
    self.runId = c.decodeString("runId", "run_id", "id")
    self.owner = c.decodeString("owner", default: "owner")
    self.title = c.decodeString("title", default: self.runId)
    self.goal = c.decodeString("goal")
    let stateRaw = c.decodeString("state", default: "running")
    self.state = HarnessRunState(rawValue: stateRaw) ?? .running
    self.originStream = c.decodeOptionalString("originStream", "origin_stream")
    self.originRef = c.decodeOptionalString("originRef", "origin_ref")
    self.maxDepth = c.decodeInt("maxDepth", "max_depth", default: 2)
    self.maxChildren = c.decodeInt("maxChildren", "max_children", default: 6)
    self.outboxFrozen = c.decodeBool("outboxFrozen", "outbox_frozen")
    self.blockedReason = c.decodeOptionalString("blockedReason", "blocked_reason")
    self.budgetTokens = c.decodeInt("budgetTokens", "budget_tokens", default: 100_000)
    self.usedTokens = c.decodeInt("usedTokens", "used_tokens", default: 0)
    self.createdAt = c.decodeInt64("createdAt", "created_at")
    self.updatedAt = c.decodeInt64("updatedAt", "updated_at")
    self.stoppedAt = c.decodeOptionalInt64("stoppedAt", "stopped_at")
  }
}

public struct HarnessSession: Codable, Equatable, Identifiable, Sendable {
  public var id: String { sessionId }
  public let sessionId: String
  public let runId: String
  public var parentSessionId: String?
  public var depth: Int
  public var agentSpecId: String?
  public var runtimeId: String
  public var model: String
  public var providerCeiling: String
  public var role: String
  public var workspaceMode: String
  public var cwd: String
  public var worktreePath: String?
  public var sandboxTier: String
  public var nativeSessionId: String?
  public var bootEpoch: String
  public var pid: Int?
  public var pgid: Int?
  public var taintTags: [String]
  public var maxSensitivity: String
  public var autonomy: String
  public var budgetTokens: Int
  public var usedTokens: Int
  public var state: HarnessSessionState
  public var blockedReason: String?
  public var stopRequestedAt: Int64?
  public var exitCode: Int?
  public var summary: String?
  public var createdAt: Int64
  public var updatedAt: Int64

  public init(
    sessionId: String,
    runId: String,
    parentSessionId: String? = nil,
    depth: Int = 0,
    agentSpecId: String? = nil,
    runtimeId: String = "local:claude",
    model: String = "",
    providerCeiling: String = "normal",
    role: String = "general",
    workspaceMode: String = "inherit",
    cwd: String = ".",
    worktreePath: String? = nil,
    sandboxTier: String = "seatbelt_ro",
    nativeSessionId: String? = nil,
    bootEpoch: String = "",
    pid: Int? = nil,
    pgid: Int? = nil,
    taintTags: [String] = [],
    maxSensitivity: String = "normal",
    autonomy: String = "ask",
    budgetTokens: Int = 0,
    usedTokens: Int = 0,
    state: HarnessSessionState = .running,
    blockedReason: String? = nil,
    stopRequestedAt: Int64? = nil,
    exitCode: Int? = nil,
    summary: String? = nil,
    createdAt: Int64 = 0,
    updatedAt: Int64 = 0
  ) {
    self.sessionId = sessionId
    self.runId = runId
    self.parentSessionId = parentSessionId
    self.depth = depth
    self.agentSpecId = agentSpecId
    self.runtimeId = runtimeId
    self.model = model
    self.providerCeiling = providerCeiling
    self.role = role
    self.workspaceMode = workspaceMode
    self.cwd = cwd
    self.worktreePath = worktreePath
    self.sandboxTier = sandboxTier
    self.nativeSessionId = nativeSessionId
    self.bootEpoch = bootEpoch
    self.pid = pid
    self.pgid = pgid
    self.taintTags = taintTags
    self.maxSensitivity = maxSensitivity
    self.autonomy = autonomy
    self.budgetTokens = budgetTokens
    self.usedTokens = usedTokens
    self.state = state
    self.blockedReason = blockedReason
    self.stopRequestedAt = stopRequestedAt
    self.exitCode = exitCode
    self.summary = summary
    self.createdAt = createdAt
    self.updatedAt = updatedAt
  }

  public init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: FlexibleCodingKey.self)
    self.sessionId = c.decodeString("sessionId", "session_id", "id")
    self.runId = c.decodeString("runId", "run_id")
    self.parentSessionId = c.decodeOptionalString("parentSessionId", "parent_session_id")
    self.depth = c.decodeInt("depth", default: 0)
    self.agentSpecId = c.decodeOptionalString("agentSpecId", "agent_spec_id", "specId")
    self.runtimeId = c.decodeString("runtimeId", "runtime_id", default: "local:claude")
    self.model = c.decodeString("model")
    self.providerCeiling = c.decodeString("providerCeiling", "provider_ceiling", default: "normal")
    self.role = c.decodeString("role", default: "general")
    self.workspaceMode = c.decodeString("workspaceMode", "workspace_mode", default: "inherit")
    self.cwd = c.decodeString("cwd", default: ".")
    self.worktreePath = c.decodeOptionalString("worktreePath", "worktree_path")
    self.sandboxTier = c.decodeString("sandboxTier", "sandbox_tier", default: "seatbelt_ro")
    self.nativeSessionId = c.decodeOptionalString("nativeSessionId", "native_session_id")
    self.bootEpoch = c.decodeString("bootEpoch", "boot_epoch")
    self.pid = c.decodeOptionalInt("pid")
    self.pgid = c.decodeOptionalInt("pgid")
    self.taintTags = c.decodeStringArray("taintTags", "taint_tags")
    self.maxSensitivity = c.decodeString("maxSensitivity", "max_sensitivity", default: "normal")
    self.autonomy = SuperAgentSpec.normalizedAutonomy(c.decodeString("autonomy", "sendMode", "send_mode", default: "ask"))
    self.budgetTokens = c.decodeInt("budgetTokens", "budget_tokens", default: 0)
    self.usedTokens = c.decodeInt("usedTokens", "used_tokens", default: 0)
    let stateRaw = c.decodeString("state", default: "running")
    self.state = HarnessSessionState(rawValue: stateRaw) ?? .running
    self.blockedReason = c.decodeOptionalString("blockedReason", "blocked_reason")
    self.stopRequestedAt = c.decodeOptionalInt64("stopRequestedAt", "stop_requested_at")
    self.exitCode = c.decodeOptionalInt("exitCode", "exit_code")
    self.summary = c.decodeOptionalString("summary")
    self.createdAt = c.decodeInt64("createdAt", "created_at")
    self.updatedAt = c.decodeInt64("updatedAt", "updated_at")
  }
}

public struct HarnessBoardMessage: Codable, Equatable, Identifiable, Sendable {
  public var id: String { msgId }
  public let msgId: String
  public let runId: String
  public var fromSessionId: String
  public var toSessionId: String?
  public var topic: String
  public var body: String
  public var trustTag: String
  public var taintTags: [String]
  public var deliveredAt: Int64?
  public var ackedAt: Int64?
  public var createdAt: Int64

  public init(
    msgId: String,
    runId: String,
    fromSessionId: String,
    toSessionId: String? = nil,
    topic: String = "general",
    body: String = "",
    trustTag: String = "agent_dreamed",
    taintTags: [String] = [],
    deliveredAt: Int64? = nil,
    ackedAt: Int64? = nil,
    createdAt: Int64 = 0
  ) {
    self.msgId = msgId
    self.runId = runId
    self.fromSessionId = fromSessionId
    self.toSessionId = toSessionId
    self.topic = topic
    self.body = body
    self.trustTag = trustTag
    self.taintTags = taintTags
    self.deliveredAt = deliveredAt
    self.ackedAt = ackedAt
    self.createdAt = createdAt
  }

  public init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: FlexibleCodingKey.self)
    self.msgId = c.decodeString("msgId", "msg_id", "id")
    self.runId = c.decodeString("runId", "run_id")
    self.fromSessionId = c.decodeString("fromSessionId", "from_session_id")
    self.toSessionId = c.decodeOptionalString("toSessionId", "to_session_id")
    self.topic = c.decodeString("topic", default: "general")
    self.body = c.decodeString("body")
    self.trustTag = c.decodeString("trustTag", "trust_tag", default: "agent_dreamed")
    self.taintTags = c.decodeStringArray("taintTags", "taint_tags")
    self.deliveredAt = c.decodeOptionalInt64("deliveredAt", "delivered_at")
    self.ackedAt = c.decodeOptionalInt64("ackedAt", "acked_at")
    self.createdAt = c.decodeInt64("createdAt", "created_at")
  }
}

public struct HarnessTask: Codable, Equatable, Identifiable, Sendable {
  public var id: String { taskId }
  public let taskId: String
  public let runId: String
  public var title: String
  public var description: String
  public var requiredRole: String?
  public var dependsOn: [String]
  public var status: String
  public var claimedBySessionId: String?
  public var version: Int
  public var resultSummary: String?
  public var createdAt: Int64
  public var updatedAt: Int64

  public init(
    taskId: String,
    runId: String,
    title: String,
    description: String = "",
    requiredRole: String? = nil,
    dependsOn: [String] = [],
    status: String = "open",
    claimedBySessionId: String? = nil,
    version: Int = 1,
    resultSummary: String? = nil,
    createdAt: Int64 = 0,
    updatedAt: Int64 = 0
  ) {
    self.taskId = taskId
    self.runId = runId
    self.title = title
    self.description = description
    self.requiredRole = requiredRole
    self.dependsOn = dependsOn
    self.status = status
    self.claimedBySessionId = claimedBySessionId
    self.version = version
    self.resultSummary = resultSummary
    self.createdAt = createdAt
    self.updatedAt = updatedAt
  }

  public init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: FlexibleCodingKey.self)
    self.taskId = c.decodeString("taskId", "task_id", "id")
    self.runId = c.decodeString("runId", "run_id")
    self.title = c.decodeString("title")
    self.description = c.decodeString("description")
    self.requiredRole = c.decodeOptionalString("requiredRole", "required_role")
    self.dependsOn = c.decodeStringArray("dependsOn", "depends_on")
    self.status = c.decodeString("status", default: "open")
    self.claimedBySessionId = c.decodeOptionalString("claimedBySessionId", "claimed_by_session_id")
    self.version = c.decodeInt("version", default: 1)
    self.resultSummary = c.decodeOptionalString("resultSummary", "result_summary")
    self.createdAt = c.decodeInt64("createdAt", "created_at")
    self.updatedAt = c.decodeInt64("updatedAt", "updated_at")
  }
}
