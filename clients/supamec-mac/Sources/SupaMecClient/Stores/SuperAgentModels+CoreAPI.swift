import Foundation

// MARK: - Living KB, Policy Dials, Policy Simulator, MCP & Window Capture Models

public struct DreamRun: Codable, Equatable, Identifiable, Sendable {
  public var id: String { dreamId }
  public let dreamId: String
  public var owner: String?
  public var triggerKind: String
  public var branchName: String?
  public var baseSha: String?
  public var headSha: String?
  public var status: String
  public var pagesUpdated: Int
  public var diffSummary: String
  public var filesChanged: [String]
  public var evalScoreBefore: Double?
  public var evalScoreAfter: Double?
  public var regressionSamplePath: String?
  public var createdAt: Int64?
  public var revertedAt: Int64?

  public init(
    dreamId: String,
    owner: String? = nil,
    triggerKind: String = "manual",
    branchName: String? = nil,
    baseSha: String? = nil,
    headSha: String? = nil,
    status: String = "committed",
    pagesUpdated: Int = 0,
    diffSummary: String = "",
    filesChanged: [String] = [],
    evalScoreBefore: Double? = nil,
    evalScoreAfter: Double? = nil,
    regressionSamplePath: String? = nil,
    createdAt: Int64? = nil,
    revertedAt: Int64? = nil
  ) {
    self.dreamId = dreamId
    self.owner = owner
    self.triggerKind = triggerKind
    self.branchName = branchName
    self.baseSha = baseSha
    self.headSha = headSha
    self.status = status
    self.pagesUpdated = pagesUpdated
    self.diffSummary = diffSummary
    self.filesChanged = filesChanged
    self.evalScoreBefore = evalScoreBefore
    self.evalScoreAfter = evalScoreAfter
    self.regressionSamplePath = regressionSamplePath
    self.createdAt = createdAt
    self.revertedAt = revertedAt
  }

  public init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: FlexibleCodingKey.self)
    self.dreamId = c.decodeString("dreamId", "dream_id", "id")
    self.owner = c.decodeOptionalString("owner")
    self.triggerKind = c.decodeString("triggerKind", "trigger_kind", default: "manual")
    self.branchName = c.decodeOptionalString("branchName", "branch_name")
    self.baseSha = c.decodeOptionalString("baseSha", "base_sha")
    self.headSha = c.decodeOptionalString("headSha", "head_sha")
    self.status = c.decodeString("status", default: "committed")
    self.pagesUpdated = c.decodeInt("pagesUpdated", "pages_updated", default: 0)
    self.diffSummary = c.decodeString("diffSummary", "diff_summary")
    self.filesChanged = c.decodeStringArray("filesChanged", "files_changed")
    self.evalScoreBefore = c.decodeOptionalDouble("evalScoreBefore", "eval_score_before")
    self.evalScoreAfter = c.decodeOptionalDouble("evalScoreAfter", "eval_score_after")
    self.regressionSamplePath = c.decodeOptionalString("regressionSamplePath", "regression_sample_path")
    self.createdAt = c.decodeOptionalInt64("createdAt", "created_at")
    self.revertedAt = c.decodeOptionalInt64("revertedAt", "reverted_at")
  }
}

public struct DreamBriefSummary: Codable, Equatable, Identifiable, Sendable {
  public var id: String { dreamId }
  public let dreamId: String
  public var pagesUpdated: Int
  public var summaryText: String
  public var status: String
  public var diffSummary: String
  public var createdAt: Int64?

  public init(
    dreamId: String,
    pagesUpdated: Int,
    summaryText: String,
    status: String = "committed",
    diffSummary: String = "",
    createdAt: Int64? = nil
  ) {
    self.dreamId = dreamId
    self.pagesUpdated = pagesUpdated
    self.summaryText = summaryText
    self.status = status
    self.diffSummary = diffSummary
    self.createdAt = createdAt
  }
}

