import Foundation

// MARK: - AgentSpec Models & Policy Helpers

public enum AgentSpecKind: String, Codable, Equatable, Sendable {
  case configured, ephemeral, externalService = "external_service"
  public var label: String {
    switch self {
    case .configured: return "已配置"
    case .ephemeral: return "临时子 Agent"
    case .externalService: return "外部服务 · V2"
    }
  }
}

public enum JSONValue: Codable, Equatable, Sendable {
  case string(String)
  case number(Double)
  case bool(Bool)
  case array([JSONValue])
  case object([String: JSONValue])
  case null

  public init(from decoder: Decoder) throws {
    let container = try decoder.singleValueContainer()
    if container.decodeNil() {
      self = .null
    } else if let b = try? container.decode(Bool.self) {
      self = .bool(b)
    } else if let d = try? container.decode(Double.self) {
      self = .number(d)
    } else if let s = try? container.decode(String.self) {
      self = .string(s)
    } else if let arr = try? container.decode([JSONValue].self) {
      self = .array(arr)
    } else if let obj = try? container.decode([String: JSONValue].self) {
      self = .object(obj)
    } else {
      throw DecodingError.dataCorruptedError(in: container, debugDescription: "Unsupported JSONValue")
    }
  }

  public func encode(to encoder: Encoder) throws {
    var container = encoder.singleValueContainer()
    switch self {
    case .string(let s): try container.encode(s)
    case .number(let d): try container.encode(d)
    case .bool(let b): try container.encode(b)
    case .array(let arr): try container.encode(arr)
    case .object(let obj): try container.encode(obj)
    case .null: try container.encodeNil()
    }
  }

  public var anyValue: Any {
    switch self {
    case .string(let s): return s
    case .number(let d):
      if d.rounded() == d, d >= Double(Int.min), d <= Double(Int.max) { return Int(d) }
      return d
    case .bool(let b): return b
    case .array(let arr): return arr.map(\.anyValue)
    case .object(let obj): return obj.mapValues(\.anyValue)
    case .null: return NSNull()
    }
  }

  public static func fromAny(_ raw: Any?) -> JSONValue {
    guard let raw else { return .null }
    if raw is NSNull { return .null }
    if let b = raw as? Bool { return .bool(b) }
    if let n = raw as? NSNumber {
      if CFGetTypeID(n) == CFBooleanGetTypeID() { return .bool(n.boolValue) }
      return .number(n.doubleValue)
    }
    if let s = raw as? String { return .string(s) }
    if let arr = raw as? [Any] { return .array(arr.map { fromAny($0) }) }
    if let obj = raw as? [String: Any] { return .object(obj.mapValues { fromAny($0) }) }
    return .string(String(describing: raw))
  }
}

public enum AgentEffort: String, Codable, CaseIterable, Equatable, Sendable {
  case low, medium, high, max
}

public enum AgentWorkspaceMode: String, Codable, CaseIterable, Equatable, Sendable {
  case inherit, worktree, microvm, remote
}

public struct AgentSpecBudget: Codable, Equatable, Sendable {
  public var maxTokens: Int?
  public var maxTurns: Int?
  public var timeoutMs: Int?
  public var maxCostUsd: Double?

  public init(
    maxTokens: Int? = nil,
    maxTurns: Int? = nil,
    timeoutMs: Int? = nil,
    maxCostUsd: Double? = nil
  ) {
    self.maxTokens = maxTokens
    self.maxTurns = maxTurns
    self.timeoutMs = timeoutMs
    self.maxCostUsd = maxCostUsd
  }

  private enum CodingKeys: String, CodingKey {
    case maxTokens, max_tokens, tokens
    case maxTurns, max_turns, turns
    case timeoutMs, timeout_ms
    case maxCostUsd, max_cost_usd
  }

