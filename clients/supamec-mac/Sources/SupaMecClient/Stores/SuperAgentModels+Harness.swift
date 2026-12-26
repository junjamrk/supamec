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