public struct PolicyDialChosenString: Codable, Equatable, Sendable {
  public var value: String
  public var source: String
  public var revision: Int
  public init(value: String, source: String, revision: Int) {
    self.value = value
    self.source = source
    self.revision = revision
  }
}

public struct PolicyDialChosenBool: Codable, Equatable, Sendable {
  public var value: Bool
  public var source: String
  public var revision: Int
  public init(value: Bool, source: String, revision: Int) {
    self.value = value
    self.source = source
    self.revision = revision
  }
}

public struct PolicyDialChosenInt: Codable, Equatable, Sendable {
  public var value: Int
  public var source: String
  public var revision: Int
  public init(value: Int, source: String, revision: Int) {
    self.value = value
    self.source = source
    self.revision = revision
  }

  public var displayLabel: String {
    switch value {
    case 0: return "静默 (0)"
    case 1: return "直达确认 (1)"
    case 2: return "主动拟稿 (2)"
    case 3: return "有证据可答 (3)"
    case 4: return "主动预调研 (4)"
    default: return "\(value)"
    }
  }
}

public struct PolicyDialResolved: Equatable, Sendable {
  public var sendMode: PolicyDialChosenString
  public var initiative: PolicyDialChosenInt
  public var allowAuto60s: PolicyDialChosenBool
  public init(
    sendMode: PolicyDialChosenString,
    initiative: PolicyDialChosenInt,
    allowAuto60s: PolicyDialChosenBool
  ) {
    self.sendMode = sendMode
    self.initiative = initiative
    self.allowAuto60s = allowAuto60s
  }
}

public struct LoadedPackInfo: Codable, Equatable, Identifiable, Sendable {
  public let id: String
  public let name: String
  public let label: String
  public let channelPrefix: String?
  public var version: String
  public var descriptionText: String
  public var enabled: Bool
  public var toolCount: Int
  public var presetCount: Int

  public init(
    id: String,
    name: String,
    label: String,
    channelPrefix: String? = nil,
    version: String = "1.0.0",
    descriptionText: String = "",
    enabled: Bool = true,
    toolCount: Int = 0,
    presetCount: Int = 0
  ) {
    self.id = id
    self.name = name
    self.label = label
    self.channelPrefix = channelPrefix
    self.version = version
    self.descriptionText = descriptionText
    self.enabled = enabled
    self.toolCount = toolCount
    self.presetCount = presetCount
  }

  public init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: FlexibleCodingKey.self)
    let decodedId = c.decodeString("id")
    let decodedName = c.decodeString("displayName", "name", default: decodedId)
    self.id = decodedId
    self.name = decodedName
    self.label = c.decodeString("label", "displayName", "name", default: decodedName)
    self.channelPrefix = c.decodeOptionalString("channelPrefix", "channel_prefix")
    self.version = c.decodeString("version", default: "1.0.0")
    self.descriptionText = c.decodeString("description", "descriptionText", default: "")
    self.enabled = c.decodeBool("enabled", default: true)
    self.toolCount = c.decodeInt("toolCount", "tool_count", default: 0)
    self.presetCount = c.decodeInt("presetCount", "preset_count", default: 0)
  }
}

public struct DynamicPluginEntry: Codable, Equatable, Identifiable, Sendable {
  public let id: String
  public let name: String
  public let version: String
  public let kind: String
  public var enabled: Bool
  public var loaded: Bool
  public let trust: String
  public let permissions: [String]
  public let mcpServerId: String?

  public init(
    id: String,
    name: String,
    version: String = "1.0.0",
    kind: String = "plugin",
    enabled: Bool = true,
    loaded: Bool = true,
    trust: String = "untrusted",
    permissions: [String] = [],
    mcpServerId: String? = nil
  ) {
    self.id = id
    self.name = name
    self.version = version
    self.kind = kind
    self.enabled = enabled
    self.loaded = loaded
    self.trust = trust
    self.permissions = permissions
    self.mcpServerId = mcpServerId
  }