  public init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    self.maxTokens = try (c.decodeIfPresent(Int.self, forKey: .maxTokens)
      ?? c.decodeIfPresent(Int.self, forKey: .max_tokens)
      ?? c.decodeIfPresent(Int.self, forKey: .tokens))
    self.maxTurns = try (c.decodeIfPresent(Int.self, forKey: .maxTurns)
      ?? c.decodeIfPresent(Int.self, forKey: .max_turns)
      ?? c.decodeIfPresent(Int.self, forKey: .turns))
    self.timeoutMs = try (c.decodeIfPresent(Int.self, forKey: .timeoutMs)
      ?? c.decodeIfPresent(Int.self, forKey: .timeout_ms))
    self.maxCostUsd = try (c.decodeIfPresent(Double.self, forKey: .maxCostUsd)
      ?? c.decodeIfPresent(Double.self, forKey: .max_cost_usd))
  }

  public func encode(to encoder: Encoder) throws {
    var c = encoder.container(keyedBy: CodingKeys.self)
    try c.encodeIfPresent(maxTokens, forKey: .maxTokens)
    try c.encodeIfPresent(maxTurns, forKey: .maxTurns)
    try c.encodeIfPresent(timeoutMs, forKey: .timeoutMs)
    try c.encodeIfPresent(maxCostUsd, forKey: .maxCostUsd)
  }

  public var jsonDictionary: [String: Any]? {
    var out: [String: Any] = [:]
    if let maxTokens { out["maxTokens"] = maxTokens }
    if let maxTurns { out["maxTurns"] = maxTurns }
    if let timeoutMs { out["timeoutMs"] = timeoutMs }
    if let maxCostUsd { out["maxCostUsd"] = maxCostUsd }
    return out.isEmpty ? nil : out
  }
}

public struct AgentSpecEgress: Codable, Equatable, Sendable {
  public var allowedDomains: [String]
  public var secrets: [String]

  public init(allowedDomains: [String] = [], secrets: [String] = []) {
    self.allowedDomains = allowedDomains.map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty }
    self.secrets = secrets.map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty }
  }

  private enum CodingKeys: String, CodingKey {
    case allowedDomains, allowed_domains, secrets
  }

  public init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    let rawDomains = try (c.decodeIfPresent([String].self, forKey: .allowedDomains)
      ?? c.decodeIfPresent([String].self, forKey: .allowed_domains)) ?? []
    let rawSecrets = try c.decodeIfPresent([String].self, forKey: .secrets) ?? []
    self.allowedDomains = rawDomains.map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty }
    self.secrets = rawSecrets.map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty }
  }

  public func encode(to encoder: Encoder) throws {
    var c = encoder.container(keyedBy: CodingKeys.self)
    try c.encode(allowedDomains, forKey: .allowedDomains)
    try c.encode(secrets, forKey: .secrets)
  }

  public var jsonDictionary: [String: Any] {
    [
      "allowedDomains": allowedDomains.filter { !$0.isEmpty },
      "secrets": secrets.filter { !$0.isEmpty },
    ]
  }
}

public struct SuperAgentSpec: Codable, Equatable, Identifiable, Sendable {
  public let id: String
  public var owner: String?
  public var name: String
  public var avatar: String?
  public var description: String?
  public var kind: AgentSpecKind
  public var summary: String
  public var defaultRuntimeId: String?
  public var iconAsset: String?
  public var enforcement: EnforcementLevel
  public var role: String
  public var model: String
  public var effort: AgentEffort?
  public var egress: AgentSpecEgress?
  public var sandbox: SandboxMode
  public var sandboxTier: String?
  public var maxSensitivity: String
  public var systemPrompt: String
  public var command: String?
  public var args: [String]?
  public var workspaceMode: String
  public var defaultCwd: String?
  public var workspacePermission: String
  public var memoryScope: String
  public var sendMode: String
  public var budget: AgentSpecBudget?
  public var tools: [String]
  public var toolsDeny: [String]
  public var mcpServers: [JSONValue]
  public var skills: [String]
  public var triggers: [JSONValue]
  public var dailyCheckins: Bool
  public var enabled: Bool
  public var contentSha256: String?
  public var sourcePath: String?
  public var deletedAt: Int64?
  public var createdAt: Int64?
  public var updatedAt: Int64?

  public init(
    id: String,
    owner: String? = nil,
    name: String,
    avatar: String? = nil,
    description: String? = nil,
    kind: AgentSpecKind = .configured,
    summary: String = "",
    defaultRuntimeId: String? = nil,
    iconAsset: String? = nil,
    enforcement: EnforcementLevel = .hard,
    role: String = "general",
    model: String = "",
    effort: AgentEffort? = nil,
    egress: AgentSpecEgress? = nil,
    sandbox: SandboxMode = .readOnly,
    sandboxTier: String? = nil,
    maxSensitivity: String = "normal",
    systemPrompt: String = "",
    command: String? = nil,
    args: [String]? = nil,
    workspaceMode: String = "worktree",
    defaultCwd: String? = nil,
    workspacePermission: String = "read_only",
    memoryScope: String = "work",
    sendMode: String = "default",
    budget: AgentSpecBudget? = nil,
    tools: [String] = [],
    toolsDeny: [String] = [],
    mcpServers: [JSONValue] = [],
    skills: [String] = [],
    triggers: [JSONValue] = [],
    dailyCheckins: Bool = false,
    enabled: Bool = true,
    contentSha256: String? = nil,
    sourcePath: String? = nil,
    deletedAt: Int64? = nil,
    createdAt: Int64? = nil,
    updatedAt: Int64? = nil
  ) {
    self.id = id
    self.owner = owner
    self.name = name
    self.avatar = avatar
    self.description = description
    self.kind = kind
    self.summary = summary
    self.defaultRuntimeId = defaultRuntimeId
    self.iconAsset = iconAsset
    self.enforcement = enforcement
    self.role = role
    self.model = model
    self.effort = effort
    self.egress = egress
    self.sandbox = sandbox
    self.sandboxTier = sandboxTier
    self.maxSensitivity = Self.clampedMaxSensitivity(maxSensitivity, forRuntime: defaultRuntimeId)
    self.systemPrompt = systemPrompt
    self.command = command
    self.args = args
    self.workspaceMode = Self.normalizedWorkspaceMode(workspaceMode)
    self.defaultCwd = defaultCwd
    self.workspacePermission = Self.normalizedWorkspacePermission(workspacePermission, sandbox: sandbox)
    self.memoryScope = Self.normalizedMemoryScope(memoryScope, forRuntime: defaultRuntimeId)
    self.sendMode = Self.normalizedSendMode(sendMode)
    self.budget = budget
    self.tools = tools
    self.toolsDeny = toolsDeny
    self.mcpServers = mcpServers
    self.skills = skills
    self.triggers = triggers
    self.dailyCheckins = dailyCheckins
    self.enabled = enabled
    self.contentSha256 = contentSha256
    self.sourcePath = sourcePath
    self.deletedAt = deletedAt
    self.createdAt = createdAt
    self.updatedAt = updatedAt
  }

  private enum CodingKeys: String, CodingKey {
    case id, specId, spec_id, owner, name, avatar, description, kind, summary
    case defaultRuntimeId, runtimeId, runtime_id, iconAsset, enforcement, role, model
    case effort, egress, sandbox, sandboxTier, sandbox_tier, maxSensitivity, max_sensitivity
    case systemPrompt, system_prompt, command, args
    case workspaceMode, workspace_mode, defaultCwd, default_cwd
    case workspacePermission, workspace_permission, memoryScope, memory_scope
    case sendMode, send_mode, budget, tools, toolsDeny, tools_deny
    case mcpServers, mcp_servers, skills, triggers, dailyCheckins, daily_checkins, enabled
    case contentSha256, content_sha256, sourcePath, source_path
    case deletedAt, deleted_at, createdAt, created_at, updatedAt, updated_at
  }