  public init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: FlexibleCodingKey.self)
    let pid = c.decodeString("id")
    self.id = pid
    self.name = c.decodeString("name", "displayName", default: pid)
    self.version = c.decodeString("version", default: "1.0.0")
    self.kind = c.decodeString("kind", default: "plugin")
    self.enabled = c.decodeBool("enabled", default: true)
    self.loaded = c.decodeBool("loaded", default: false)
    self.trust = c.decodeString("trust", default: "untrusted")
    self.permissions = c.decodeStringArray("permissions")
    self.mcpServerId = c.decodeOptionalString("mcpServerId", "mcp_server_id")
  }
}

public struct PolicyDialRow: Equatable, Identifiable, Sendable {
  public var id: String { "\(scopeKey):\(field)" }
  public var scopeKey: String
  public var field: String
  public var valueDescription: String
  public var revision: Int
  public var updatedAt: Int64?
}

public struct HarnessDiffFile: Codable, Equatable, Identifiable, Sendable {
  public var id: String { path }
  public let path: String
  public let status: String
  public let additions: Int
  public let deletions: Int
  public let oldPath: String?

  public init(path: String, status: String, additions: Int, deletions: Int, oldPath: String? = nil) {
    self.path = path
    self.status = status
    self.additions = additions
    self.deletions = deletions
    self.oldPath = oldPath
  }
}

public struct HarnessDiffResponse: Equatable, Sendable {
  public let sessionId: String
  public let runId: String
  public let worktreePath: String
  public let branch: String?
  public let baseSha: String
  public let headSha: String
  public let diffIdentity: String
  public let files: [HarnessDiffFile]
  public let unifiedDiff: String

  public init(
    sessionId: String,
    runId: String,
    worktreePath: String,
    branch: String? = nil,
    baseSha: String = "",
    headSha: String = "",
    diffIdentity: String = "",
    files: [HarnessDiffFile] = [],
    unifiedDiff: String = ""
  ) {
    self.sessionId = sessionId
    self.runId = runId
    self.worktreePath = worktreePath
    self.branch = branch
    self.baseSha = baseSha
    self.headSha = headSha
    self.diffIdentity = diffIdentity
    self.files = files
    self.unifiedDiff = unifiedDiff
  }
}

public struct HarnessDiffNote: Equatable, Identifiable, Sendable {
  public var id: String { noteId }
  public let noteId: String
  public let sessionId: String
  public let worktreeId: String?
  public let diffIdentity: String?
  public let filePath: String
  public let startLine: Int
  public let endLine: Int
  public let body: String
  public let status: String
  public let createdAt: Int64?
  public let sentAt: Int64?
}

public struct HarnessLiveEvent: Equatable, Identifiable, Sendable {
  public let id: String
  public let event: String
  public let runId: String?
  public let sessionId: String?
  public let summary: String
  public let receivedAt: Date
}

public struct HarnessTranscriptToolCall: Equatable, Identifiable, Sendable {
  public let id: String
  public let name: String
  public let argumentsSummary: String?
}

public struct HarnessTranscriptItem: Equatable, Identifiable, Sendable {
  public let id: String
  public let seq: Int
  public let role: String
  public let content: String
  public let toolCalls: [HarnessTranscriptToolCall]
  public let toolCallId: String?
  public let toolName: String?
  public let isError: Bool
  public let createdAt: Int64?
}

public enum HarnessApprovalDecision: String, CaseIterable, Codable, Sendable {
  case approveOnce = "approve_once"
  case alwaysAllowRule = "always_allow_rule"
  case deny = "deny"

  public var label: String {
    switch self {
    case .approveOnce: return "单次允许"
    case .alwaysAllowRule: return "始终允许规则"
    case .deny: return "拒绝"
    }
  }
}

public struct HarnessApprovalEvent: Equatable, Identifiable, Sendable {
  public let id: String
  public var approvalId: String { id }
  public let runId: String
  public let sessionId: String?
  public let toolName: String
  public let reason: String
  public let argsSummary: String?
  public let scopeKey: String?
  public let status: String
  public let receivedAt: Date

  public init(
    id: String,
    runId: String,
    sessionId: String?,
    toolName: String,
    reason: String,
    argsSummary: String? = nil,
    scopeKey: String? = nil,
    status: String = "pending",
    receivedAt: Date = Date()
  ) {
    self.id = id
    self.runId = runId
    self.sessionId = sessionId
    self.toolName = toolName
    self.reason = reason
    self.argsSummary = argsSummary
    self.scopeKey = scopeKey
    self.status = status
    self.receivedAt = receivedAt
  }
}

public struct McpServerEntry: Codable, Equatable, Identifiable, Sendable {
  public let id: String
  public var transport: String
  public var enabled: Bool
  public var connected: Bool
  public var managed: Bool
  public var toolCount: Int
  public var sensitivityCeiling: String
  public var replay: String
  public var requiresApproval: Bool
  public var command: String?
  public var args: [String]
  public var cwd: String?
  public var url: String?
  public var hasBearerToken: Bool
  public var sandbox: String?
  public var readOnly: Bool
  public var allowNetwork: Bool

  public init(
    id: String,
    transport: String = "stdio",
    enabled: Bool = true,
    connected: Bool = false,
    managed: Bool = false,
    toolCount: Int = 0,
    sensitivityCeiling: String = "normal",
    replay: String = "unsafe",
    requiresApproval: Bool = true,
    command: String? = nil,
    args: [String] = [],
    cwd: String? = nil,
    url: String? = nil,
    hasBearerToken: Bool = false,
    sandbox: String? = nil,
    readOnly: Bool = true,
    allowNetwork: Bool = false
  ) {
    self.id = id
    self.transport = transport
    self.enabled = enabled
    self.connected = connected
    self.managed = managed
    self.toolCount = toolCount
    self.sensitivityCeiling = sensitivityCeiling
    self.replay = replay
    self.requiresApproval = requiresApproval
    self.command = command
    self.args = args
    self.cwd = cwd
    self.url = url
    self.hasBearerToken = hasBearerToken
    self.sandbox = sandbox
    self.readOnly = readOnly
    self.allowNetwork = allowNetwork
  }

  public init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: FlexibleCodingKey.self)
    self.id = c.decodeString("id", "serverId", "server_id", "name")
    self.transport = c.decodeString("transport", default: "stdio")
    self.enabled = c.decodeBool("enabled", default: true)
    self.connected = c.decodeBool("connected", default: false)
    self.managed = c.decodeBool("managed", default: false)
    self.toolCount = c.decodeInt("toolCount", "tool_count", default: 0)
    self.sensitivityCeiling = c.decodeString("sensitivityCeiling", "sensitivity_ceiling", default: "normal")
    self.replay = c.decodeString("replay", default: "unsafe")
    self.requiresApproval = c.decodeBool("requiresApproval", "requires_approval", default: true)
    self.command = c.decodeOptionalString("command")
    self.args = c.decodeStringArray("args")
    self.cwd = c.decodeOptionalString("cwd")
    self.url = c.decodeOptionalString("url")
    self.hasBearerToken = c.decodeBool("hasBearerToken", "has_bearer_token", default: false)
    self.sandbox = c.decodeOptionalString("sandbox")
    self.readOnly = c.decodeBool("readOnly", "read_only", default: true)
    self.allowNetwork = c.decodeBool("allowNetwork", "allow_network", default: false)
  }
}

public struct ChiefProactiveTurn: Equatable, Identifiable, Sendable {
  public let id: String
  public let text: String
  public let reason: String?
  public let episodeId: String?
  public let stream: String?
  public let receivedAt: Date

  public init(
    id: String,
    text: String,
    reason: String? = nil,
    episodeId: String? = nil,
    stream: String? = nil,
    receivedAt: Date = Date()
  ) {
    self.id = id
    self.text = text
    self.reason = reason
    self.episodeId = episodeId
    self.stream = stream
    self.receivedAt = receivedAt
  }
}

public struct CoreMemoryItem: Codable, Equatable, Identifiable, Sendable {
  public let id: String
  public let section: String
  public let project: String?
  public let key: String
  public let value: String
  public let reason: String?
  public let origin: String?
  public let revertedAt: Int64?