  public init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    self.id = try (c.decodeIfPresent(String.self, forKey: .id)
      ?? c.decodeIfPresent(String.self, forKey: .specId)
      ?? c.decodeIfPresent(String.self, forKey: .spec_id)) ?? ""
    self.owner = try c.decodeIfPresent(String.self, forKey: .owner)
    self.name = try c.decodeIfPresent(String.self, forKey: .name) ?? self.id
    self.avatar = try c.decodeIfPresent(String.self, forKey: .avatar)
    self.description = try c.decodeIfPresent(String.self, forKey: .description)
    self.kind = try c.decodeIfPresent(AgentSpecKind.self, forKey: .kind) ?? .configured
    let runtime = try (c.decodeIfPresent(String.self, forKey: .defaultRuntimeId)
      ?? c.decodeIfPresent(String.self, forKey: .runtimeId)
      ?? c.decodeIfPresent(String.self, forKey: .runtime_id))
    self.defaultRuntimeId = runtime
    self.iconAsset = try c.decodeIfPresent(String.self, forKey: .iconAsset)
    self.enforcement = try c.decodeIfPresent(EnforcementLevel.self, forKey: .enforcement) ?? .hard
    self.role = try c.decodeIfPresent(String.self, forKey: .role) ?? "general"
    self.model = try c.decodeIfPresent(String.self, forKey: .model) ?? ""
    self.effort = try c.decodeIfPresent(AgentEffort.self, forKey: .effort)
    self.egress = try c.decodeIfPresent(AgentSpecEgress.self, forKey: .egress)
    let rawTier = try (c.decodeIfPresent(String.self, forKey: .sandboxTier)
      ?? c.decodeIfPresent(String.self, forKey: .sandbox_tier))
    self.sandboxTier = rawTier
    if let sb = try c.decodeIfPresent(SandboxMode.self, forKey: .sandbox) {
      self.sandbox = sb
    } else if let rawTier {
      self.sandbox = rawTier == "seatbelt_ro" ? .readOnly : .workspaceWrite
    } else {
      self.sandbox = .readOnly
    }
    let rawSens = try (c.decodeIfPresent(String.self, forKey: .maxSensitivity)
      ?? c.decodeIfPresent(String.self, forKey: .max_sensitivity))
    self.maxSensitivity = Self.clampedMaxSensitivity(rawSens, forRuntime: runtime)
    let prompt = try (c.decodeIfPresent(String.self, forKey: .systemPrompt)
      ?? c.decodeIfPresent(String.self, forKey: .system_prompt))
    let decodedSummary = try c.decodeIfPresent(String.self, forKey: .summary)
    self.summary = decodedSummary ?? self.description ?? prompt ?? ""
    self.systemPrompt = prompt ?? self.summary
    self.command = try c.decodeIfPresent(String.self, forKey: .command)
    self.args = try c.decodeIfPresent([String].self, forKey: .args)
    let rawWorkspaceMode = try (c.decodeIfPresent(String.self, forKey: .workspaceMode)
      ?? c.decodeIfPresent(String.self, forKey: .workspace_mode))
    self.workspaceMode = Self.normalizedWorkspaceMode(rawWorkspaceMode)
    self.defaultCwd = try (c.decodeIfPresent(String.self, forKey: .defaultCwd)
      ?? c.decodeIfPresent(String.self, forKey: .default_cwd))
    let rawPerm = try (c.decodeIfPresent(String.self, forKey: .workspacePermission)
      ?? c.decodeIfPresent(String.self, forKey: .workspace_permission))
    self.workspacePermission = Self.normalizedWorkspacePermission(rawPerm, sandbox: self.sandbox)
    let rawMemoryScope = try (c.decodeIfPresent(String.self, forKey: .memoryScope)
      ?? c.decodeIfPresent(String.self, forKey: .memory_scope))
    self.memoryScope = Self.normalizedMemoryScope(rawMemoryScope, forRuntime: runtime)
    let rawSendMode = try (c.decodeIfPresent(String.self, forKey: .sendMode)
      ?? c.decodeIfPresent(String.self, forKey: .send_mode))
    self.sendMode = Self.normalizedSendMode(rawSendMode)
    self.budget = try c.decodeIfPresent(AgentSpecBudget.self, forKey: .budget)
    self.tools = try c.decodeIfPresent([String].self, forKey: .tools) ?? []
    self.toolsDeny = try (c.decodeIfPresent([String].self, forKey: .toolsDeny)
      ?? c.decodeIfPresent([String].self, forKey: .tools_deny)) ?? []
    if let arr = try? (c.decodeIfPresent([JSONValue].self, forKey: .mcpServers)
      ?? c.decodeIfPresent([JSONValue].self, forKey: .mcp_servers)) {
      self.mcpServers = arr
    } else if let dict = try? (c.decodeIfPresent([String: JSONValue].self, forKey: .mcpServers)
      ?? c.decodeIfPresent([String: JSONValue].self, forKey: .mcp_servers)) {
      self.mcpServers = dict.keys.sorted().map { k in
        .object(["name": .string(k), "config": dict[k] ?? .null])
      }
    } else {
      self.mcpServers = []
    }
    self.skills = try c.decodeIfPresent([String].self, forKey: .skills) ?? []
    self.triggers = try c.decodeIfPresent([JSONValue].self, forKey: .triggers) ?? []
    if let b = try? (c.decodeIfPresent(Bool.self, forKey: .dailyCheckins)
      ?? c.decodeIfPresent(Bool.self, forKey: .daily_checkins)) {
      self.dailyCheckins = b
    } else if let n = try? (c.decodeIfPresent(Int.self, forKey: .dailyCheckins)
      ?? c.decodeIfPresent(Int.self, forKey: .daily_checkins)) {
      self.dailyCheckins = n != 0
    } else if let arr = try? (c.decodeIfPresent([JSONValue].self, forKey: .dailyCheckins)
      ?? c.decodeIfPresent([JSONValue].self, forKey: .daily_checkins)) {
      self.dailyCheckins = !arr.isEmpty
    } else {
      self.dailyCheckins = false
    }
    self.enabled = try c.decodeIfPresent(Bool.self, forKey: .enabled) ?? true
    self.contentSha256 = try (c.decodeIfPresent(String.self, forKey: .contentSha256)
      ?? c.decodeIfPresent(String.self, forKey: .content_sha256))
    self.sourcePath = try (c.decodeIfPresent(String.self, forKey: .sourcePath)
      ?? c.decodeIfPresent(String.self, forKey: .source_path))
    self.deletedAt = try (c.decodeIfPresent(Int64.self, forKey: .deletedAt)
      ?? c.decodeIfPresent(Int64.self, forKey: .deleted_at))
    self.createdAt = try (c.decodeIfPresent(Int64.self, forKey: .createdAt)
      ?? c.decodeIfPresent(Int64.self, forKey: .created_at))
    self.updatedAt = try (c.decodeIfPresent(Int64.self, forKey: .updatedAt)
      ?? c.decodeIfPresent(Int64.self, forKey: .updated_at))
  }

  public func encode(to encoder: Encoder) throws {
    var c = encoder.container(keyedBy: CodingKeys.self)
    try c.encode(id, forKey: .id)
    try c.encodeIfPresent(owner, forKey: .owner)
    try c.encode(name, forKey: .name)
    try c.encodeIfPresent(avatar, forKey: .avatar)
    try c.encodeIfPresent(description, forKey: .description)
    try c.encode(kind, forKey: .kind)
    try c.encode(summary, forKey: .summary)
    try c.encodeIfPresent(defaultRuntimeId, forKey: .defaultRuntimeId)
    try c.encodeIfPresent(iconAsset, forKey: .iconAsset)
    try c.encode(enforcement, forKey: .enforcement)
    try c.encode(role, forKey: .role)
    try c.encode(model, forKey: .model)
    try c.encodeIfPresent(effort, forKey: .effort)
    try c.encodeIfPresent(egress, forKey: .egress)
    try c.encode(sandbox, forKey: .sandbox)
    try c.encodeIfPresent(sandboxTier, forKey: .sandboxTier)
    try c.encode(maxSensitivity, forKey: .maxSensitivity)
    try c.encode(systemPrompt, forKey: .systemPrompt)
    try c.encodeIfPresent(command, forKey: .command)
    try c.encodeIfPresent(args, forKey: .args)
    try c.encode(workspaceMode, forKey: .workspaceMode)
    try c.encodeIfPresent(defaultCwd, forKey: .defaultCwd)
    try c.encode(workspacePermission, forKey: .workspacePermission)
    try c.encode(memoryScope, forKey: .memoryScope)
    try c.encode(sendMode, forKey: .sendMode)
    try c.encodeIfPresent(budget, forKey: .budget)
    try c.encode(tools, forKey: .tools)
    try c.encode(toolsDeny, forKey: .toolsDeny)
    try c.encode(mcpServers, forKey: .mcpServers)
    try c.encode(skills, forKey: .skills)
    try c.encode(triggers, forKey: .triggers)
    try c.encode(dailyCheckins, forKey: .dailyCheckins)
    try c.encode(enabled, forKey: .enabled)
    try c.encodeIfPresent(contentSha256, forKey: .contentSha256)
    try c.encodeIfPresent(sourcePath, forKey: .sourcePath)
    try c.encodeIfPresent(deletedAt, forKey: .deletedAt)
    try c.encodeIfPresent(createdAt, forKey: .createdAt)
    try c.encodeIfPresent(updatedAt, forKey: .updatedAt)
  }

  public static func isExternalCliRuntime(_ runtimeId: String?) -> Bool {
    let raw = (runtimeId ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    if raw.isEmpty { return false }
    let canonical = raw.split(separator: ":").last.map(String.init) ?? raw
    return ["codex", "claude", "opencode", "acp", "pty", "microvm"].contains(canonical)
  }

  public static func clampedMaxSensitivity(_ requested: String?, forRuntime runtimeId: String?) -> String {
    if isExternalCliRuntime(runtimeId) {
      return "normal"
    }
    let clean = (requested ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    if clean == "l4" || clean == "unknown" || clean == "normal" {
      return clean
    }
    return "normal"
  }

  public static func normalizedSendMode(_ raw: String?) -> String {
    let clean = (raw ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    switch clean {
    case "strict", "never": return "strict"
    case "default", "confirm": return "default"
    case "auto-60s", "auto_60s": return "auto-60s"
    case "auto-silent", "auto_silent": return "auto-silent"
    default: return "default"
    }
  }

  public static func normalizedWorkspaceMode(_ raw: String?) -> String {
    let clean = (raw ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    if AgentWorkspaceMode(rawValue: clean) != nil {
      return clean
    }
    return "worktree"
  }

  public static func normalizedWorkspacePermission(_ raw: String?, sandbox: SandboxMode) -> String {
    let clean = (raw ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    switch clean {
    case "read_only", "ro", "none": return "read_only"
    case "accept_edits", "rw": return "accept_edits"
    case "auto_review", "ask": return clean
    default: return sandbox == .readOnly ? "read_only" : "accept_edits"
    }
  }

  public static func normalizedMemoryScope(_ raw: String?, forRuntime runtimeId: String? = nil) -> String {
    let trimmed = (raw ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
    let clean = trimmed.lowercased()
    let normalized: String
    if clean.isEmpty || clean == "shared" || clean == "work" {
      normalized = "work"
    } else if clean == "isolated" || clean == "none" {
      normalized = "none"
    } else if clean == "owner" || clean == "run" {
      normalized = clean
    } else if clean.hasPrefix("project:"), trimmed.count > "project:".count {
      normalized = trimmed
    } else {
      normalized = "work"
    }
    if normalized == "owner" && isExternalCliRuntime(runtimeId) {
      return "work"
    }
    return normalized
  }

  public static func sandboxTier(for runtimeId: String?, sandbox: SandboxMode) -> String {
    let rt = (runtimeId ?? "").lowercased()
    if rt.contains("opencode") || rt.contains("pty") {
      return "srt"
    }
    if rt.contains("microvm") {
      return "microvm"
    }
    return sandbox == .readOnly ? "seatbelt_ro" : "seatbelt_rw"
  }

  public var sandboxTierString: String {
    if let sandboxTier, !sandboxTier.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
      return sandboxTier
    }
    return Self.sandboxTier(for: defaultRuntimeId, sandbox: sandbox)
  }
}