  public init(
    id: String,
    section: String,
    project: String? = nil,
    key: String,
    value: String,
    reason: String? = nil,
    origin: String? = nil,
    revertedAt: Int64? = nil
  ) {
    self.id = id
    self.section = section
    self.project = project
    self.key = key
    self.value = value
    self.reason = reason
    self.origin = origin
    self.revertedAt = revertedAt
  }
}

public enum LearningProposalKind: String, Codable, CaseIterable, Equatable, Sendable {
  case sendModePromotion = "send_mode_promotion"
  case initiativeDemotion = "initiative_demotion"
  case dreamOwnerLocked = "dream_owner_locked"
  case personMerge = "person_merge"
  case skillPromote = "skill_promote"
  case disclosureRule = "disclosure_rule"
  case unknown

  public init(rawOrUnknown raw: String) {
    self = LearningProposalKind(rawValue: raw) ?? .unknown
  }

  public var displayTitle: String {
    switch self {
    case .sendModePromotion: return "放行自动外发 (auto_60s)"
    case .initiativeDemotion: return "降级主动性 (Initiative)"
    case .dreamOwnerLocked: return "Dream 锁定保护"
    case .personMerge: return "合并联系人实体"
    case .skillPromote: return "升级技能 (Skill)"
    case .disclosureRule: return "披露边界规则"
    case .unknown: return "策略建议"
    }
  }
}

public struct LearningProposal: Codable, Equatable, Identifiable, Sendable {
  public let id: String
  public let kindRaw: String
  public var kind: LearningProposalKind { LearningProposalKind(rawOrUnknown: kindRaw) }
  public var targetKey: String
  public var scopeKey: String
  public var title: String
  public var summary: String
  public var evidence: [String]
  public var status: String
  public var createdAt: Int64?

  public init(
    id: String,
    kindRaw: String,
    targetKey: String = "",
    scopeKey: String = "owner",
    title: String = "",
    summary: String = "",
    evidence: [String] = [],
    status: String = "pending",
    createdAt: Int64? = nil
  ) {
    self.id = id
    self.kindRaw = kindRaw
    self.targetKey = targetKey
    self.scopeKey = scopeKey
    self.title = title
    self.summary = summary
    self.evidence = evidence
    self.status = status
    self.createdAt = createdAt
  }

  private enum CodingKeys: String, CodingKey {
    case id, proposalId, proposal_id, kind, type, targetKey, target_key, scopeKey, scope_key
    case title, summary, reason, description, evidence, status, state, createdAt, created_at
  }

  public init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    self.id = try (c.decodeIfPresent(String.self, forKey: .id)
      ?? c.decodeIfPresent(String.self, forKey: .proposalId)
      ?? c.decodeIfPresent(String.self, forKey: .proposal_id)) ?? UUID().uuidString
    let k = try (c.decodeIfPresent(String.self, forKey: .kind)
      ?? c.decodeIfPresent(String.self, forKey: .type)) ?? "unknown"
    self.kindRaw = k
    self.targetKey = try (c.decodeIfPresent(String.self, forKey: .targetKey)
      ?? c.decodeIfPresent(String.self, forKey: .target_key)) ?? ""
    self.scopeKey = try (c.decodeIfPresent(String.self, forKey: .scopeKey)
      ?? c.decodeIfPresent(String.self, forKey: .scope_key)) ?? "owner"
    let decodedSummary = try (c.decodeIfPresent(String.self, forKey: .summary)
      ?? c.decodeIfPresent(String.self, forKey: .reason)
      ?? c.decodeIfPresent(String.self, forKey: .description)) ?? ""
    self.summary = decodedSummary
    self.title = try c.decodeIfPresent(String.self, forKey: .title)
      ?? LearningProposalKind(rawOrUnknown: k).displayTitle
    self.evidence = try c.decodeIfPresent([String].self, forKey: .evidence) ?? []
    self.status = try (c.decodeIfPresent(String.self, forKey: .status)
      ?? c.decodeIfPresent(String.self, forKey: .state)) ?? "pending"
    self.createdAt = try (c.decodeIfPresent(Int64.self, forKey: .createdAt)
      ?? c.decodeIfPresent(Int64.self, forKey: .created_at))
  }

  public func encode(to encoder: Encoder) throws {
    var c = encoder.container(keyedBy: CodingKeys.self)
    try c.encode(id, forKey: .id)
    try c.encode(kindRaw, forKey: .kind)
    try c.encode(targetKey, forKey: .targetKey)
    try c.encode(scopeKey, forKey: .scopeKey)
    try c.encode(title, forKey: .title)
    try c.encode(summary, forKey: .summary)
    try c.encode(evidence, forKey: .evidence)
    try c.encode(status, forKey: .status)
    try c.encodeIfPresent(createdAt, forKey: .createdAt)
  }
}

public struct PolicySimulateToolResult: Codable, Equatable, Sendable {
  public let mode: String
  public let decision: String
  public let reason: String
  public let matchedRules: [String]
  public let taintRisk: Bool
  public let effectiveSensitivity: String
  public let egressAllowed: Bool

  public init(
    mode: String = "tool",
    decision: String,
    reason: String,
    matchedRules: [String] = [],
    taintRisk: Bool = false,
    effectiveSensitivity: String = "normal",
    egressAllowed: Bool = false
  ) {
    self.mode = mode
    self.decision = decision
    self.reason = reason
    self.matchedRules = matchedRules
    self.taintRisk = taintRisk
    self.effectiveSensitivity = effectiveSensitivity
    self.egressAllowed = egressAllowed
  }
}

public struct PolicySimulateOutboundResult: Codable, Equatable, Sendable {
  public let mode: String
  public let initiativeLevel: Int
  public let configuredSendMode: String
  public let effectiveSendMode: String
  public let sendModePromotionProgress: Double
  public let redlineHits: [String]
  public let loophole5TrustDowngrade: Bool
  public let circuitBreakerRemainingQuota: Int
  public let allowedWithoutApproval: Bool
  public let reason: String

  public init(
    mode: String = "outbound",
    initiativeLevel: Int,
    configuredSendMode: String,
    effectiveSendMode: String,
    sendModePromotionProgress: Double = 0,
    redlineHits: [String] = [],
    loophole5TrustDowngrade: Bool = false,
    circuitBreakerRemainingQuota: Int = 0,
    allowedWithoutApproval: Bool = false,
    reason: String
  ) {
    self.mode = mode
    self.initiativeLevel = initiativeLevel
    self.configuredSendMode = configuredSendMode
    self.effectiveSendMode = effectiveSendMode
    self.sendModePromotionProgress = sendModePromotionProgress
    self.redlineHits = redlineHits
    self.loophole5TrustDowngrade = loophole5TrustDowngrade
    self.circuitBreakerRemainingQuota = circuitBreakerRemainingQuota
    self.allowedWithoutApproval = allowedWithoutApproval
    self.reason = reason
  }
}

public struct WindowCapturePayload: Codable, Equatable, Sendable {
  public let requestId: String
  public let ok: Bool
  public let appName: String?
  public let windowTitle: String?
  public let repoPath: String?
  public let gitBranch: String?
  public let ocrTextSnippet: String?
  public let imageBase64: String?
  public let error: String?

  public init(
    requestId: String,
    ok: Bool,
    appName: String? = nil,
    windowTitle: String? = nil,
    repoPath: String? = nil,
    gitBranch: String? = nil,
    ocrTextSnippet: String? = nil,
    imageBase64: String? = nil,
    error: String? = nil
  ) {
    self.requestId = requestId
    self.ok = ok
    self.appName = appName
    self.windowTitle = windowTitle
    self.repoPath = repoPath
    self.gitBranch = gitBranch
    self.ocrTextSnippet = ocrTextSnippet
    self.imageBase64 = imageBase64
    self.error = error
  }
}
