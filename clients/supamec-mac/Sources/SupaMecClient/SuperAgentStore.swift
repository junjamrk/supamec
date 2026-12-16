import AppKit
import CoreGraphics
import CryptoKit
import Foundation
import ImageIO
import SwiftUI
import UniformTypeIdentifiers

// MARK: - i18n & Natural Copy Helper

public enum L10n {
  public static var isEnglish: Bool {
    let raw = UserDefaults.standard.string(forKey: "desktop.language") ?? "system"
    let lang = raw == "system" ? (Locale.preferredLanguages.first ?? "zh") : raw
    return !lang.lowercased().hasPrefix("zh")
  }

  public static func text(_ zh: String, _ en: String) -> String {
    isEnglish ? en : zh
  }

  public static func normalizeLegacyChinese(_ raw: String) -> String {
    let pairs: [(String, String)] = [
      ("你的超级老兄 · 幕僚长与任务路由器", "你的 Mec"),
      ("幕僚长与任务路由器", "个人 AI 助手"),
      ("你的随身超级老兄", "你的随身 Mec"),
      ("你的超级老兄", "你的 Mec"),
      ("超级老兄", "Mec"),
      ("老兄", "Mec"),
      ("主动汇报、重点拍板与全局对话统管", "重点汇总、待办处理与随时对话"),
      ("主动汇报与全局统管", "重点汇总与随时对话"),
      ("幕僚台", "待办"),
      ("幕僚编排", "处理建议"),
      ("幕僚长", "Mec"),
      ("幕僚", "Mec"),
      ("每日早晚报 · 活刊", "每日简报 · 归档"),
      ("早晚报自动编排", "每日简报自动整理"),
      ("待我拍板", "待处理"),
      ("待拍板", "待处理"),
      ("拍板", "确认"),
    ]
    var out = raw
    for (old, rep) in pairs where out.contains(old) {
      out = out.replacingOccurrences(of: old, with: rep)
    }
    return out
  }
}

// MARK: - Navigation & Tabs

public struct PendingEpisodeDispatch: Equatable, Identifiable, Sendable {
  public var id: String { "\(runtimeId)::\(episodeId)" }
  public let runtimeId: String
  public let episodeId: String
  public init(runtimeId: String, episodeId: String) {
    self.runtimeId = runtimeId
    self.episodeId = episodeId
  }
}

public enum SuperRoute: Equatable, Sendable {
  case normal
  case me
  case runtime(String)
  case session(String)
}

public enum SuperMeSection: String, CaseIterable, Identifiable, Sendable {
  case pages, routines, skills, connectors, memory
  public var id: String { rawValue }
  public var title: String {
    switch self {
    case .pages: return L10n.text("追踪页与文件", "Pages & Files")
    case .routines: return L10n.text("自动化", "Routines")
    case .skills: return L10n.text("技能与 Agent", "Skills & Agents")
    case .connectors: return L10n.text("连接器", "Connectors")
    case .memory: return L10n.text("偏好记忆", "Memory")
    }
  }
  public var subtitle: String {
    switch self {
    case .pages: return "Pages · Files"
    case .routines: return L10n.text("定时 · 事件 · 过滤", "Schedule · Events · Rules")
    case .skills: return L10n.text("SKILL.md · 模板", "SKILL.md · Specs")
    case .connectors: return L10n.text("三档权限管理", "3-tier access")
    case .memory: return L10n.text("偏好 · .md · 约定", "Preferences · .md")
    }
  }
  public var sfSymbol: String {
    switch self {
    case .pages: return "rectangle.grid.2x2"
    case .routines: return "clock.arrow.2.circlepath"
    case .skills: return "sparkles"
    case .connectors: return "powerplug"
    case .memory: return "book.closed"
    }
  }
}

public enum SuperSettingsTab: String, CaseIterable, Identifiable, Sendable {
  case general, appearance, vault, privacy, about
  public var id: String { rawValue }
  public var label: String {
    switch self {
    case .general: return L10n.text("通用", "General")
    case .appearance: return L10n.text("外观", "Appearance")
    case .vault: return "Vault"
    case .privacy: return L10n.text("隐私与记录", "Privacy & Logs")
    case .about: return L10n.text("关于", "About")
    }
  }
}

public enum SuperProfileTab: String, CaseIterable, Identifiable, Sendable {
  case me, assistant
  public var id: String { rawValue }
  public var label: String { self == .me ? L10n.text("我的资料", "My Profile") : L10n.text("助手形象", "Assistant") }
}

// MARK: - Profile & Identity (Identity.md)

public enum OwnerAvatarKind: String, Codable, Equatable, Sendable {
  case mono, preset, file
}

public enum OwnerAvatarPreset: String, CaseIterable, Codable, Identifiable, Equatable, Sendable {
  case aurora, mint, dusk, slate
  public var id: String { rawValue }
  public var label: String {
    switch self {
    case .aurora: return "达喀尔朱砂"
    case .mint: return "晨雾薄荷"
    case .dusk: return "暮霞赤陶"
    case .slate: return "大西洋蓝"
    }
  }
  public var colors: [Color] {
    switch self {
    case .aurora: return [Color(rgb: 0xe04f33), Color(rgb: 0xeaa825), Color(rgb: 0xf7cb9e)]
    case .mint: return [Color(rgb: 0x0f766e), Color(rgb: 0x14b8a6), Color(rgb: 0x8be0c0)]
    case .dusk: return [Color(rgb: 0xc25142), Color(rgb: 0xe58a66), Color(rgb: 0xf7cb9e)]
    case .slate: return [Color(rgb: 0x264673), Color(rgb: 0x4a6fa5), Color(rgb: 0x98b8e2)]
    }
  }
}

public enum AssistantAvatarKind: String, Codable, Equatable, Sendable {
  case asset, file
}

public struct SuperProfile: Codable, Equatable, Sendable {
  public var name: String
  public var title: String
  public var role: String
  public var rhythm: String
  public var timezone: String
  public var avatarKind: OwnerAvatarKind
  public var avatarText: String
  public var avatarColorHex: String
  public var avatarPreset: OwnerAvatarPreset
  public var avatarFileName: String?
  public var assistantName: String
  public var assistantRole: String
  public var assistantAvatarKind: AssistantAvatarKind
  public var assistantAvatarAsset: String
  public var assistantAvatarFileName: String?
  public var pauseMemory: Bool
  public var lastOrganizedAt: Date

  public static let defaultSwatches: [(hex: String, name: String)] = [
    ("#0f766e", "雷达青绿"),
    ("#e04f33", "达喀尔朱砂"),
    ("#18181b", "炭墨黑"),
    ("#c86442", "赤陶暖红"),
    ("#264673", "大西洋蓝"),
    ("#eaa825", "萨瓦纳赭金"),
  ]

  public static let assistantAssets: [(id: String, name: String)] = [
    ("supamec", "SupaMec"),
    ("hermes", "SupaMec 徽章"),
    ("codex", "Codex"),
    ("claude", "Claude"),
    ("manus", "Manus"),
    ("chatgpt", "Spark"),
  ]

  public static func initial(now: Date = Date()) -> SuperProfile {
    SuperProfile(
      name: "我",
      title: "我的 Super Agent",
      role: "技术负责人 · 研发平台",
      rhythm: "09:30 - 12:00",
      timezone: "Asia/Shanghai (UTC+8)",
      avatarKind: .mono,
      avatarText: "我",
      avatarColorHex: "#17634e",
      avatarPreset: .aurora,
      avatarFileName: nil,
      assistantName: "Mec",
      assistantRole: "你的 Mec",
      assistantAvatarKind: .asset,
      assistantAvatarAsset: "supamec",
      assistantAvatarFileName: nil,
      pauseMemory: false,
      lastOrganizedAt: now.addingTimeInterval(-8 * 3600)
    )
  }

  public func renderIdentityMarkdown() -> String {
    let avDesc: String
    switch avatarKind {
    case .file: avDesc = "自定义上传头像 (\(avatarFileName ?? "avatar-owner.jpg"))"
    case .preset: avDesc = "渐变预设 (\(avatarPreset.rawValue))"
    case .mono: avDesc = "单字头像「\(avatarText)」(\(avatarColorHex))"
    }
    let paDesc = assistantAvatarKind == .file
      ? "自定义上传头像 (\(assistantAvatarFileName ?? "avatar-assistant.jpg"))"
      : "内置形象 (\(assistantAvatarAsset))"
    return [
      "# Identity.md",
      "",
      "- 称呼: \(name)（\(role)）",
      "- 空间标题: \(title)",
      "- 个人头像: \(avDesc)",
      "- 助手名称: \(assistantName)（\(assistantRole)）",
      "- 助手头像: \(paDesc)",
      "- 时区: \(timezone)",
      "- 深度工作时段: \(rhythm)",
      "- 简报窗口: 08:30 早报 / 19:00 晚报",
      "",
    ].joined(separator: "\n")
  }
}

// MARK: - Q2 Opus-Consensus Execution Domain (Runtime = Host × CLI, Session + Turn + Artifact)

public enum CliPreset: String, Codable, CaseIterable, Equatable, Sendable {
  case codex, claude, opencode, custom
  public var defaultName: String {
    switch self {
    case .codex: return "Codex"
    case .claude: return "Claude"
    case .opencode: return "OpenCode"
    case .custom: return "CLI"
    }
  }
  public var hasHoverSprite: Bool { self == .codex || self == .claude }
  public var isPixelSprite: Bool { self == .claude }
  public var frameCount: Int { self == .claude ? 16 : 14 }
  public var fps: Double { self == .claude ? 8.0 : 12.0 }
}

public enum RuntimeAuthState: String, Codable, Equatable, Sendable {
  case ok
  case loginRequired = "login_required"
  case offline
}

public enum RuntimeChannel: String, Codable, Equatable, Sendable {
  case acp, native, pty
}

public enum EnforcementLevel: String, Codable, Equatable, Sendable {
  case hard, approval, prompt
  public var tooltip: String {
    switch self {
    case .hard: return "hard · 沙箱硬隔离"
    case .approval: return "approval · 审批拦截"
    case .prompt: return "prompt · 提示约束"
    }
  }
}

public struct RuntimeCapability: Codable, Equatable, Identifiable, Sendable {
  public var id: String { name }
  public let name: String
  public let enforcement: EnforcementLevel
  public let note: String
}

public struct SuperHost: Codable, Equatable, Identifiable, Sendable {
  public let id: String
  public var label: String
  public var shortLabel: String
  public var isLocal: Bool
  public var sshTarget: String?
  public var latencyMs: Int
}

public struct SuperRuntime: Codable, Equatable, Identifiable, Sendable {
  public let id: String
  public let hostId: String
  public let preset: CliPreset
  public var name: String
  public var version: String
  public var binaryPath: String?
  public var detectedOnDisk: Bool
  public var channel: RuntimeChannel
  public var auth: RuntimeAuthState
  public var authHint: String?
  public var hidden: Bool
  public var recentCwds: [String]
  public var capabilities: [RuntimeCapability]
}

public enum SandboxMode: String, Codable, CaseIterable, Equatable, Sendable {
  case readOnly = "read_only"
  case workspaceWrite = "workspace_write"
  public var label: String { self == .readOnly ? "只读沙箱" : "工作区可写" }
}

public enum SessionStatus: String, Codable, Equatable, Sendable {
  case working, blocked, idle, done, lost
}

public enum SessionLinkState: String, Codable, Equatable, Sendable {
  case attached, detached
}

public enum SessionOrigin: String, Codable, Equatable, Sendable {
  case userDock = "user_dock"
  case router
  case agent // ephemeral child: only allows once | reject!
}

public enum PermissionDecision: String, Codable, Equatable, Sendable {
  case once, session, reject
}

public struct KnowledgeSnapshotRef: Codable, Equatable, Identifiable, Sendable {
  public var id: String
  public var rev: Int
  public var hours: Double?
}

public struct SuperArtifact: Codable, Equatable, Identifiable, Sendable {
  public let id: String
  public let turnId: String
  public let kind: String // "diff" | "draft" | "test_report" | "file"
  public let title: String
  public let summary: String
  public let sha256: String
  public let uri: String
  public let createdAt: Date
}

public struct SuperPermissionRequest: Codable, Equatable, Identifiable, Sendable {
  public let id: String
  public let sessionId: String
  public let turnId: String
  public let tool: String
  public let command: String
  public let cwd: String
  public let network: Bool
  public let summary: String
  public let options: [PermissionDecision]
  public var decision: PermissionDecision?
  public var downstreamSent: String? // ALWAYS "allow_once" or "deny" — NEVER "allow_always"!
  public var autoAnsweredByHubCache: Bool
  public var note: String?
  public var decidedAt: Date?
}

public struct TurnStep: Codable, Equatable, Identifiable, Sendable {
  public let id: String
  public let at: Date
  public let ok: Bool
  public let text: String
}

public struct SuperTurn: Codable, Equatable, Identifiable, Sendable {
  public let id: String
  public let sessionId: String
  public let seq: Int
  public let prompt: String
  public var contextRev: Int?
  public var knowledgeSnapshot: [KnowledgeSnapshotRef]
  public var stale: Bool
  public var staleReason: String?
  public var status: String // "running" | "blocked" | "completed" | "interrupted"
  public var enforcement: EnforcementLevel
  public var steps: [TurnStep]
  public var response: String?
  public var permission: SuperPermissionRequest?
  public var artifacts: [SuperArtifact]
  public let startedAt: Date
  public var finishedAt: Date?
}

public struct DiffLine: Codable, Equatable, Identifiable, Sendable {
  public let id: String
  public let kind: String // "hdr" | "ctx" | "add" | "del"
  public let oldNo: Int?
  public let newNo: Int?
  public let text: String
}

public struct DiffComment: Codable, Equatable, Identifiable, Sendable {
  public let id: String
  public let lineId: String
  public let text: String
  public let at: Date
}

public struct PtyLogLine: Codable, Equatable, Identifiable, Sendable {
  public let id: String
  public let at: Date
  public let kind: String // "sys" | "in" | "out" | "warn" | "ok"
  public let text: String
}

public struct WorktreeInfo: Codable, Equatable, Sendable {
  public let branch: String
  public let path: String
}

public struct SuperSession: Codable, Equatable, Identifiable, Sendable {
  public let id: String
  public var title: String
  public let runtimeId: String
  public var specId: String?
  public var episodeId: String?
  public var episodeTitle: String?
  public var parentSessionId: String?
  public let cwd: String
  public var worktree: WorktreeInfo?
  public let nativeSessionId: String
  public var status: SessionStatus
  public var link: SessionLinkState
  public var ptyAttachable: Bool
  public var ptyNeedsOtp: Bool
  public let origin: SessionOrigin
  public var sandbox: SandboxMode
  public var isLiveMode: Bool
  public var diffAdded: Int
  public var diffRemoved: Int
  public var diffLines: [DiffLine]
  public var diffComments: [DiffComment]
  public var hubApprovalCache: [String]
  public var turns: [SuperTurn]
  public var ptyLog: [PtyLogLine]
  public let createdAt: Date
  public var updatedAt: Date
}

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
  case inherit, worktree, isolated, readonly, none
}

public struct AgentSpecBudget: Codable, Equatable, Sendable {
  public var tokens: Int?
  public var turns: Int?
  public var timeoutMs: Int?

  public init(tokens: Int? = nil, turns: Int? = nil, timeoutMs: Int? = nil) {
    self.tokens = tokens
    self.turns = turns
    self.timeoutMs = timeoutMs
  }

  private enum CodingKeys: String, CodingKey {
    case tokens, turns, timeoutMs, timeout_ms
  }

  public init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    self.tokens = try c.decodeIfPresent(Int.self, forKey: .tokens)
    self.turns = try c.decodeIfPresent(Int.self, forKey: .turns)
    self.timeoutMs = try (c.decodeIfPresent(Int.self, forKey: .timeoutMs)
      ?? c.decodeIfPresent(Int.self, forKey: .timeout_ms))
  }

  public func encode(to encoder: Encoder) throws {
    var c = encoder.container(keyedBy: CodingKeys.self)
    try c.encodeIfPresent(tokens, forKey: .tokens)
    try c.encodeIfPresent(turns, forKey: .turns)
    try c.encodeIfPresent(timeoutMs, forKey: .timeoutMs)
  }

  public var jsonDictionary: [String: Any]? {
    var out: [String: Any] = [:]
    if let tokens { out["tokens"] = tokens }
    if let turns { out["turns"] = turns }
    if let timeoutMs { out["timeoutMs"] = timeoutMs }
    return out.isEmpty ? nil : out
  }
}

public struct AgentSpecEgress: Codable, Equatable, Sendable {
  public var mode: String
  public var allowHosts: [String]?

  public init(mode: String = "inherit", allowHosts: [String]? = nil) {
    self.mode = mode
    self.allowHosts = allowHosts
  }

  private enum CodingKeys: String, CodingKey {
    case mode, allowHosts, allow_hosts
  }

  public init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    self.mode = try c.decodeIfPresent(String.self, forKey: .mode) ?? "inherit"
    self.allowHosts = try (c.decodeIfPresent([String].self, forKey: .allowHosts)
      ?? c.decodeIfPresent([String].self, forKey: .allow_hosts))
  }

  public func encode(to encoder: Encoder) throws {
    var c = encoder.container(keyedBy: CodingKeys.self)
    try c.encode(mode, forKey: .mode)
    try c.encodeIfPresent(allowHosts, forKey: .allowHosts)
  }

  public var jsonDictionary: [String: Any] {
    var out: [String: Any] = ["mode": mode]
    if let allowHosts, !allowHosts.isEmpty {
      out["allowHosts"] = allowHosts
    }
    return out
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
  public var mcpServers: [String: JSONValue]
  public var skills: [String]
  public var triggers: [JSONValue]
  public var dailyCheckins: [JSONValue]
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
    workspacePermission: String = "ro",
    memoryScope: String = "run",
    sendMode: String = "confirm",
    budget: AgentSpecBudget? = nil,
    tools: [String] = [],
    toolsDeny: [String] = [],
    mcpServers: [String: JSONValue] = [:],
    skills: [String] = [],
    triggers: [JSONValue] = [],
    dailyCheckins: [JSONValue] = [],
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
    self.workspaceMode = workspaceMode
    self.defaultCwd = defaultCwd
    self.workspacePermission = workspacePermission
    self.memoryScope = memoryScope
    self.sendMode = sendMode
    self.budget = budget
    self.tools = tools
    self.toolsDeny = toolsDeny
    self.mcpServers = mcpServers
    self.skills = skills
    self.triggers = triggers
    self.dailyCheckins = dailyCheckins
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
    case mcpServers, mcp_servers, skills, triggers, dailyCheckins, daily_checkins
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
    self.workspaceMode = try (c.decodeIfPresent(String.self, forKey: .workspaceMode)
      ?? c.decodeIfPresent(String.self, forKey: .workspace_mode)) ?? "worktree"
    self.defaultCwd = try (c.decodeIfPresent(String.self, forKey: .defaultCwd)
      ?? c.decodeIfPresent(String.self, forKey: .default_cwd))
    self.workspacePermission = try (c.decodeIfPresent(String.self, forKey: .workspacePermission)
      ?? c.decodeIfPresent(String.self, forKey: .workspace_permission))
      ?? (self.sandbox == .readOnly ? "ro" : "rw")
    self.memoryScope = try (c.decodeIfPresent(String.self, forKey: .memoryScope)
      ?? c.decodeIfPresent(String.self, forKey: .memory_scope)) ?? "run"
    self.sendMode = try (c.decodeIfPresent(String.self, forKey: .sendMode)
      ?? c.decodeIfPresent(String.self, forKey: .send_mode)) ?? "confirm"
    self.budget = try c.decodeIfPresent(AgentSpecBudget.self, forKey: .budget)
    self.tools = try c.decodeIfPresent([String].self, forKey: .tools) ?? []
    self.toolsDeny = try (c.decodeIfPresent([String].self, forKey: .toolsDeny)
      ?? c.decodeIfPresent([String].self, forKey: .tools_deny)) ?? []
    self.mcpServers = try (c.decodeIfPresent([String: JSONValue].self, forKey: .mcpServers)
      ?? c.decodeIfPresent([String: JSONValue].self, forKey: .mcp_servers)) ?? [:]
    self.skills = try c.decodeIfPresent([String].self, forKey: .skills) ?? []
    self.triggers = try c.decodeIfPresent([JSONValue].self, forKey: .triggers) ?? []
    self.dailyCheckins = try (c.decodeIfPresent([JSONValue].self, forKey: .dailyCheckins)
      ?? c.decodeIfPresent([JSONValue].self, forKey: .daily_checkins)) ?? []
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
    if clean == "sensitive" || clean == "l4" {
      return clean
    }
    return "normal"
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

public struct HubAuditEntry: Codable, Equatable, Identifiable, Sendable {
  public let id: String
  public let at: Date
  public let text: String
}

// MARK: - 2026 Dynamic Harness & Living KB Core Models

public enum HarnessRunState: String, Codable, CaseIterable, Equatable, Sendable {
  case running, waiting, blocked, stopped
}

private struct FlexibleCodingKey: CodingKey {
  var stringValue: String
  var intValue: Int? { nil }
  init?(stringValue: String) { self.stringValue = stringValue }
  init?(intValue: Int) { nil }
}

private extension KeyedDecodingContainer where Key == FlexibleCodingKey {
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
  public var sendMode: String
  public var budgetTokens: Int
  public var usedTokens: Int
  public var state: HarnessRunState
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
    sendMode: String = "default",
    budgetTokens: Int = 0,
    usedTokens: Int = 0,
    state: HarnessRunState = .running,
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
    self.sendMode = sendMode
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
    self.sendMode = c.decodeString("sendMode", "send_mode", default: "default")
    self.budgetTokens = c.decodeInt("budgetTokens", "budget_tokens", default: 0)
    self.usedTokens = c.decodeInt("usedTokens", "used_tokens", default: 0)
    let stateRaw = c.decodeString("state", default: "running")
    self.state = HarnessRunState(rawValue: stateRaw) ?? .running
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
    case 3: return "有来源可答 (3)"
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
  public init(id: String, name: String, label: String, channelPrefix: String? = nil) {
    self.id = id
    self.name = name
    self.label = label
    self.channelPrefix = channelPrefix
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

public struct HarnessApprovalEvent: Equatable, Identifiable, Sendable {
  public let id: String
  public let runId: String
  public let sessionId: String?
  public let toolName: String
  public let reason: String
  public let receivedAt: Date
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

// MARK: - Super Agent "我" Assets (Meta Muse + xAI Grok Bot)

public enum LivePageKind: String, Codable, Equatable, Sendable {
  case tracker, briefing, report, custom
  public var accentColors: [Color] {
    switch self {
    case .tracker: return [Color(rgb: 0xe04f33), Color(rgb: 0xeaa825)]
    case .briefing: return [Color(rgb: 0x17634e), Color(rgb: 0x54a88d)]
    case .report: return [Color(rgb: 0xd4892a), Color(rgb: 0xf0b86b)]
    case .custom: return [Color(rgb: 0x3b5f8a), Color(rgb: 0x7da1cf)]
    }
  }
  public var dotColor: Color {
    switch self {
    case .tracker: return Color(rgb: 0xe04f33)
    case .briefing: return Color(rgb: 0x17634e)
    case .report: return Color(rgb: 0xd4892a)
    case .custom: return Color(rgb: 0x3b5f8a)
    }
  }
}

public struct LivePageSection: Codable, Equatable, Identifiable, Sendable {
  public var id: String { heading }
  public var heading: String
  public var bullets: [String]
}

public struct LivePage: Codable, Equatable, Identifiable, Sendable {
  public let id: String
  public var title: String
  public var subtitle: String
  public var kind: LivePageKind
  public var pinned: Bool
  public var autoRefresh: String
  public var updatedAt: Date
  public var summary: String
  public var sections: [LivePageSection]
  public var sourceLabel: String
}

public struct SharedFileEntry: Identifiable, Equatable, Sendable {
  public let id: String
  public let name: String
  public let folder: String
  public let url: URL
  public let sizeBytes: Int64
  public let updatedAt: Date
  public var preview: String
  public var sizeLabel: String {
    if sizeBytes < 1024 { return "\(max(1, sizeBytes)) B" }
    return String(format: "%.1f KB", Double(sizeBytes) / 1024.0)
  }
  public var badgeExt: String {
    let ext = url.pathExtension.uppercased()
    return ext.isEmpty ? "FILE" : String(ext.prefix(4))
  }
}

public enum RoutineTriggerKind: String, Codable, Equatable, Sendable {
  case schedule, event
}

public struct RoutineDryRun: Codable, Equatable, Sendable {
  public var scanned: Int
  public var matched: Int
  public var examples: [String]
}

public struct RoutineRunLog: Codable, Equatable, Identifiable, Sendable {
  public let id: String
  public let at: Date
  public let durationMs: Int
  public let status: String
  public let summary: String
}

public struct SuperRoutine: Codable, Equatable, Identifiable, Sendable {
  public let id: String
  public var name: String
  public var triggerKind: RoutineTriggerKind
  public var triggerLabel: String
  public var runtimeId: String
  public var enabled: Bool
  public var description: String
  public var instruction: String
  public var dryRunSample: RoutineDryRun
  public var runs: [RoutineRunLog]
}

public struct SuperSkill: Codable, Equatable, Identifiable, Sendable {
  public let id: String
  public var command: String
  public var name: String
  public var summary: String
  public var enabled: Bool
  public var usageCount: Int
  public var source: String
  public var fileName: String
  public var markdown: String
}

public enum ConnectorLevel: String, Codable, CaseIterable, Equatable, Sendable {
  case off, read, interact
  public var rank: Int {
    switch self {
    case .off: return 0
    case .read: return 1
    case .interact: return 2
    }
  }
  public var label: String {
    switch self {
    case .off: return "关闭"
    case .read: return "只读"
    case .interact: return "可交互"
    }
  }
}

public struct SuperConnector: Codable, Equatable, Identifiable, Sendable {
  public let id: String
  public var name: String
  public var category: String
  public var desc: String
  public var level: ConnectorLevel
  public let maxLevel: ConnectorLevel
  public var lockReason: String?
  public var statusText: String
  public var accountHint: String
  public var glyph: String
  public var tintHex: String
}

public enum MemorySectionKind: String, Codable, CaseIterable, Identifiable, Equatable, Sendable {
  case rhythm, focus, style
  public var id: String { rawValue }
  public var heading: String {
    switch self {
    case .rhythm: return "身份与工作节奏"
    case .focus: return "当前重心"
    case .style: return "沟通与表达偏好"
    }
  }
}

public struct MemorySentence: Codable, Equatable, Identifiable, Sendable {
  public let id: String
  public var section: MemorySectionKind
  public var text: String
  public var source: String
  public var updatedAt: Date
}

public enum VaultSecretKind: String, Codable, CaseIterable, Identifiable, Equatable, Sendable {
  case token, ssh, sso, session
  public var id: String { rawValue }
  public var label: String {
    switch self {
    case .token: return "Token"
    case .ssh: return "SSH"
    case .sso: return "SSO"
    case .session: return "Session"
    }
  }
}

public struct VaultSecret: Codable, Equatable, Identifiable, Sendable {
  public let id: String
  public var name: String
  public var kind: VaultSecretKind
  public var masked: String
  public var scope: String
  public var lastUsedAt: Date
  public var expiresLabel: String
}

public struct SuperUndoMemory: Equatable {
  public let item: MemorySentence
  public let message: String
}

// MARK: - Helpers

public enum SuperImageHelper {
  public static func color(hex: String, fallback: Color? = nil) -> Color {
    let cleaned = hex.trimmingCharacters(in: .whitespacesAndNewlines).replacingOccurrences(of: "#", with: "")
    guard cleaned.count == 6, let val = Int(cleaned, radix: 16) else { return fallback ?? Color(rgb: 0x17634e) }
    return Color(rgb: val)
  }

  public static func sha256Short(_ value: String, length: Int = 8) -> String {
    let digest = SHA256.hash(data: Data(value.utf8))
    return String(digest.map { String(format: "%02x", $0) }.joined().prefix(length))
  }

  /// Center-crops any supported local image file (PNG/JPEG/WebP/HEIC) to a square retina JPEG.
  public static func cropToSquareJPEG(sourceURL: URL, targetPixels: Int = 160) throws -> Data {
    guard let src = CGImageSourceCreateWithURL(sourceURL as CFURL, nil),
          let cg = CGImageSourceCreateImageAtIndex(src, 0, nil) else {
      throw NSError(domain: "SuperAgent", code: 10, userInfo: [NSLocalizedDescriptionKey: "无法读取或解析所选图片"])
    }
    let side = min(cg.width, cg.height)
    let cropRect = CGRect(
      x: max(0, (cg.width - side) / 2),
      y: max(0, (cg.height - side) / 2),
      width: side,
      height: side
    )
    let cropped = cg.cropping(to: cropRect) ?? cg
    let colorSpace = CGColorSpaceCreateDeviceRGB()
    guard let ctx = CGContext(
      data: nil,
      width: targetPixels,
      height: targetPixels,
      bitsPerComponent: 8,
      bytesPerRow: 0,
      space: colorSpace,
      bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
    ) else {
      throw NSError(domain: "SuperAgent", code: 11, userInfo: [NSLocalizedDescriptionKey: "无法创建裁切画布"])
    }
    ctx.interpolationQuality = .high
    ctx.setFillColor(CGColor(red: 1, green: 1, blue: 1, alpha: 1))
    ctx.fill(CGRect(x: 0, y: 0, width: targetPixels, height: targetPixels))
    ctx.draw(cropped, in: CGRect(x: 0, y: 0, width: targetPixels, height: targetPixels))
    guard let outCG = ctx.makeImage() else {
      throw NSError(domain: "SuperAgent", code: 12, userInfo: [NSLocalizedDescriptionKey: "裁切输出失败"])
    }
    let data = NSMutableData()
    guard let dest = CGImageDestinationCreateWithData(data as CFMutableData, UTType.jpeg.identifier as CFString, 1, nil) else {
      throw NSError(domain: "SuperAgent", code: 13, userInfo: [NSLocalizedDescriptionKey: "JPEG 编码器不可用"])
    }
    let opts = [kCGImageDestinationLossyCompressionQuality: 0.88] as CFDictionary
    CGImageDestinationAddImage(dest, outCG, opts)
    guard CGImageDestinationFinalize(dest) else {
      throw NSError(domain: "SuperAgent", code: 14, userInfo: [NSLocalizedDescriptionKey: "写入裁切图片失败"])
    }
    return data as Data
  }

  public static func relativeTime(_ date: Date, now: Date = Date()) -> String {
    let diff = max(0, now.timeIntervalSince(date))
    let mins = Int(diff / 60)
    if mins < 1 { return "刚刚" }
    if mins < 60 { return "\(mins) 分钟前" }
    let hrs = mins / 60
    if hrs < 24 { return "\(hrs) 小时前" }
    return "\(hrs / 24) 天前"
  }
}

// MARK: - SuperAgentStore (Disk-Backed under ~/.superagent/)

@MainActor
public final class SuperAgentStore: ObservableObject {
  public let rootURL: URL
  public let vaultStorage: any SecretVaultStorage
  public let demoMode: Bool
  private let fm = FileManager.default
  private var avatarCache: [String: NSImage] = [:]
  private var runningProcesses: [String: Process] = [:]
  private var toastTask: Task<Void, Never>?
  private var undoMemoryTask: Task<Void, Never>?
  private var harnessStreamTask: Task<Void, Never>?

  public nonisolated static func isDemoLaunch() -> Bool {
    CommandLine.arguments.contains("--demo")
  }

  // Navigation & overlays
  @Published public var route: SuperRoute = .normal
  @Published public var lastNonMeRoute: SuperRoute = .normal
  @Published public var meSection: SuperMeSection = .pages
  @Published public var selectedPageId: String? = nil
  @Published public var dockCollapsed: Bool = false {
    didSet { UserDefaults.standard.set(dockCollapsed, forKey: "desktop.dockCollapsed") }
  }
  @Published public var settingsOpen: Bool = false
  @Published public var settingsTab: SuperSettingsTab = .general
  @Published public var profileOpen: Bool = false
  @Published public var profileTab: SuperProfileTab = .me
  @Published public var addCliOpen: Bool = false
  @Published public var pendingDispatch: PendingEpisodeDispatch? = nil
  @Published public var createPageRequested: Bool = false
  @Published public var toastMessage: String? = nil
  @Published public var pendingMemoryUndo: SuperUndoMemory? = nil
  @Published public var avatarVersion: Int = 0
  @Published public var flashSentenceId: String? = nil

  // Super Agent Assets
  @Published public var profile: SuperProfile
  @Published public var pages: [LivePage] = []
  @Published public var sharedFiles: [SharedFileEntry] = []
  @Published public var routines: [SuperRoutine] = []
  @Published public var skills: [SuperSkill] = []
  @Published public var connectors: [SuperConnector] = []
  @Published public var memorySentences: [MemorySentence] = []
  @Published public var identityMarkdown: String = ""
  @Published public var soulMarkdown: String = ""
  @Published public var memoryMarkdown: String = ""
  @Published public var vault: [VaultSecret] = []

  // Q2 Runtime / Session / Turn / Spec / Audit
  @Published public var hosts: [SuperHost] = []
  @Published public var runtimes: [SuperRuntime] = []
  @Published public var sessions: [SuperSession] = []
  @Published public var permissions: [SuperPermissionRequest] = []
  @Published public var specs: [SuperAgentSpec] = []
  @Published public var hubAuditLog: [HubAuditEntry] = []

  // Dynamic Harness & Living KB Core State
  @Published public var harnessRuns: [HarnessRun] = []
  @Published public var harnessSessions: [HarnessSession] = []
  @Published public var harnessBoardMessages: [HarnessBoardMessage] = []
  @Published public var harnessTasks: [HarnessTask] = []
  @Published public var dreamRuns: [DreamRun] = []
  @Published public var latestDreamBrief: DreamBriefSummary? = nil
  @Published public var dreamDiffs: [String: String] = [:]
  @Published public var policyDials: PolicyDialResolved? = nil
  @Published public var policyDialRows: [PolicyDialRow] = []
  @Published public var policyDialScopeKey: String = "owner"
  @Published public var sessionDiffs: [String: HarnessDiffResponse] = [:]
  @Published public var sessionDiffNotes: [String: [HarnessDiffNote]] = [:]
  @Published public var sessionTranscripts: [String: String] = [:]
  @Published public var sessionTranscriptItems: [String: [HarnessTranscriptItem]] = [:]
  @Published public var sessionStreamingBuffers: [String: String] = [:]
  @Published public var sessionReasoningBuffers: [String: String] = [:]
  @Published public var pendingApprovals: [HarnessApprovalEvent] = []
  @Published public var proposals: [LearningProposal] = []
  @Published public var harnessLiveEvents: [HarnessLiveEvent] = []
  @Published public var lastHarnessEventId: String? = nil
  @Published public var coreStatusOfflineReason: String? = nil
  @Published public var activePacks: [LoadedPackInfo] = []
  @Published public var ownerSensitivityL4: Bool = {
    if UserDefaults.standard.object(forKey: "superagent.ownerSensitivityL4") == nil { return true }
    return UserDefaults.standard.bool(forKey: "superagent.ownerSensitivityL4")
  }() {
    didSet { UserDefaults.standard.set(ownerSensitivityL4, forKey: "superagent.ownerSensitivityL4") }
  }
  @Published public var coreBaseURL: URL? = nil
  @Published public var bearerToken: String? = nil
  private var apiSession: URLSession
  private var specSyncTailTasks: [String: (id: UUID, task: Task<Bool, Never>)] = [:]

  public static func defaultRootURL() -> URL {
    FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent(".superagent", isDirectory: true)
  }

  public init(
    rootDirectory: URL? = nil,
    autoProbe: Bool = true,
    vaultStorage: (any SecretVaultStorage)? = nil,
    coreBaseURL: URL? = nil,
    bearerToken: String? = nil,
    urlSessionConfiguration: URLSessionConfiguration = .ephemeral,
    demoMode: Bool = SuperAgentStore.isDemoLaunch()
  ) {
    let resolvedRoot = rootDirectory ?? Self.defaultRootURL()
    self.rootURL = resolvedRoot
    self.demoMode = demoMode
    if let vaultStorage {
      self.vaultStorage = vaultStorage
    } else if resolvedRoot.standardizedFileURL == Self.defaultRootURL().standardizedFileURL {
      self.vaultStorage = KeychainVaultStorage()
    } else {
      self.vaultStorage = InMemoryVaultStorage()
    }
    let cfg = Self.sanitizedSessionConfiguration(urlSessionConfiguration)
    self.apiSession = URLSession(configuration: cfg, delegate: LocalCoreDelegate(), delegateQueue: nil)
    self.profile = SuperProfile.initial()
    self.dockCollapsed = UserDefaults.standard.bool(forKey: "desktop.dockCollapsed")
    bootstrapFromDiskOrSeed()
    if coreBaseURL != nil || bearerToken != nil {
      configureCoreAPI(baseURL: coreBaseURL, bearerToken: bearerToken, urlSessionConfiguration: nil)
    }
    if autoProbe {
      Task { [weak self] in await self?.probeLocalCLIs() }
    }
  }

  private static func sanitizedSessionConfiguration(_ base: URLSessionConfiguration) -> URLSessionConfiguration {
    let cfg = (base.copy() as? URLSessionConfiguration) ?? .ephemeral
    cfg.httpShouldSetCookies = false
    cfg.httpCookieStorage = nil
    cfg.urlCredentialStorage = nil
    cfg.urlCache = nil
    cfg.connectionProxyDictionary = [:]
    cfg.timeoutIntervalForRequest = 15
    return cfg
  }

  public static func validatedLoopbackURL(_ input: URL?) -> URL? {
    guard let input,
          var comps = URLComponents(url: input, resolvingAgainstBaseURL: false),
          ["http", "https"].contains(comps.scheme?.lowercased() ?? ""),
          ["127.0.0.1", "[::1]", "::1", "localhost"].contains(comps.host?.lowercased() ?? ""),
          comps.user == nil, comps.password == nil, comps.query == nil, comps.fragment == nil,
          comps.path.isEmpty || comps.path == "/",
          comps.port.map({ (1...65535).contains($0) }) ?? true else {
      return nil
    }
    if comps.host?.lowercased() == "localhost" { comps.host = "127.0.0.1" }
    return comps.url
  }

  public func configureCoreAPI(
    baseURL: URL?,
    bearerToken: String?,
    urlSessionConfiguration: URLSessionConfiguration? = nil
  ) {
    if let urlSessionConfiguration {
      apiSession.invalidateAndCancel()
      apiSession = URLSession(
        configuration: Self.sanitizedSessionConfiguration(urlSessionConfiguration),
        delegate: LocalCoreDelegate(),
        delegateQueue: nil
      )
    }
    if let baseURL {
      if let valid = Self.validatedLoopbackURL(baseURL) {
        self.coreBaseURL = valid
      } else {
        self.coreBaseURL = nil
        appendAudit("已拒绝非回环 Core API 地址：\(baseURL.absoluteString)")
      }
    } else {
      self.coreBaseURL = nil
    }
    if let token = bearerToken?.trimmingCharacters(in: .whitespacesAndNewlines),
       !token.isEmpty,
       token.unicodeScalars.allSatisfy({ $0.value > 32 && $0.value < 127 }) {
      self.bearerToken = token
    } else {
      self.bearerToken = nil
    }
  }

  public var isCoreAPIConfigured: Bool {
    coreBaseURL != nil && bearerToken != nil
  }

  // MARK: - Computed Summaries

  public var activeRoutinesCount: Int { routines.filter(\.enabled).count }
  public var activeConnectorsCount: Int { connectors.filter { $0.level != .off }.count }
  public var pinnedPages: [LivePage] { pages.filter(\.pinned) }
  public var totalMarkdownLines: Int {
    let a = identityMarkdown.trimmingCharacters(in: .newlines).components(separatedBy: "\n").count
    let b = soulMarkdown.trimmingCharacters(in: .newlines).components(separatedBy: "\n").count
    let c = memoryMarkdown.trimmingCharacters(in: .newlines).components(separatedBy: "\n").count
    return a + b + c
  }
  public var blockedSessionsCount: Int { sessions.filter { $0.status == .blocked || $0.ptyNeedsOtp }.count }
  public var workingSessionsCount: Int { sessions.filter { $0.status == .working }.count }

  public nonisolated static let dragEpisodePrefix = "supamec-episode:"

  public nonisolated static func parseDraggedEpisodeId(_ raw: String) -> String? {
    let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    guard trimmed.hasPrefix(dragEpisodePrefix) else { return nil }
    let id = String(trimmed.dropFirst(dragEpisodePrefix.count)).trimmingCharacters(in: .whitespacesAndNewlines)
    return id.isEmpty ? nil : id
  }

  public func requestDispatch(runtimeId: String, episodeId: String) {
    guard let rt = runtimes.first(where: { $0.id == runtimeId }) else {
      showToast("未找到目标运行时")
      return
    }
    guard rt.auth == .ok else {
      showToast("\(rt.name) 当前不可用，请先恢复在线或登录状态")
      return
    }
    pendingDispatch = PendingEpisodeDispatch(runtimeId: runtimeId, episodeId: episodeId)
  }

  public func sessions(for runtimeId: String) -> [SuperSession] {
    sessions.filter { $0.runtimeId == runtimeId }
  }

  public func sessions(forEpisodeId episodeId: String, episodeTitle: String? = nil) -> [SuperSession] {
    let tail = episodeTitle?
      .components(separatedBy: "·")
      .last?
      .trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    let matched = sessions.filter { s in
      if s.episodeId == episodeId { return true }
      if s.episodeId == nil, s.origin == .router, !tail.isEmpty, let st = s.episodeTitle {
        return st == episodeTitle || st.contains(tail) || (tail.contains("小林") && st.contains("小林"))
      }
      return false
    }
    func rank(_ s: SuperSession) -> Int {
      if s.status == .blocked || s.ptyNeedsOtp { return 0 }
      if s.status == .working { return 1 }
      if s.status == .done || s.status == .idle { return 2 }
      return 3
    }
    return matched.sorted { a, b in
      let ra = rank(a), rb = rank(b)
      if ra != rb { return ra < rb }
      return a.updatedAt > b.updatedAt
    }
  }

  public func activeCount(for runtimeId: String) -> Int {
    sessions.filter { $0.runtimeId == runtimeId && ($0.status == .working || $0.status == .blocked) }.count
  }

  public func allCliArtifacts() -> [(artifact: SuperArtifact, session: SuperSession, runtime: SuperRuntime?, turnSeq: Int)] {
    var out: [(SuperArtifact, SuperSession, SuperRuntime?, Int)] = []
    for s in sessions {
      let rt = runtimes.first { $0.id == s.runtimeId }
      for t in s.turns {
        for a in t.artifacts {
          out.append((a, s, rt, t.seq))
        }
      }
    }
    return out.sorted { $0.0.createdAt > $1.0.createdAt }
  }

  public func dockEdgeColor() -> Color {
    if blockedSessionsCount > 0 { return Color(rgb: 0xd4892a) }
    if workingSessionsCount > 0 { return Theme.agent }
    return Theme.green.opacity(0.65)
  }

  // MARK: - Toast

  public func showToast(_ text: String) {
    toastTask?.cancel()
    toastMessage = text
    toastTask = Task { @MainActor [weak self] in
      try? await Task.sleep(nanoseconds: 2_600_000_000)
      if !Task.isCancelled, self?.toastMessage == text {
        self?.toastMessage = nil
      }
    }
  }

  // MARK: - Navigation Helpers

  public func toggleMe() {
    if route == .me {
      exitMe()
    } else {
      openMe()
    }
  }

  public func openMe(section: SuperMeSection? = nil, pageId: String? = nil) {
    if route != .me { lastNonMeRoute = route }
    if let section { meSection = section }
    selectedPageId = pageId
    route = .me
  }

  public func exitMe() {
    route = lastNonMeRoute == .me ? .normal : lastNonMeRoute
  }

  public func openRuntime(_ id: String) {
    route = .runtime(id)
  }

  public func openSession(_ id: String) {
    route = .session(id)
  }

  public func openSettings(tab: SuperSettingsTab = .general) {
    settingsTab = tab
    settingsOpen = true
  }

  public func openProfile(tab: SuperProfileTab = .me) {
    profileTab = tab
    profileOpen = true
  }

  // MARK: - Avatar Disk Loading

  public func ownerAvatarImage() -> NSImage? {
    guard profile.avatarKind == .file, let name = profile.avatarFileName else { return nil }
    return loadCachedAvatar(fileName: name)
  }

  public func assistantAvatarImage() -> NSImage? {
    guard profile.assistantAvatarKind == .file, let name = profile.assistantAvatarFileName else { return nil }
    return loadCachedAvatar(fileName: name)
  }

  private func loadCachedAvatar(fileName: String) -> NSImage? {
    let key = "\(fileName)#\(avatarVersion)"
    if let hit = avatarCache[key] { return hit }
    let url = rootURL.appendingPathComponent(fileName)
    guard let img = NSImage(contentsOf: url) else { return nil }
    avatarCache[key] = img
    return img
  }

  // MARK: - Identity Mutations

  public func saveProfile(_ updated: SuperProfile, newOwnerImage: Data? = nil, newAssistantImage: Data? = nil) throws {
    try ensureDirectories()
    var next = updated
    if let data = newOwnerImage {
      let name = "avatar-owner.jpg"
      try data.write(to: rootURL.appendingPathComponent(name), options: .atomic)
      next.avatarKind = .file
      next.avatarFileName = name
    } else if next.avatarKind != .file, let old = next.avatarFileName {
      try? fm.removeItem(at: rootURL.appendingPathComponent(old))
      next.avatarFileName = nil
    }
    if let data = newAssistantImage {
      let name = "avatar-assistant.jpg"
      try data.write(to: rootURL.appendingPathComponent(name), options: .atomic)
      next.assistantAvatarKind = .file
      next.assistantAvatarFileName = name
    } else if next.assistantAvatarKind != .file, let old = next.assistantAvatarFileName {
      try? fm.removeItem(at: rootURL.appendingPathComponent(old))
      next.assistantAvatarFileName = nil
    }
    next.name = next.name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? "我" : String(next.name.trimmingCharacters(in: .whitespacesAndNewlines).prefix(24))
    next.title = next.title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? "我的 Super Agent" : String(next.title.trimmingCharacters(in: .whitespacesAndNewlines).prefix(32))
    let cleanAv = next.avatarText.trimmingCharacters(in: .whitespacesAndNewlines)
    next.avatarText = cleanAv.isEmpty ? String(next.name.prefix(1)) : String(cleanAv.prefix(2))
    next.assistantName = next.assistantName.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? "Mec" : String(next.assistantName.trimmingCharacters(in: .whitespacesAndNewlines).prefix(28))

    profile = next
    avatarCache.removeAll()
    avatarVersion += 1
    identityMarkdown = profile.renderIdentityMarkdown()
    try writeText(identityMarkdown, to: rootURL.appendingPathComponent("Identity.md"))
    persistJSON(profile, file: "profile.json")
    showToast("已更新头像与身份，并同步至 Identity.md")
  }

  public func resetProfileToDefault() {
    let keepPause = profile.pauseMemory
    let keepOrg = profile.lastOrganizedAt
    if let old = profile.avatarFileName { try? fm.removeItem(at: rootURL.appendingPathComponent(old)) }
    if let old = profile.assistantAvatarFileName { try? fm.removeItem(at: rootURL.appendingPathComponent(old)) }
    var fresh = SuperProfile.initial()
    fresh.pauseMemory = keepPause
    fresh.lastOrganizedAt = keepOrg
    profile = fresh
    avatarCache.removeAll()
    avatarVersion += 1
    identityMarkdown = profile.renderIdentityMarkdown()
    try? writeText(identityMarkdown, to: rootURL.appendingPathComponent("Identity.md"))
    persistJSON(profile, file: "profile.json")
    showToast("已恢复默认头像与身份设定")
  }

  // MARK: - Pages & Shared Files

  public func togglePinPage(_ id: String) {
    guard let idx = pages.firstIndex(where: { $0.id == id }) else { return }
    pages[idx].pinned.toggle()
    persistJSON(pages, file: "pages.json")
  }

  public func refreshPage(_ id: String) {
    guard let idx = pages.firstIndex(where: { $0.id == id }) else { return }
    pages[idx].updatedAt = Date()
    persistJSON(pages, file: "pages.json")
    showToast("活页面已同步最新状态")
  }

  @discardableResult
  public func createPage(title: String, prompt: String) -> LivePage? {
    let cleanPrompt = prompt.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !cleanPrompt.isEmpty else { return nil }
    let cleanTitle = title.trimmingCharacters(in: .whitespacesAndNewlines)
    let page = LivePage(
      id: "page_\(UUID().uuidString.prefix(6).lowercased())",
      title: cleanTitle.isEmpty ? String(cleanPrompt.prefix(18)) : String(cleanTitle.prefix(48)),
      subtitle: "由 \(profile.assistantName) 动态生成 · 自动同步",
      kind: .custom,
      pinned: true,
      autoRefresh: "每日 09:00 及相关事项变化时刷新",
      updatedAt: Date(),
      summary: "根据指令「\(cleanPrompt)」装配的持续追踪页。后续变更将直接刷新本页，不再刷屏聊天记录。",
      sections: [
        LivePageSection(heading: "初始追踪要点", bullets: [
          "已关联本机 Core 实时事项与飞书会话记录。",
          "已绑定本机与远端开发机活跃 CLI 产物快照。",
          "可在「自动化」中为本页设置定时或事件刷新频率。",
        ]),
      ],
      sourceLabel: "\(profile.assistantName) · 动态装配"
    )
    pages.insert(page, at: 0)
    persistJSON(pages, file: "pages.json")
    showToast("已生成活页面并钉选到左侧栏")
    return page
  }

  public func deletePage(_ id: String) {
    pages.removeAll { $0.id == id }
    if selectedPageId == id { selectedPageId = nil }
    persistJSON(pages, file: "pages.json")
    showToast("已删除活页面")
  }

  public func createSharedFile(name: String, folder: String, content: String) {
    let safeName = sanitizeFileName(name)
    guard !safeName.isEmpty else { return }
    let safeFolder = sanitizeFileName(folder)
    let base = rootURL.appendingPathComponent("files", isDirectory: true)
    let dir = safeFolder.isEmpty ? base : base.appendingPathComponent(safeFolder, isDirectory: true)
    try? fm.createDirectory(at: dir, withIntermediateDirectories: true)
    let target = dir.appendingPathComponent(safeName)
    let body = content.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? "# \(safeName)\n" : content
    try? writeText(body, to: target)
    reloadSharedFiles()
    showToast("已存入 ~/.superagent/files/\(safeName)")
  }

  public func importSharedFile(from url: URL) {
    let safeName = sanitizeFileName(url.lastPathComponent)
    guard !safeName.isEmpty else { return }
    let dir = rootURL.appendingPathComponent("files", isDirectory: true)
    try? fm.createDirectory(at: dir, withIntermediateDirectories: true)
    let dst = dir.appendingPathComponent(safeName)
    if fm.fileExists(atPath: dst.path) { try? fm.removeItem(at: dst) }
    do {
      try fm.copyItem(at: url, to: dst)
      reloadSharedFiles()
      showToast("已导入 \(safeName) 到共享区")
    } catch {
      showToast("导入失败：\(error.localizedDescription)")
    }
  }

  public func deleteSharedFile(_ id: String) {
    guard let entry = sharedFiles.first(where: { $0.id == id }) else { return }
    try? fm.removeItem(at: entry.url)
    reloadSharedFiles()
    showToast("已删除共享文件 \(entry.name)")
  }

  public func reloadSharedFiles() {
    let base = rootURL.appendingPathComponent("files", isDirectory: true)
    var found: [SharedFileEntry] = []
    if let enumerator = fm.enumerator(at: base, includingPropertiesForKeys: [.isRegularFileKey, .fileSizeKey, .contentModificationDateKey], options: [.skipsHiddenFiles]) {
      for case let fileURL as URL in enumerator {
        let vals = try? fileURL.resourceValues(forKeys: [.isRegularFileKey, .fileSizeKey, .contentModificationDateKey])
        guard vals?.isRegularFile == true else { continue }
        let rel = fileURL.path.replacingOccurrences(of: base.path + "/", with: "")
        let parts = rel.components(separatedBy: "/")
        let folder = parts.count > 1 ? parts[0] : "共享根目录"
        let size = Int64(vals?.fileSize ?? 0)
        let mod = vals?.contentModificationDate ?? Date()
        let textPreview: String
        if size <= 128_000, let raw = try? String(contentsOf: fileURL, encoding: .utf8) {
          textPreview = String(raw.prefix(2000))
        } else {
          textPreview = "（二进制或大文件，可点「在 Finder 中显示」查看）"
        }
        found.append(SharedFileEntry(id: rel, name: fileURL.lastPathComponent, folder: folder, url: fileURL, sizeBytes: size, updatedAt: mod, preview: textPreview))
      }
    }
    sharedFiles = found.sorted { $0.updatedAt > $1.updatedAt }
  }

  // MARK: - Routines (Core /api/routines or --demo)

  public func refreshRoutinesFromCore() async {
    guard isCoreAPIConfigured else { return }
    do {
      let data = try await performCoreRequest(method: "GET", segments: ["api", "routines"])
      if let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] {
        let rawList = (obj["routines"] as? [[String: Any]]) ?? (obj["items"] as? [[String: Any]]) ?? []
        var mapped: [SuperRoutine] = []
        for item in rawList {
          if let itemData = try? JSONSerialization.data(withJSONObject: item),
             let decoded = try? JSONDecoder().decode(SuperRoutine.self, from: itemData) {
            mapped.append(decoded)
            continue
          }
          let id = (item["id"] as? String) ?? (item["routineId"] as? String) ?? (item["routine_id"] as? String) ?? ""
          let name = (item["name"] as? String) ?? (item["title"] as? String) ?? id
          guard !id.isEmpty else { continue }
          let trigRaw = ((item["triggerKind"] as? String) ?? (item["trigger_kind"] as? String) ?? "schedule").lowercased()
          let triggerKind: RoutineTriggerKind = trigRaw == "event" ? .event : .schedule
          let triggerLabel = (item["triggerLabel"] as? String) ?? (item["trigger_label"] as? String) ?? (item["cron"] as? String) ?? "Core Routine"
          let runtimeId = (item["runtimeId"] as? String) ?? (item["runtime_id"] as? String) ?? "local:claude"
          let enabled = (item["enabled"] as? Bool) ?? true
          let desc = (item["description"] as? String) ?? (item["summary"] as? String) ?? ""
          let inst = (item["instruction"] as? String) ?? (item["prompt"] as? String) ?? desc
          mapped.append(SuperRoutine(
            id: id,
            name: name,
            triggerKind: triggerKind,
            triggerLabel: triggerLabel,
            runtimeId: runtimeId,
            enabled: enabled,
            description: desc,
            instruction: inst,
            dryRunSample: RoutineDryRun(scanned: 0, matched: 0, examples: []),
            runs: []
          ))
        }
        routines = mapped
      }
    } catch {
      appendAudit("拉取自动化列表失败：\(error.localizedDescription)")
    }
  }

  public func toggleRoutine(_ id: String) {
    guard let idx = routines.firstIndex(where: { $0.id == id }) else { return }
    let next = !routines[idx].enabled
    routines[idx].enabled = next
    if demoMode {
      persistJSON(routines, file: "routines.json")
      return
    }
    Task { @MainActor [weak self] in
      _ = await self?.toggleRoutineOnCore(id: id, enabled: next)
    }
  }

  @discardableResult
  public func toggleRoutineOnCore(id: String, enabled: Bool) async -> Bool {
    guard isCoreAPIConfigured else {
      showToast("未连接本机 Core，无法同步自动化开关")
      return false
    }
    do {
      _ = try await performCoreRequest(
        method: "PATCH",
        segments: ["api", "routines", id],
        jsonBody: ["enabled": enabled]
      )
      await refreshRoutinesFromCore()
      return true
    } catch {
      appendAudit("切换自动化 \(id) 失败：\(error.localizedDescription)")
      showToast("切换自动化失败：\(error.localizedDescription)")
      return false
    }
  }

  public func runRoutineNow(_ id: String) {
    if demoMode {
      guard let idx = routines.firstIndex(where: { $0.id == id }) else { return }
      let r = routines[idx]
      let log = RoutineRunLog(
        id: "rr_\(UUID().uuidString.prefix(6).lowercased())",
        at: Date(),
        durationMs: 640,
        status: "ok",
        summary: "Demo 试跑完成 · 命中 \(r.dryRunSample.matched) 项（--demo）"
      )
      routines[idx].runs.insert(log, at: 0)
      persistJSON(routines, file: "routines.json")
      showToast("Demo 试跑完成")
      return
    }
    Task { @MainActor [weak self] in
      _ = await self?.runRoutineNowAsync(id)
    }
  }

  @discardableResult
  public func runRoutineNowAsync(_ id: String) async -> Bool {
    guard isCoreAPIConfigured else {
      showToast("Core 未连接，无法触发自动化试跑")
      return false
    }
    do {
      let data = try await performCoreRequest(method: "POST", segments: ["api", "routines", id, "run"], jsonBody: [:])
      if let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
         let idx = routines.firstIndex(where: { $0.id == id }) {
        let logId = (obj["runId"] as? String) ?? "rr_\(UUID().uuidString.prefix(6).lowercased())"
        let summary = (obj["summary"] as? String) ?? "已由 Core 调度执行"
        let duration = (obj["durationMs"] as? Int) ?? 0
        routines[idx].runs.insert(RoutineRunLog(id: logId, at: Date(), durationMs: duration, status: (obj["status"] as? String) ?? "ok", summary: summary), at: 0)
      }
      await refreshRoutinesFromCore()
      appendAudit("已触发 Core 自动化 \(id)")
      showToast("已触发自动化执行")
      return true
    } catch {
      appendAudit("触发自动化 \(id) 失败：\(error.localizedDescription)")
      showToast("触发自动化失败：\(error.localizedDescription)")
      return false
    }
  }

  public func createRoutine(name: String, triggerKind: RoutineTriggerKind, triggerLabel: String, runtimeId: String, instruction: String) {
    let n = name.trimmingCharacters(in: .whitespacesAndNewlines)
    let inst = instruction.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !n.isEmpty, !inst.isEmpty else { return }
    let trig = triggerLabel.trimmingCharacters(in: .whitespacesAndNewlines)
    let resolvedLabel = trig.isEmpty ? (triggerKind == .schedule ? "工作日 09:00" : "事件 · 提及我") : String(trig.prefix(40))
    if demoMode {
      let item = SuperRoutine(
        id: "rt_\(UUID().uuidString.prefix(6).lowercased())",
        name: String(n.prefix(48)),
        triggerKind: triggerKind,
        triggerLabel: resolvedLabel,
        runtimeId: runtimeId,
        enabled: true,
        description: String(inst.prefix(80)),
        instruction: String(inst.prefix(300)),
        dryRunSample: RoutineDryRun(scanned: 0, matched: 0, examples: []),
        runs: []
      )
      routines.insert(item, at: 0)
      persistJSON(routines, file: "routines.json")
      showToast("已创建自动化「\(item.name)」")
      return
    }
    Task { @MainActor [weak self] in
      _ = await self?.createRoutineAsync(
        name: String(n.prefix(48)),
        triggerKind: triggerKind,
        triggerLabel: resolvedLabel,
        runtimeId: runtimeId,
        instruction: String(inst.prefix(300))
      )
    }
  }

  @discardableResult
  public func createRoutineAsync(name: String, triggerKind: RoutineTriggerKind, triggerLabel: String, runtimeId: String, instruction: String) async -> Bool {
    guard isCoreAPIConfigured else {
      showToast("Core 未连接，无法创建自动化")
      return false
    }
    do {
      _ = try await performCoreRequest(
        method: "POST",
        segments: ["api", "routines"],
        jsonBody: [
          "name": name,
          "triggerKind": triggerKind.rawValue,
          "triggerLabel": triggerLabel,
          "runtimeId": runtimeId,
          "instruction": instruction,
          "enabled": true,
        ]
      )
      await refreshRoutinesFromCore()
      appendAudit("已创建 Core 自动化「\(name)」")
      showToast("已创建自动化「\(name)」")
      return true
    } catch {
      appendAudit("创建自动化失败：\(error.localizedDescription)")
      showToast("创建自动化失败：\(error.localizedDescription)")
      return false
    }
  }

  public func deleteRoutine(_ id: String) {
    if demoMode {
      routines.removeAll { $0.id == id }
      persistJSON(routines, file: "routines.json")
      showToast("已删除自动化")
      return
    }
    Task { @MainActor [weak self] in
      _ = await self?.deleteRoutineAsync(id)
    }
  }

  @discardableResult
  public func deleteRoutineAsync(_ id: String) async -> Bool {
    guard isCoreAPIConfigured else {
      showToast("Core 未连接，无法删除自动化")
      return false
    }
    do {
      _ = try await performCoreRequest(method: "DELETE", segments: ["api", "routines", id])
      routines.removeAll { $0.id == id }
      appendAudit("已删除 Core 自动化 \(id)")
      showToast("已删除自动化")
      return true
    } catch {
      appendAudit("删除自动化 \(id) 失败：\(error.localizedDescription)")
      showToast("删除自动化失败：\(error.localizedDescription)")
      return false
    }
  }

  // MARK: - Skills & AgentSpecs (Real ~/.superagent/skills/*.md & agents/*.md)

  public func toggleSkill(_ id: String) {
    guard let idx = skills.firstIndex(where: { $0.id == id }) else { return }
    skills[idx].enabled.toggle()
    persistSkills()
  }

  public func saveSkillMarkdown(_ id: String, markdown: String) {
    guard let idx = skills.firstIndex(where: { $0.id == id }) else { return }
    skills[idx].markdown = markdown
    let dir = rootURL.appendingPathComponent("skills", isDirectory: true)
    try? fm.createDirectory(at: dir, withIntermediateDirectories: true)
    try? writeText(markdown, to: dir.appendingPathComponent(skills[idx].fileName))
    persistSkills()
    showToast("已保存 ~/.superagent/skills/\(skills[idx].fileName)")
  }

  public func createSkill(command: String, name: String, summary: String, source: String = "手动创建 · SKILL.md", markdown: String? = nil) {
    let rawCmd = command.trimmingCharacters(in: .whitespacesAndNewlines).trimmingCharacters(in: CharacterSet(charactersIn: "/"))
    let cleanName = name.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !rawCmd.isEmpty, !cleanName.isEmpty else { return }
    let cmd = "/\(String(rawCmd.prefix(28)))"
    let slug = sanitizeFileName(rawCmd).lowercased()
    let fileName = "\(slug.isEmpty ? "skill" : slug).md"
    let sum = summary.trimmingCharacters(in: .whitespacesAndNewlines)
    let body = markdown ?? "# \(cmd)\n\n## 目标\n\(sum.isEmpty ? cleanName : sum)\n\n## 步骤\n1. 读取上下文与关联事项。\n2. 在隔离环境中只读核验。\n3. 输出结构化结论与下一步建议。\n"
    let sk = SuperSkill(
      id: "sk_\(UUID().uuidString.prefix(6).lowercased())",
      command: cmd,
      name: String(cleanName.prefix(48)),
      summary: sum.isEmpty ? cleanName : String(sum.prefix(120)),
      enabled: true,
      usageCount: 1,
      source: source,
      fileName: fileName,
      markdown: body
    )
    skills.insert(sk, at: 0)
    let dir = rootURL.appendingPathComponent("skills", isDirectory: true)
    try? fm.createDirectory(at: dir, withIntermediateDirectories: true)
    try? writeText(body, to: dir.appendingPathComponent(fileName))
    persistSkills()
    showToast("已沉淀技能 \(cmd)")
  }

  public func deleteSkill(_ id: String) {
    if let hit = skills.first(where: { $0.id == id }) {
      let url = rootURL.appendingPathComponent("skills", isDirectory: true).appendingPathComponent(hit.fileName)
      try? fm.removeItem(at: url)
    }
    skills.removeAll { $0.id == id }
    persistSkills()
    showToast("已删除技能")
  }

  public func promoteSpec(_ specId: String) {
    guard let idx = specs.firstIndex(where: { $0.id == specId }), specs[idx].kind == .ephemeral else { return }
    specs[idx].kind = .configured
    let sp = specs[idx]
    appendAudit("临时子 Agent「\(sp.name)」(\(sp.id)) 已固化为正式 Agent 蓝图（Core 数据库同步）")
    if demoMode {
      persistJSON(specs, file: "specs.json")
    }
    if isCoreAPIConfigured {
      _ = enqueueSpecSync(sp, isUpdate: true)
    }
    showToast("已固化为正式 Agent 蓝图")
  }

  @discardableResult
  public func createSpec(_ spec: SuperAgentSpec) -> Bool {
    guard let normalized = validatedSpec(spec) else {
      showToast("Agent 蓝图校验失败：ID、名称与角色不能为空")
      return false
    }
    guard !specs.contains(where: { $0.id == normalized.id }) else {
      showToast("已存在同 ID 的 Agent 蓝图（\(normalized.id)）")
      return false
    }
    specs.insert(normalized, at: 0)
    if demoMode {
      persistJSON(specs, file: "specs.json")
    }
    appendAudit("新建 Agent 蓝图「\(normalized.name)」(\(normalized.id))")
    if isCoreAPIConfigured {
      _ = enqueueSpecSync(normalized, isUpdate: false)
    }
    showToast("已创建 Agent 蓝图「\(normalized.name)」")
    return true
  }

  @discardableResult
  public func saveSpec(_ spec: SuperAgentSpec) -> Bool {
    guard let normalized = validatedSpec(spec) else {
      showToast("Agent 蓝图校验失败：ID、名称与角色不能为空")
      return false
    }
    let existedBefore = specs.contains(where: { $0.id == normalized.id })
    if let idx = specs.firstIndex(where: { $0.id == normalized.id }) {
      specs[idx] = normalized
      appendAudit("更新 Agent 蓝图「\(normalized.name)」(\(normalized.id))")
    } else {
      specs.insert(normalized, at: 0)
      appendAudit("保存新 Agent 蓝图「\(normalized.name)」(\(normalized.id))")
    }
    if demoMode {
      persistJSON(specs, file: "specs.json")
    }
    if isCoreAPIConfigured {
      _ = enqueueSpecSync(normalized, isUpdate: existedBefore)
    }
    showToast("已保存 Agent 蓝图「\(normalized.name)」")
    return true
  }

  @discardableResult
  public func enqueueSpecSync(_ spec: SuperAgentSpec, runtimeIdOverride: String? = nil, isUpdate: Bool = false) -> Task<Bool, Never> {
    let previous = specSyncTailTasks[spec.id]?.task
    let token = UUID()
    let task = Task { @MainActor [weak self] in
      if let previous {
        _ = await previous.value
      }
      guard let self else { return false }
      let ok = await self.syncSpecToCore(spec, runtimeIdOverride: runtimeIdOverride, isUpdate: isUpdate)
      if self.specSyncTailTasks[spec.id]?.id == token {
        self.specSyncTailTasks.removeValue(forKey: spec.id)
      }
      return ok
    }
    specSyncTailTasks[spec.id] = (id: token, task: task)
    return task
  }

  public func fetchSpecsFromCore() async {
    guard isCoreAPIConfigured else { return }
    do {
      let data = try await performCoreRequest(method: "GET", segments: ["api", "harness", "specs"])
      guard let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
            let arr = obj["specs"] as? [[String: Any]] else { return }
      var decoded: [SuperAgentSpec] = []
      let jsonDecoder = JSONDecoder()
      for item in arr {
        guard let itemData = try? JSONSerialization.data(withJSONObject: item),
              var spec = try? jsonDecoder.decode(SuperAgentSpec.self, from: itemData),
              !spec.id.isEmpty else { continue }
        if spec.summary.isEmpty {
          spec.summary = spec.description ?? (spec.systemPrompt.isEmpty ? "\(spec.name) · \(spec.role)" : String(spec.systemPrompt.prefix(140)))
        }
        spec.enforcement = spec.sandbox == .readOnly ? .hard : .approval
        decoded.append(spec)
      }
      specs = decoded
    } catch {
      appendAudit("拉取 Agent 蓝图失败：\(error.localizedDescription)")
    }
  }

  @discardableResult
  public func syncSpecToCore(_ spec: SuperAgentSpec, runtimeIdOverride: String? = nil, isUpdate: Bool = false) async -> Bool {
    guard isCoreAPIConfigured else { return false }
    let resolvedRuntime = [runtimeIdOverride, spec.defaultRuntimeId, "local:claude"]
      .compactMap { $0?.trimmingCharacters(in: .whitespacesAndNewlines) }
      .first { !$0.isEmpty } ?? "local:claude"
    let resolvedTier = (spec.sandboxTier?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false)
      ? spec.sandboxTier!.trimmingCharacters(in: .whitespacesAndNewlines)
      : SuperAgentSpec.sandboxTier(for: resolvedRuntime, sandbox: spec.sandbox)
    let resolvedSensitivity = SuperAgentSpec.clampedMaxSensitivity(spec.maxSensitivity, forRuntime: resolvedRuntime)
    let resolvedWorkspaceMode = spec.workspaceMode.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
      ? "worktree" : spec.workspaceMode.trimmingCharacters(in: .whitespacesAndNewlines)
    let resolvedWorkspacePerm = spec.workspacePermission.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
      ? (spec.sandbox == .readOnly ? "ro" : "rw") : spec.workspacePermission.trimmingCharacters(in: .whitespacesAndNewlines)
    let resolvedMemoryScope = spec.memoryScope.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
      ? "run" : spec.memoryScope.trimmingCharacters(in: .whitespacesAndNewlines)
    let resolvedSendMode = spec.sendMode.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
      ? "confirm" : spec.sendMode.trimmingCharacters(in: .whitespacesAndNewlines)

    var payload: [String: Any] = [
      "spec_id": spec.id,
      "name": spec.name,
      "role": spec.role,
      "runtime_id": resolvedRuntime,
      "model": spec.model,
      "sandbox_tier": resolvedTier,
      "max_sensitivity": resolvedSensitivity,
      "system_prompt": spec.systemPrompt,
      "workspace_mode": resolvedWorkspaceMode,
      "workspace_permission": resolvedWorkspacePerm,
      "memory_scope": resolvedMemoryScope,
      "send_mode": resolvedSendMode,
      "tools": spec.tools.filter { !$0.isEmpty },
      "tools_deny": spec.toolsDeny.filter { !$0.isEmpty },
      "skills": spec.skills.filter { !$0.isEmpty },
    ]
    if let avatar = spec.avatar?.trimmingCharacters(in: .whitespacesAndNewlines), !avatar.isEmpty {
      payload["avatar"] = avatar
    }
    if let desc = spec.description?.trimmingCharacters(in: .whitespacesAndNewlines), !desc.isEmpty {
      payload["description"] = desc
    } else if !spec.summary.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
      payload["description"] = spec.summary.trimmingCharacters(in: .whitespacesAndNewlines)
    }
    if let effort = spec.effort {
      payload["effort"] = effort.rawValue
    }
    if let egress = spec.egress {
      payload["egress"] = egress.jsonDictionary
    }
    if let command = spec.command?.trimmingCharacters(in: .whitespacesAndNewlines), !command.isEmpty {
      payload["command"] = command
    }
    if let args = spec.args {
      payload["args"] = args
    }
    if let defaultCwd = spec.defaultCwd?.trimmingCharacters(in: .whitespacesAndNewlines), !defaultCwd.isEmpty {
      payload["default_cwd"] = defaultCwd
    }
    if let budgetDict = spec.budget?.jsonDictionary {
      payload["budget"] = budgetDict
    }
    if !spec.mcpServers.isEmpty {
      payload["mcp_servers"] = spec.mcpServers.mapValues(\.anyValue)
    }
    if !spec.triggers.isEmpty {
      payload["triggers"] = spec.triggers.map(\.anyValue)
    }
    if !spec.dailyCheckins.isEmpty {
      payload["daily_checkins"] = spec.dailyCheckins.map(\.anyValue)
    }

    do {
      if isUpdate {
        do {
          _ = try await performCoreRequest(
            method: "PATCH",
            segments: ["api", "harness", "specs", spec.id],
            jsonBody: payload
          )
        } catch CoreReadError.missing {
          _ = try await performCoreRequest(
            method: "POST",
            segments: ["api", "harness", "specs"],
            jsonBody: payload
          )
        }
      } else {
        _ = try await performCoreRequest(
          method: "POST",
          segments: ["api", "harness", "specs"],
          jsonBody: payload
        )
      }
      await fetchSpecsFromCore()
      appendAudit("已同步 Agent 蓝图「\(spec.name)」(\(spec.id)) 至 Core")
      return true
    } catch {
      appendAudit("同步 Agent 蓝图 \(spec.id) 至 Core 失败：\(error.localizedDescription)")
      return false
    }
  }

  public func exportSpecMarkdown(_ specId: String) async -> String? {
    let cleanId = specId.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !cleanId.isEmpty, isCoreAPIConfigured else { return nil }
    do {
      let data = try await performCoreRequest(method: "GET", segments: ["api", "harness", "specs", cleanId, "export"])
      if let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
         let md = (obj["markdown"] as? String) ?? (obj["content"] as? String) {
        return md
      }
      return String(data: data, encoding: .utf8)
    } catch {
      appendAudit("导出 Agent 蓝图 \(cleanId) 失败：\(error.localizedDescription)")
      showToast("导出失败：\(error.localizedDescription)")
      return nil
    }
  }

  @discardableResult
  public func importSpecMarkdown(_ markdown: String, overwrite: Bool = true) async -> SuperAgentSpec? {
    let cleanMd = markdown.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !cleanMd.isEmpty, isCoreAPIConfigured else { return nil }
    do {
      let data = try await performCoreRequest(
        method: "POST",
        segments: ["api", "harness", "specs", "import"],
        jsonBody: ["markdown": cleanMd, "overwrite": overwrite]
      )
      await fetchSpecsFromCore()
      if let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
         let specObj = obj["spec"],
         let specData = try? JSONSerialization.data(withJSONObject: specObj),
         let decoded = try? JSONDecoder().decode(SuperAgentSpec.self, from: specData) {
        appendAudit("已导入 Agent 蓝图「\(decoded.name)」(\(decoded.id))")
        showToast("已导入 Agent 蓝图「\(decoded.name)」")
        return decoded
      }
      showToast("已导入 Agent 蓝图")
      return specs.first
    } catch {
      appendAudit("导入 Agent 蓝图失败：\(error.localizedDescription)")
      showToast("导入失败：\(error.localizedDescription)")
      return nil
    }
  }

  @discardableResult
  public func deleteSpecFromCore(_ specId: String) async -> Bool {
    let cleanId = specId.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !cleanId.isEmpty else { return false }
    if isCoreAPIConfigured {
      do {
        _ = try await performCoreRequest(method: "DELETE", segments: ["api", "harness", "specs", cleanId])
      } catch CoreReadError.missing {
        // Already absent on Core
      } catch {
        appendAudit("从 Core 删除 Agent 蓝图 \(cleanId) 失败：\(error.localizedDescription)")
        showToast("删除蓝图失败：\(error.localizedDescription)")
        return false
      }
    }
    specs.removeAll { $0.id == cleanId }
    if demoMode {
      persistJSON(specs, file: "specs.json")
    }
    appendAudit("已删除 Agent 蓝图 \(cleanId)")
    showToast("已删除 Agent 蓝图")
    return true
  }

  @discardableResult
  public func deleteSpec(_ specId: String) -> Bool {
    guard let removed = specs.first(where: { $0.id == specId }) else { return false }
    specs.removeAll { $0.id == specId }
    if demoMode {
      persistJSON(specs, file: "specs.json")
    } else if isCoreAPIConfigured {
      Task { @MainActor [weak self] in
        _ = await self?.deleteSpecFromCore(specId)
      }
    }
    appendAudit("删除 Agent 蓝图「\(removed.name)」(\(specId))")
    showToast("已删除 Agent 蓝图")
    return true
  }

  private func validatedSpec(_ spec: SuperAgentSpec) -> SuperAgentSpec? {
    let cleanId = sanitizeFileName(spec.id)
    let cleanName = spec.name.trimmingCharacters(in: .whitespacesAndNewlines)
    let cleanRole = spec.role.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !cleanId.isEmpty, !cleanName.isEmpty, !cleanRole.isEmpty else { return nil }
    let cleanPrompt = spec.systemPrompt.trimmingCharacters(in: .whitespacesAndNewlines)
    let cleanSummary = spec.summary.trimmingCharacters(in: .whitespacesAndNewlines)
    let resolvedSummary = cleanSummary.isEmpty
      ? (cleanPrompt.isEmpty ? "\(cleanName) · \(cleanRole)" : String(cleanPrompt.prefix(140)))
      : String(cleanSummary.prefix(240))
    let resolvedPrompt = cleanPrompt.isEmpty ? resolvedSummary : cleanPrompt
    let cleanRuntime = spec.defaultRuntimeId?.trimmingCharacters(in: .whitespacesAndNewlines)
    let resolvedRuntime = (cleanRuntime?.isEmpty == false) ? cleanRuntime : nil
    let cleanModel = spec.model.trimmingCharacters(in: .whitespacesAndNewlines)
    let resolvedTier = (spec.sandboxTier?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false)
      ? spec.sandboxTier!.trimmingCharacters(in: .whitespacesAndNewlines)
      : SuperAgentSpec.sandboxTier(for: resolvedRuntime, sandbox: spec.sandbox)
    let clampedSens = SuperAgentSpec.clampedMaxSensitivity(spec.maxSensitivity, forRuntime: resolvedRuntime)
    return SuperAgentSpec(
      id: cleanId,
      owner: spec.owner,
      name: String(cleanName.prefix(64)),
      avatar: spec.avatar?.trimmingCharacters(in: .whitespacesAndNewlines),
      description: spec.description?.trimmingCharacters(in: .whitespacesAndNewlines) ?? resolvedSummary,
      kind: spec.kind,
      summary: resolvedSummary,
      defaultRuntimeId: resolvedRuntime,
      iconAsset: spec.iconAsset,
      enforcement: spec.enforcement,
      role: String(cleanRole.prefix(48)),
      model: String(cleanModel.prefix(80)),
      effort: spec.effort,
      egress: spec.egress,
      sandbox: spec.sandbox,
      sandboxTier: resolvedTier,
      maxSensitivity: clampedSens,
      systemPrompt: resolvedPrompt,
      command: spec.command?.trimmingCharacters(in: .whitespacesAndNewlines),
      args: spec.args?.map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty },
      workspaceMode: spec.workspaceMode.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? "worktree" : spec.workspaceMode.trimmingCharacters(in: .whitespacesAndNewlines),
      defaultCwd: spec.defaultCwd?.trimmingCharacters(in: .whitespacesAndNewlines),
      workspacePermission: spec.workspacePermission.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? (spec.sandbox == .readOnly ? "ro" : "rw") : spec.workspacePermission.trimmingCharacters(in: .whitespacesAndNewlines),
      memoryScope: spec.memoryScope.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? "run" : spec.memoryScope.trimmingCharacters(in: .whitespacesAndNewlines),
      sendMode: spec.sendMode.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? "confirm" : spec.sendMode.trimmingCharacters(in: .whitespacesAndNewlines),
      budget: spec.budget,
      tools: spec.tools.map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty },
      toolsDeny: spec.toolsDeny.map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty },
      mcpServers: spec.mcpServers,
      skills: spec.skills.map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty },
      triggers: spec.triggers,
      dailyCheckins: spec.dailyCheckins,
      contentSha256: spec.contentSha256,
      sourcePath: spec.sourcePath,
      deletedAt: spec.deletedAt,
      createdAt: spec.createdAt,
      updatedAt: spec.updatedAt
    )
  }

  // MARK: - Connectors (3-tier off / read / interact with hard guardrail)

  @discardableResult
  public func setConnectorLevel(_ id: String, level: ConnectorLevel) -> Bool {
    guard let idx = connectors.firstIndex(where: { $0.id == id }) else { return false }
    let c = connectors[idx]
    if level.rank > c.maxLevel.rank {
      showToast(c.lockReason ?? "该连接器权限上限已锁定")
      return false
    }
    connectors[idx].level = level
    switch level {
    case .off: connectors[idx].statusText = "已关闭"
    case .read: connectors[idx].statusText = c.maxLevel == .read ? "只读锁定" : "只读已连接"
    case .interact: connectors[idx].statusText = "可交互 · 受门禁保护"
    }
    appendAudit("连接器「\(c.name)」权限调整为 \(level.rawValue)")
    if demoMode {
      persistJSON(connectors, file: "connectors.json")
    }
    let msg = level == .off ? "已关闭 \(c.name)" : level == .read ? "\(c.name) 已设为只读" : "\(c.name) 已开启可交互（受门禁保护）"
    showToast(msg)
    return true
  }

  // MARK: - Memory & Knowledge (Real ~/.superagent/{Identity,Soul,Memory}.md + Core /api/memory/*)

  @discardableResult
  public func setPauseMemory(_ paused: Bool, reason: String = "owner_ui") async -> Bool {
    profile.pauseMemory = paused
    persistJSON(profile, file: "profile.json")
    guard isCoreAPIConfigured else {
      appendAudit(paused ? "记忆记录已暂停（本地状态）" : "记忆整理已恢复（本地状态）")
      showToast(paused ? "已暂停新记忆记录（已有内容保留）" : "已恢复后台自动整理")
      return true
    }
    do {
      let payload: [String: Any] = ["paused": paused, "reason": reason]
      let _ = try await performCoreRequest(method: "POST", segments: ["api", "memory", "pause"], jsonBody: payload)
      appendAudit(paused ? "已同步 Core 暂停新记忆记录" : "已同步 Core 恢复记忆自动整理")
      showToast(paused ? "已暂停新记忆记录（已有内容保留）" : "已恢复后台自动整理")
      return true
    } catch {
      appendAudit("同步记忆暂停状态失败：\(error.localizedDescription)")
      showToast("同步记忆暂停状态失败：\(error.localizedDescription)")
      return false
    }
  }

  @discardableResult
  public func organizeMemoryNow() async -> Bool {
    guard isCoreAPIConfigured else {
      profile.lastOrganizedAt = Date()
      persistJSON(profile, file: "profile.json")
      appendAudit("Active Memory 已完成本地去重与整理")
      showToast("Active Memory 已完成去重与整理")
      return true
    }
    do {
      let payload: [String: Any] = ["trigger_kind": "manual"]
      let data = try await performCoreRequest(method: "POST", segments: ["api", "memory", "dream"], jsonBody: payload)
      profile.lastOrganizedAt = Date()
      persistJSON(profile, file: "profile.json")
      if let parsed = decodeDreamRunResponse(from: data) {
        upsertDreamRun(parsed)
      }
      await refreshMemoryStatus()
      appendAudit("已触发 Core Living KB 手动 Dream 整理")
      showToast("已完成知识库自动整理（Dream）")
      return true
    } catch {
      appendAudit("触发知识库整理失败：\(error.localizedDescription)")
      showToast("触发知识库整理失败：\(error.localizedDescription)")
      return false
    }
  }

  @discardableResult
  public func revertDreamRun(dreamId: String) async -> Bool {
    let cleanId = dreamId.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !cleanId.isEmpty, isCoreAPIConfigured else { return false }
    do {
      let data: Data
      do {
        data = try await performCoreRequest(
          method: "POST",
          segments: ["api", "kb", "dream", cleanId, "revert"],
          jsonBody: [:]
        )
      } catch CoreReadError.missing {
        data = try await performCoreRequest(
          method: "POST",
          segments: ["api", "memory", "dream", cleanId, "revert"],
          jsonBody: [:]
        )
      }
      if let updated = decodeDreamRunResponse(from: data) {
        upsertDreamRun(updated)
      } else if let idx = dreamRuns.firstIndex(where: { $0.dreamId == cleanId }) {
        dreamRuns[idx].status = "manual_reverted"
        dreamRuns[idx].revertedAt = Int64(Date().timeIntervalSince1970 * 1000)
        rebuildLatestDreamBrief()
      }
      appendAudit("已一键撤销 Dream 提交 \(cleanId)（git revert + 回归评测样本）")
      showToast("已撤销本次自动更新并生成回归样本")
      return true
    } catch {
      appendAudit("撤销 Dream 提交 \(cleanId) 失败：\(error.localizedDescription)")
      showToast("撤销失败：\(error.localizedDescription)")
      return false
    }
  }

  public func fetchDreamDiff(dreamId: String) async -> String? {
    let cleanId = dreamId.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !cleanId.isEmpty, isCoreAPIConfigured else { return nil }
    do {
      let data: Data
      do {
        data = try await performCoreRequest(method: "GET", segments: ["api", "kb", "dream", cleanId, "diff"])
      } catch CoreReadError.missing {
        data = try await performCoreRequest(method: "GET", segments: ["api", "memory", "dream", cleanId, "diff"])
      }
      if let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] {
        let diff = (obj["diff"] as? String)
          ?? (obj["diffSummary"] as? String)
          ?? (obj["diff_summary"] as? String)
          ?? String(data: data, encoding: .utf8)
          ?? ""
        dreamDiffs[cleanId] = diff
        return diff
      }
      let text = String(data: data, encoding: .utf8) ?? ""
      dreamDiffs[cleanId] = text
      return text
    } catch {
      appendAudit("读取 Dream diff \(cleanId) 失败：\(error.localizedDescription)")
      showToast("读取 diff 失败：\(error.localizedDescription)")
      return nil
    }
  }

  public func refreshMemoryStatus() async {
    guard isCoreAPIConfigured else { return }
    do {
      let data = try await performCoreRequest(method: "GET", segments: ["api", "memory", "status"])
      let decoder = JSONDecoder()
      if let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] {
        if let paused = obj["paused"] as? Bool {
          if profile.pauseMemory != paused {
            profile.pauseMemory = paused
            persistJSON(profile, file: "profile.json")
          }
        }
        for key in ["dreamRuns", "dream_runs", "runs"] {
          if let arr = obj[key], let arrData = try? JSONSerialization.data(withJSONObject: arr),
             let decoded = try? decoder.decode([DreamRun].self, from: arrData) {
            dreamRuns = decoded
            break
          }
        }
        for key in ["latestDream", "latest_dream", "latest"] {
          if let item = obj[key], !(item is NSNull),
             let itemData = try? JSONSerialization.data(withJSONObject: item),
             let decoded = try? decoder.decode(DreamRun.self, from: itemData) {
            upsertDreamRun(decoded)
            break
          }
        }
        rebuildLatestDreamBrief()
      }
    } catch {
      appendAudit("刷新记忆状态失败：\(error.localizedDescription)")
    }
  }

  private func decodeDreamRunResponse(from data: Data) -> DreamRun? {
    let decoder = JSONDecoder()
    if let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] {
      for key in ["dreamRun", "dream_run", "dream", "run"] {
        if let nested = obj[key], !(nested is NSNull),
           let nestedData = try? JSONSerialization.data(withJSONObject: nested),
           let decoded = try? decoder.decode(DreamRun.self, from: nestedData),
           !decoded.dreamId.isEmpty {
          return decoded
        }
      }
    }
    if let direct = try? decoder.decode(DreamRun.self, from: data), !direct.dreamId.isEmpty {
      return direct
    }
    return nil
  }

  private func upsertDreamRun(_ run: DreamRun) {
    if let idx = dreamRuns.firstIndex(where: { $0.dreamId == run.dreamId }) {
      dreamRuns[idx] = run
    } else {
      dreamRuns.insert(run, at: 0)
    }
    rebuildLatestDreamBrief()
  }

  private func rebuildLatestDreamBrief() {
    if let active = dreamRuns.first(where: { $0.status == "committed" }) {
      latestDreamBrief = DreamBriefSummary(
        dreamId: active.dreamId,
        pagesUpdated: active.pagesUpdated,
        summaryText: "昨晚自动更新了 \(active.pagesUpdated) 页，查看 diff / 一键撤销 (git revert)",
        status: active.status,
        diffSummary: active.diffSummary,
        createdAt: active.createdAt
      )
    } else if let latest = dreamRuns.first {
      let text = latest.status == "manual_reverted" || latest.status == "auto_reverted"
        ? "已撤销自动更新（\(latest.dreamId)）"
        : "昨晚自动更新了 \(latest.pagesUpdated) 页，查看 diff / 一键撤销 (git revert)"
      latestDreamBrief = DreamBriefSummary(
        dreamId: latest.dreamId,
        pagesUpdated: latest.pagesUpdated,
        summaryText: text,
        status: latest.status,
        diffSummary: latest.diffSummary,
        createdAt: latest.createdAt
      )
    } else {
      latestDreamBrief = nil
    }
  }

  // MARK: - Unified Core Projections (/api/status, /api/policy/dials, /api/harness/*)

  public func refreshFromCore() async {
    guard isCoreAPIConfigured else {
      coreStatusOfflineReason = "Core API 未连接"
      return
    }
    await withTaskGroup(of: Void.self) { group in
      group.addTask { await self.refreshCoreStatus() }
      group.addTask { await self.fetchPacksFromCore() }
      group.addTask { await self.refreshHarnessState() }
      group.addTask { await self.fetchSpecsFromCore() }
      group.addTask { await self.refreshRoutinesFromCore() }
      group.addTask { await self.refreshMemoryStatus() }
      group.addTask { await self.fetchPolicyDials(scopeKey: self.policyDialScopeKey) }
      group.addTask { await self.fetchProposalsFromCore() }
    }
  }

  public func fetchProposalsFromCore() async {
    guard isCoreAPIConfigured else { return }
    do {
      let data: Data
      do {
        data = try await performCoreRequest(method: "GET", segments: ["api", "proposals"])
      } catch CoreReadError.missing {
        data = try await performCoreRequest(method: "GET", segments: ["api", "learnings"])
      }
      guard let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
            let arr = (obj["proposals"] as? [[String: Any]]) ?? (obj["items"] as? [[String: Any]]) else { return }
      let decoder = JSONDecoder()
      var decoded: [LearningProposal] = []
      for item in arr {
        if let raw = try? JSONSerialization.data(withJSONObject: item),
           let p = try? decoder.decode(LearningProposal.self, from: raw) {
          decoded.append(p)
        }
      }
      proposals = decoded
    } catch {
      appendAudit("拉取建议列表失败：\(error.localizedDescription)")
    }
  }

  @discardableResult
  public func actOnProposal(_ proposalId: String, action: String) async -> Bool {
    let cleanId = proposalId.trimmingCharacters(in: .whitespacesAndNewlines)
    let cleanAction = action.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    guard !cleanId.isEmpty, cleanAction == "confirm" || cleanAction == "dismiss", isCoreAPIConfigured else {
      return false
    }
    do {
      do {
        _ = try await performCoreRequest(
          method: "POST",
          segments: ["api", "proposals", cleanId, cleanAction],
          jsonBody: [:]
        )
      } catch CoreReadError.missing {
        _ = try await performCoreRequest(
          method: "POST",
          segments: ["api", "learnings"],
          jsonBody: ["proposalId": cleanId, "action": cleanAction]
        )
      }
      proposals.removeAll { $0.id == cleanId }
      await fetchProposalsFromCore()
      appendAudit("已\(cleanAction == "confirm" ? "采纳" : "忽略")学习建议 \(cleanId)")
      showToast(cleanAction == "confirm" ? "已采纳建议" : "已忽略建议")
      return true
    } catch {
      appendAudit("处理建议 \(cleanId) 失败：\(error.localizedDescription)")
      showToast("操作失败：\(error.localizedDescription)")
      return false
    }
  }

  public func fetchPacksFromCore() async {
    guard isCoreAPIConfigured else { return }
    do {
      let data = try await performCoreRequest(method: "GET", segments: ["api", "packs"])
      guard let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return }
      let arr = (obj["packs"] as? [[String: Any]]) ?? (obj["items"] as? [[String: Any]]) ?? []
      activePacks = arr.compactMap { item in
        let id = (item["id"] as? String) ?? ""
        guard !id.isEmpty else { return nil }
        let name = (item["name"] as? String) ?? id
        let label = (item["label"] as? String) ?? (item["displayName"] as? String) ?? name
        let prefix = (item["channelPrefix"] as? String) ?? (item["platform"] as? String)
        return LoadedPackInfo(id: id, name: name, label: label, channelPrefix: prefix)
      }
    } catch CoreReadError.missing {
      // Optional endpoint on older Core builds
    } catch {
      appendAudit("读取 Scenario Packs 失败：\(error.localizedDescription)")
    }
  }

  public func refreshCoreStatus() async {
    guard isCoreAPIConfigured else {
      coreStatusOfflineReason = "Core API 未配置"
      return
    }
    do {
      let data = try await performCoreRequest(method: "GET", segments: ["api", "status"])
      coreStatusOfflineReason = nil
      if let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] {
        if let hostsArr = obj["hosts"] as? [[String: Any]], !hostsArr.isEmpty {
          let decoder = JSONDecoder()
          if let hData = try? JSONSerialization.data(withJSONObject: hostsArr),
             let decoded = try? decoder.decode([SuperHost].self, from: hData) {
            hosts = decoded
          }
        }
        if let connArr = obj["connectors"] as? [[String: Any]] {
          var mapped: [SuperConnector] = []
          for item in connArr {
            let id = (item["id"] as? String) ?? (item["name"] as? String) ?? ""
            let name = (item["name"] as? String) ?? id
            guard !id.isEmpty else { continue }

            let link = (item["link"] as? String)?.lowercased()
            let errText = (item["error"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
            let gapCount: Int = {
              if let arr = item["gaps"] as? [[String: Any]] { return arr.count }
              if let n = item["gaps"] as? Int { return n }
              return 0
            }()

            let category = (item["category"] as? String) ?? "Channel Pack"
            let derivedDesc: String = {
              if let explicit = (item["desc"] as? String) ?? (item["description"] as? String), !explicit.isEmpty {
                return explicit
              }
              if let errText, !errText.isEmpty { return "错误：\(errText)" }
              if gapCount > 0 { return "当前连接状态 \(link ?? "unknown")，存在 \(gapCount) 段历史缺口待补齐。" }
              return "Core 实时连接器（\(link ?? "online")）"
            }()

            let level: ConnectorLevel = {
              if let levelRaw = item["level"] as? String, let parsed = ConnectorLevel(rawValue: levelRaw) {
                return parsed
              }
              if link == "offline" || (errText != nil && !errText!.isEmpty) { return .off }
              return .read
            }()
            let maxRaw = (item["maxLevel"] as? String) ?? (item["max_level"] as? String) ?? "interact"
            let maxLevel = ConnectorLevel(rawValue: maxRaw) ?? .interact
            let statusText: String = {
              if let explicit = (item["statusText"] as? String) ?? (item["status"] as? String), !explicit.isEmpty {
                return explicit
              }
              if let errText, !errText.isEmpty { return "异常 · \(errText)" }
              switch link {
              case "online": return gapCount > 0 ? "在线 · \(gapCount) 缺口" : "在线"
              case "catching_up": return "补齐历史中"
              case "offline": return "离线"
              default: return link ?? "在线"
              }
            }()
            let hint = (item["accountHint"] as? String) ?? (link ?? "")
            let glyph = (item["glyph"] as? String) ?? String(name.prefix(1)).uppercased()
            let tint = (item["tintHex"] as? String) ?? (level == .off ? "#fdeeed" : "#e8f3ec")
            mapped.append(SuperConnector(
              id: id,
              name: name,
              category: category,
              desc: derivedDesc,
              level: level,
              maxLevel: maxLevel,
              lockReason: item["lockReason"] as? String,
              statusText: statusText,
              accountHint: hint,
              glyph: glyph,
              tintHex: tint
            ))
          }
          connectors = mapped
        }
      }
      if let rtData = try? await performCoreRequest(method: "GET", segments: ["api", "runtimes", "probe"]),
         let rtObj = try? JSONSerialization.jsonObject(with: rtData) as? [String: Any],
         let rtArr = rtObj["runtimes"] as? [[String: Any]] {
        var probed: [SuperRuntime] = []
        for item in rtArr {
          let rid = (item["id"] as? String) ?? (item["runtimeId"] as? String) ?? ""
          guard !rid.isEmpty else { continue }
          let hostId = (item["hostId"] as? String) ?? "local"
          let presetRaw = (item["preset"] as? String) ?? rid.components(separatedBy: ":").last ?? "claude"
          let preset = CliPreset(rawValue: presetRaw) ?? .claude
          let name = (item["name"] as? String) ?? preset.defaultName
          let ok = (item["available"] as? Bool) ?? (item["ok"] as? Bool) ?? false
          let version = (item["version"] as? String) ?? "acp"
          let path = item["binaryPath"] as? String
          probed.append(SuperRuntime(
            id: rid,
            hostId: hostId,
            preset: preset,
            name: name,
            version: version,
            binaryPath: path,
            detectedOnDisk: ok,
            channel: .acp,
            auth: ok ? .ok : .offline,
            authHint: item["hint"] as? String,
            hidden: false,
            recentCwds: [],
            capabilities: []
          ))
        }
        if !probed.isEmpty {
          runtimes = probed
        }
      }
    } catch {
      coreStatusOfflineReason = error.localizedDescription
      appendAudit("拉取 Core 状态失败：\(error.localizedDescription)")
    }
  }

  // MARK: - Orca Policy Dials Inheritance (/api/policy/dials)

  public func fetchPolicyDials(scopeKey: String = "owner", scopeChain: [String]? = nil) async {
    let cleanScope = scopeKey.trimmingCharacters(in: .whitespacesAndNewlines)
    let resolvedScope = cleanScope.isEmpty ? "owner" : cleanScope
    policyDialScopeKey = resolvedScope
    guard isCoreAPIConfigured else { return }
    let chain = (scopeChain ?? (resolvedScope == "owner" ? ["owner"] : [resolvedScope, "owner"]))
      .joined(separator: ",")
    do {
      let data = try await performCoreRequest(
        method: "GET",
        segments: ["api", "policy", "dials"],
        query: [
          URLQueryItem(name: "scopeKey", value: resolvedScope),
          URLQueryItem(name: "scopeChain", value: chain),
        ]
      )
      guard let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return }
      if let res = obj["resolved"] as? [String: Any] {
        func parseStr(_ key: String, fallback: String) -> PolicyDialChosenString {
          if let entry = res[key] as? [String: Any] {
            return PolicyDialChosenString(
              value: (entry["value"] as? String) ?? fallback,
              source: (entry["source"] as? String) ?? "default",
              revision: (entry["revision"] as? Int) ?? 0
            )
          }
          return PolicyDialChosenString(value: fallback, source: "default", revision: 0)
        }
        func parseInitiative(_ key: String, fallback: Int) -> PolicyDialChosenInt {
          if let entry = res[key] as? [String: Any] {
            let rawVal = entry["value"]
            let resolved: Int = {
              if let i = rawVal as? Int { return i }
              if let d = rawVal as? Double { return Int(d) }
              if let n = rawVal as? NSNumber { return n.intValue }
              if let s = rawVal as? String {
                if let i = Int(s) { return i }
                switch s.lowercased() {
                case "strict": return 0
                case "normal": return 1
                case "proactive": return 2
                default: return fallback
                }
              }
              return fallback
            }()
            return PolicyDialChosenInt(
              value: resolved,
              source: (entry["source"] as? String) ?? "default",
              revision: (entry["revision"] as? Int) ?? 0
            )
          }
          return PolicyDialChosenInt(value: fallback, source: "default", revision: 0)
        }
        func parseBool(_ key: String, fallback: Bool) -> PolicyDialChosenBool {
          if let entry = res[key] as? [String: Any] {
            return PolicyDialChosenBool(
              value: (entry["value"] as? Bool) ?? fallback,
              source: (entry["source"] as? String) ?? "default",
              revision: (entry["revision"] as? Int) ?? 0
            )
          }
          return PolicyDialChosenBool(value: fallback, source: "default", revision: 0)
        }
        policyDials = PolicyDialResolved(
          sendMode: parseStr("sendMode", fallback: "default"),
          initiative: parseInitiative("initiative", fallback: 1),
          allowAuto60s: parseBool("allowAuto60s", fallback: false)
        )
      }
      if let rows = obj["dials"] as? [[String: Any]] {
        policyDialRows = rows.compactMap { row in
          guard let sk = (row["scopeKey"] as? String) ?? (row["scope_key"] as? String),
                let field = row["field"] as? String else { return nil }
          let rawVal = row["value"] ?? row["valueJson"] ?? row["value_json"] ?? ""
          return PolicyDialRow(
            scopeKey: sk,
            field: field,
            valueDescription: String(describing: rawVal),
            revision: (row["revision"] as? Int) ?? 1,
            updatedAt: (row["updatedAt"] as? Int64) ?? (row["updated_at"] as? Int64)
          )
        }
      }
    } catch {
      appendAudit("拉取 Orca Policy Dials 失败：\(error.localizedDescription)")
    }
  }

  @discardableResult
  public func setPolicyDial(scopeKey: String, field: String, value: Any) async -> Bool {
    guard isCoreAPIConfigured else { return false }
    do {
      _ = try await performCoreRequest(
        method: "PUT",
        segments: ["api", "policy", "dials"],
        jsonBody: [
          "scopeKey": scopeKey,
          "field": field,
          "value": value,
        ]
      )
      await fetchPolicyDials(scopeKey: scopeKey)
      appendAudit("已覆盖策略滑块 \(scopeKey).\(field)")
      showToast("已保存策略覆盖")
      return true
    } catch {
      appendAudit("设置策略滑块 \(scopeKey).\(field) 失败：\(error.localizedDescription)")
      showToast("设置策略失败：\(error.localizedDescription)")
      return false
    }
  }

  @discardableResult
  public func resetPolicyDial(scopeKey: String, field: String) async -> Bool {
    guard isCoreAPIConfigured else { return false }
    do {
      _ = try await performCoreRequest(
        method: "DELETE",
        segments: ["api", "policy", "dials"],
        query: [
          URLQueryItem(name: "scopeKey", value: scopeKey),
          URLQueryItem(name: "field", value: field),
        ]
      )
      await fetchPolicyDials(scopeKey: scopeKey)
      appendAudit("已恢复策略继承 \(scopeKey).\(field)")
      showToast("已恢复继承默认值")
      return true
    } catch {
      appendAudit("恢复策略继承 \(scopeKey).\(field) 失败：\(error.localizedDescription)")
      showToast("恢复继承失败：\(error.localizedDescription)")
      return false
    }
  }

  // MARK: - Dynamic Harness Controls (Core /api/harness/*)

  @discardableResult
  public func createHarnessRun(
    title: String,
    goal: String = "",
    originStream: String? = nil,
    originRef: String? = nil
  ) async -> HarnessRun? {
    let cleanTitle = title.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !cleanTitle.isEmpty, isCoreAPIConfigured else { return nil }
    var payload: [String: Any] = [
      "title": cleanTitle,
      "goal": goal.trimmingCharacters(in: .whitespacesAndNewlines),
    ]
    if let originStream, !originStream.isEmpty { payload["originStream"] = originStream }
    if let originRef, !originRef.isEmpty { payload["originRef"] = originRef }
    do {
      let data = try await performCoreRequest(method: "POST", segments: ["api", "harness", "runs"], jsonBody: payload)
      if let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
         let runObj = obj["run"],
         let rData = try? JSONSerialization.data(withJSONObject: runObj),
         let run = try? JSONDecoder().decode(HarnessRun.self, from: rData) {
        if let idx = harnessRuns.firstIndex(where: { $0.runId == run.runId }) {
          harnessRuns[idx] = run
        } else {
          harnessRuns.insert(run, at: 0)
        }
        appendAudit("已新建 Harness 运行「\(run.title)」(\(run.runId))")
        showToast("已创建协作 Run")
        return run
      }
      await refreshHarnessState()
      return harnessRuns.first
    } catch {
      appendAudit("创建 Harness 运行失败：\(error.localizedDescription)")
      showToast("创建协作 Run 失败：\(error.localizedDescription)")
      return nil
    }
  }

  @discardableResult
  public func killHarnessSession(sessionId: String, reason: String = "owner_ui_kill") async -> Bool {
    let cleanSess = sessionId.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !cleanSess.isEmpty, isCoreAPIConfigured else { return false }
    do {
      let data = try await performCoreRequest(
        method: "POST",
        segments: ["api", "harness", "sessions", cleanSess, "kill"],
        jsonBody: ["reason": reason]
      )
      if let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
         let sessObj = obj["session"], !(sessObj is NSNull),
         let sData = try? JSONSerialization.data(withJSONObject: sessObj),
         let sess = try? JSONDecoder().decode(HarnessSession.self, from: sData) {
        upsertHarnessSession(sess)
      } else if let idx = harnessSessions.firstIndex(where: { $0.sessionId == cleanSess }) {
        harnessSessions[idx].state = .stopped
      }
      appendAudit("已终止 Harness 会话 \(cleanSess)")
      showToast("已终止该 Agent 会话")
      return true
    } catch {
      appendAudit("终止会话 \(cleanSess) 失败：\(error.localizedDescription)")
      showToast("终止会话失败：\(error.localizedDescription)")
      return false
    }
  }

  @discardableResult
  public func resumeHarnessSession(sessionId: String) async -> Bool {
    let cleanSess = sessionId.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !cleanSess.isEmpty, isCoreAPIConfigured else { return false }
    do {
      let data = try await performCoreRequest(
        method: "POST",
        segments: ["api", "harness", "sessions", cleanSess, "resume"],
        jsonBody: [:]
      )
      if let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
         let sessObj = obj["session"], !(sessObj is NSNull),
         let sData = try? JSONSerialization.data(withJSONObject: sessObj),
         let sess = try? JSONDecoder().decode(HarnessSession.self, from: sData) {
        upsertHarnessSession(sess)
      } else if let idx = harnessSessions.firstIndex(where: { $0.sessionId == cleanSess }) {
        harnessSessions[idx].state = .running
      }
      appendAudit("已恢复 Harness 会话 \(cleanSess)")
      showToast("已恢复 Agent 会话")
      return true
    } catch {
      appendAudit("恢复会话 \(cleanSess) 失败：\(error.localizedDescription)")
      showToast("恢复会话失败：\(error.localizedDescription)")
      return false
    }
  }

  public func fetchSessionTranscript(sessionId: String) async -> String? {
    let cleanSess = sessionId.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !cleanSess.isEmpty, isCoreAPIConfigured else { return nil }
    do {
      let data = try await performCoreRequest(method: "GET", segments: ["api", "harness", "sessions", cleanSess, "transcript"])
      let decoded = decodeTranscriptPayload(data, sessionId: cleanSess)
      sessionTranscriptItems[cleanSess] = decoded.items
      sessionTranscripts[cleanSess] = decoded.formatted
      return decoded.formatted
    } catch {
      appendAudit("拉取会话 \(cleanSess) 原始日志失败：\(error.localizedDescription)")
      return nil
    }
  }

  public func decodeTranscriptPayload(_ data: Data, sessionId: String) -> (items: [HarnessTranscriptItem], formatted: String) {
    func parseItems(_ arr: [[String: Any]]) -> [HarnessTranscriptItem] {
      arr.enumerated().map { idx, row in
        let seq = (row["seq"] as? Int) ?? (idx + 1)
        let role = (row["role"] as? String) ?? (row["kind"] as? String) ?? (row["type"] as? String) ?? "assistant"
        let content = (row["content"] as? String)
          ?? (row["text"] as? String)
          ?? (row["summary"] as? String)
          ?? (row["line"] as? String)
          ?? ""
        let rawToolCalls = (row["toolCalls"] as? [[String: Any]]) ?? (row["tool_calls"] as? [[String: Any]]) ?? []
        let toolCalls: [HarnessTranscriptToolCall] = rawToolCalls.enumerated().map { tIdx, tc in
          let tcId = (tc["id"] as? String) ?? "\(sessionId)_\(seq)_tc_\(tIdx)"
          let tcName = (tc["name"] as? String) ?? "tool"
          let argsVal = tc["arguments"] ?? tc["args"]
          let argsSummary: String? = {
            if let s = argsVal as? String { return s }
            if let argsVal, JSONSerialization.isValidJSONObject(argsVal),
               let d = try? JSONSerialization.data(withJSONObject: argsVal),
               let s = String(data: d, encoding: .utf8) {
              return s
            }
            return nil
          }()
          return HarnessTranscriptToolCall(id: tcId, name: tcName, argumentsSummary: argsSummary)
        }
        let toolCallId = (row["toolCallId"] as? String) ?? (row["tool_call_id"] as? String)
        let toolName = (row["toolName"] as? String) ?? (row["tool_name"] as? String)
        let isError = (row["isError"] as? Bool) ?? (row["is_error"] as? Bool) ?? false
        let createdAt = (row["createdAt"] as? Int64) ?? (row["created_at"] as? Int64)
        return HarnessTranscriptItem(
          id: "\(sessionId)#\(seq)#\(idx)",
          seq: seq,
          role: role,
          content: content,
          toolCalls: toolCalls,
          toolCallId: toolCallId,
          toolName: toolName,
          isError: isError,
          createdAt: createdAt
        )
      }
    }

    func formatItems(_ items: [HarnessTranscriptItem], checkpoints: [[String: Any]]) -> String {
      var lines: [String] = []
      for item in items {
        let roleLabel: String = {
          if item.role == "tool" {
            let status = item.isError ? "✗" : "✓"
            let name = item.toolName ?? item.toolCallId ?? "tool"
            return "[TOOL \(name) \(status)]"
          }
          return "[\(item.role.uppercased())]"
        }()
        if !item.content.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
          lines.append("\(roleLabel) \(item.content)")
        } else if !item.toolCalls.isEmpty {
          lines.append(roleLabel)
        }
        for tc in item.toolCalls {
          if let args = tc.argumentsSummary, !args.isEmpty {
            lines.append("  ↳ \(tc.name)(\(args))")
          } else {
            lines.append("  ↳ \(tc.name)()")
          }
        }
      }
      for (idx, cp) in checkpoints.enumerated() {
        let label = (cp["summary"] as? String) ?? (cp["reason"] as? String) ?? (cp["kind"] as? String) ?? "checkpoint"
        let seq = (cp["seq"] as? Int) ?? (cp["step"] as? Int) ?? (idx + 1)
        lines.append("[CHECKPOINT #\(seq)] \(label)")
      }
      return lines.joined(separator: "\n")
    }

    if let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] {
      let checkpoints = (obj["checkpoints"] as? [[String: Any]]) ?? []
      if let arr = obj["transcript"] as? [[String: Any]] {
        let items = parseItems(arr)
        return (items, formatItems(items, checkpoints: checkpoints))
      }
      if let str = (obj["transcript"] as? String) ?? (obj["text"] as? String) ?? (obj["output"] as? String) {
        if let nestedData = str.data(using: .utf8),
           let nestedArr = try? JSONSerialization.jsonObject(with: nestedData) as? [[String: Any]] {
          let items = parseItems(nestedArr)
          return (items, formatItems(items, checkpoints: checkpoints))
        }
        return ([], str)
      }
      if let arr = obj["events"] as? [[String: Any]] {
        let items = parseItems(arr)
        return (items, formatItems(items, checkpoints: checkpoints))
      }
    } else if let directArr = try? JSONSerialization.jsonObject(with: data) as? [[String: Any]] {
      let items = parseItems(directArr)
      return (items, formatItems(items, checkpoints: []))
    }
    let raw = String(data: data, encoding: .utf8) ?? ""
    return ([], raw)
  }

  public func subscribeHarnessEvents(runId: String, lastEventId: String? = nil) {
    let cleanRun = runId.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !cleanRun.isEmpty, isCoreAPIConfigured,
          let base = Self.validatedLoopbackURL(coreBaseURL),
          let token = bearerToken else { return }
    harnessStreamTask?.cancel()
    let resumeId = lastEventId ?? lastHarnessEventId
    harnessStreamTask = Task { @MainActor [weak self] in
      guard let self else { return }
      guard let client = try? CoreReadClient(baseURL: base, token: token, configuration: self.apiSession.configuration) else { return }
      do {
        let (stream, _) = try await client.streamSSE(
          ["api", "harness", "runs", cleanRun, "events"],
          method: "GET",
          lastEventId: resumeId,
          timeout: 120
        )
        for try await ev in stream {
          try Task.checkCancellation()
          await self.handleHarnessSSEEvent(
            eventName: ev.event ?? "progress",
            eventId: ev.id,
            dataString: ev.data,
            runId: cleanRun
          )
        }
      } catch is CancellationError {
        return
      } catch {
        self.appendAudit("Harness SSE 订阅中断：\(error.localizedDescription)")
      }
    }
  }

  public func handleHarnessSSEEvent(
    eventName: String,
    eventId: String?,
    dataString: String,
    runId: String
  ) async {
    if let eventId, !eventId.isEmpty {
      lastHarnessEventId = eventId
    }
    let obj: [String: Any] = {
      guard let data = dataString.data(using: .utf8),
            let parsed = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
        return [:]
      }
      return parsed
    }()
    let payload = (obj["payload"] as? [String: Any]) ?? obj
    let sessionId = (obj["sessionId"] as? String)
      ?? (obj["session_id"] as? String)
      ?? (payload["sessionId"] as? String)
      ?? (payload["session_id"] as? String)
    let eventRunId = (obj["runId"] as? String)
      ?? (obj["run_id"] as? String)
      ?? runId

    func recordLiveEvent(_ summary: String) {
      let item = HarnessLiveEvent(
        id: eventId ?? UUID().uuidString,
        event: eventName,
        runId: eventRunId,
        sessionId: sessionId,
        summary: summary,
        receivedAt: Date()
      )
      harnessLiveEvents.insert(item, at: 0)
      if harnessLiveEvents.count > 80 {
        harnessLiveEvents = Array(harnessLiveEvents.prefix(80))
      }
    }

    switch eventName {
    case "session.delta":
      guard let sid = sessionId, !sid.isEmpty else { return }
      let channel = ((payload["channel"] as? String) ?? "text").lowercased()
      let delta = (payload["delta"] as? String)
        ?? (payload["text"] as? String)
        ?? (payload["chunk"] as? String)
        ?? ""
      guard !delta.isEmpty else { return }
      if channel == "reasoning" {
        sessionReasoningBuffers[sid, default: ""] += delta
      } else {
        sessionStreamingBuffers[sid, default: ""] += delta
      }

    case "session.created":
      if let sid = sessionId, !sid.isEmpty {
        sessionStreamingBuffers[sid] = ""
        sessionReasoningBuffers[sid] = ""
      }
      if let sessObj = payload["session"] ?? (payload["sessionId"] != nil || payload["session_id"] != nil ? payload : nil),
         let sData = try? JSONSerialization.data(withJSONObject: sessObj),
         let decoded = try? JSONDecoder().decode(HarnessSession.self, from: sData) {
        upsertHarnessSession(decoded)
      } else {
        await refreshHarnessRunDetail(runId: eventRunId)
      }
      let roleLabel = (payload["role"] as? String) ?? "agent"
      recordLiveEvent("新会话已创建 (\(roleLabel))")

    case "session.state":
      let newStateRaw = (payload["state"] as? String) ?? (payload["status"] as? String) ?? ""
      if let sid = sessionId, let parsedState = HarnessRunState(rawValue: newStateRaw),
         let idx = harnessSessions.firstIndex(where: { $0.sessionId == sid }) {
        harnessSessions[idx].state = parsedState
        if let summary = payload["summary"] as? String, !summary.isEmpty {
          harnessSessions[idx].summary = summary
        }
        if let blocked = (payload["blockedReason"] as? String) ?? (payload["blocked_reason"] as? String) {
          harnessSessions[idx].blockedReason = blocked
        }
        if let exitCode = (payload["exitCode"] as? Int) ?? (payload["exit_code"] as? Int) {
          harnessSessions[idx].exitCode = exitCode
        }
      } else {
        await refreshHarnessRunDetail(runId: eventRunId)
      }
      let summaryText = (payload["summary"] as? String) ?? (newStateRaw.isEmpty ? "会话状态更新" : "状态 → \(newStateRaw)")
      recordLiveEvent(summaryText)

    case "tool.start":
      let toolName = (payload["toolName"] as? String) ?? (payload["tool"] as? String) ?? (payload["name"] as? String) ?? "tool"
      recordLiveEvent("开始执行工具 \(toolName)")

    case "tool.end":
      let toolName = (payload["toolName"] as? String) ?? (payload["tool"] as? String) ?? (payload["name"] as? String) ?? "tool"
      let isError = (payload["isError"] as? Bool) ?? (payload["is_error"] as? Bool) ?? false
      recordLiveEvent("工具 \(toolName) \(isError ? "执行失败" : "完成")")

    case "board.posted":
      if let msgObj = payload["message"] ?? (payload["msgId"] != nil || payload["msg_id"] != nil ? payload : nil),
         let mData = try? JSONSerialization.data(withJSONObject: msgObj),
         let decoded = try? JSONDecoder().decode(HarnessBoardMessage.self, from: mData) {
        if !harnessBoardMessages.contains(where: { $0.msgId == decoded.msgId }) {
          harnessBoardMessages.append(decoded)
        }
      } else {
        await refreshHarnessRunDetail(runId: eventRunId)
      }
      let bodyPreview = (payload["body"] as? String) ?? (payload["topic"] as? String) ?? "协作面板新消息"
      recordLiveEvent(String(bodyPreview.prefix(100)))

    case "task.updated":
      if let taskObj = payload["task"] ?? (payload["taskId"] != nil || payload["task_id"] != nil ? payload : nil),
         let tData = try? JSONSerialization.data(withJSONObject: taskObj),
         let decoded = try? JSONDecoder().decode(HarnessTask.self, from: tData) {
        if let idx = harnessTasks.firstIndex(where: { $0.taskId == decoded.taskId }) {
          harnessTasks[idx] = decoded
        } else {
          harnessTasks.append(decoded)
        }
      } else {
        await refreshHarnessRunDetail(runId: eventRunId)
      }
      let title = (payload["title"] as? String) ?? (payload["status"] as? String) ?? "任务状态更新"
      recordLiveEvent(title)

    case "run.state":
      let newStateRaw = (payload["state"] as? String) ?? ""
      if let parsed = HarnessRunState(rawValue: newStateRaw),
         let idx = harnessRuns.firstIndex(where: { $0.runId == eventRunId }) {
        harnessRuns[idx].state = parsed
      } else {
        await refreshHarnessRunDetail(runId: eventRunId)
      }
      recordLiveEvent("Run 状态 → \(newStateRaw.isEmpty ? "updated" : newStateRaw)")

    case "approval.required":
      let toolName = (payload["toolName"] as? String) ?? (payload["tool"] as? String) ?? "高危操作"
      let reason = (payload["reason"] as? String) ?? (payload["summary"] as? String) ?? "需要人工放行"
      let approval = HarnessApprovalEvent(
        id: eventId ?? UUID().uuidString,
        runId: eventRunId,
        sessionId: sessionId,
        toolName: toolName,
        reason: reason,
        receivedAt: Date()
      )
      pendingApprovals.insert(approval, at: 0)
      if pendingApprovals.count > 40 {
        pendingApprovals = Array(pendingApprovals.prefix(40))
      }
      recordLiveEvent("待审批：\(toolName) · \(reason)")
      showToast("需要审批：\(toolName)")

    case "session_updated", "run_updated":
      let summary = (payload["summary"] as? String) ?? (payload["message"] as? String) ?? (payload["text"] as? String) ?? dataString
      recordLiveEvent(summary)
      await refreshHarnessRunDetail(runId: eventRunId)

    default:
      let summary = (payload["summary"] as? String) ?? (payload["message"] as? String) ?? (payload["text"] as? String) ?? dataString
      recordLiveEvent(summary)
    }
  }

  public func stopHarnessEventStream() {
    harnessStreamTask?.cancel()
    harnessStreamTask = nil
  }

  public func fetchSessionDiff(sessionId: String, baseRef: String? = nil) async -> HarnessDiffResponse? {
    let cleanSess = sessionId.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !cleanSess.isEmpty, isCoreAPIConfigured else { return nil }
    let query = baseRef.flatMap { $0.isEmpty ? nil : [URLQueryItem(name: "baseRef", value: $0)] } ?? []
    do {
      let data = try await performCoreRequest(method: "GET", segments: ["api", "harness", "sessions", cleanSess, "diff"], query: query)
      guard let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return nil }
      let rawFiles = (obj["files"] as? [[String: Any]]) ?? []
      let files = rawFiles.compactMap { f -> HarnessDiffFile? in
        guard let path = f["path"] as? String else { return nil }
        return HarnessDiffFile(
          path: path,
          status: (f["status"] as? String) ?? "modified",
          additions: (f["additions"] as? Int) ?? 0,
          deletions: (f["deletions"] as? Int) ?? 0,
          oldPath: f["oldPath"] as? String
        )
      }
      let res = HarnessDiffResponse(
        sessionId: (obj["sessionId"] as? String) ?? cleanSess,
        runId: (obj["runId"] as? String) ?? "",
        worktreePath: (obj["worktreePath"] as? String) ?? "",
        branch: obj["branch"] as? String,
        baseSha: (obj["baseSha"] as? String) ?? "",
        headSha: (obj["headSha"] as? String) ?? "",
        diffIdentity: (obj["diffIdentity"] as? String) ?? "",
        files: files,
        unifiedDiff: (obj["unifiedDiff"] as? String) ?? (obj["diff"] as? String) ?? ""
      )
      sessionDiffs[cleanSess] = res
      await fetchDiffNotes(sessionId: cleanSess)
      return res
    } catch {
      appendAudit("拉取会话 \(cleanSess) Diff 失败：\(error.localizedDescription)")
      return nil
    }
  }

  public func fetchDiffNotes(sessionId: String) async {
    let cleanSess = sessionId.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !cleanSess.isEmpty, isCoreAPIConfigured else { return }
    do {
      let data = try await performCoreRequest(method: "GET", segments: ["api", "harness", "sessions", cleanSess, "diff-notes"])
      guard let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
            let arr = (obj["notes"] as? [[String: Any]]) ?? (obj["items"] as? [[String: Any]]) else { return }
      sessionDiffNotes[cleanSess] = arr.compactMap(Self.parseDiffNote)
    } catch {
      appendAudit("拉取 Diff 批注失败：\(error.localizedDescription)")
    }
  }

  @discardableResult
  public func addDiffNote(
    sessionId: String,
    filePath: String,
    startLine: Int,
    endLine: Int,
    body: String,
    diffIdentity: String? = nil
  ) async -> HarnessDiffNote? {
    let cleanSess = sessionId.trimmingCharacters(in: .whitespacesAndNewlines)
    let cleanPath = filePath.trimmingCharacters(in: .whitespacesAndNewlines)
    let cleanBody = body.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !cleanSess.isEmpty, !cleanPath.isEmpty, !cleanBody.isEmpty, startLine >= 1, endLine >= startLine, isCoreAPIConfigured else {
      return nil
    }
    var payload: [String: Any] = [
      "filePath": cleanPath,
      "startLine": startLine,
      "endLine": endLine,
      "body": cleanBody,
    ]
    if let diffIdentity, !diffIdentity.isEmpty {
      payload["diffIdentity"] = diffIdentity
    }
    do {
      let data = try await performCoreRequest(
        method: "POST",
        segments: ["api", "harness", "sessions", cleanSess, "diff-notes"],
        jsonBody: payload
      )
      if let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
         let noteObj = (obj["note"] as? [String: Any]) ?? (obj["noteId"] != nil ? obj : nil),
         let parsed = Self.parseDiffNote(noteObj) {
        var list = sessionDiffNotes[cleanSess] ?? []
        list.append(parsed)
        sessionDiffNotes[cleanSess] = list
        showToast("已保存行区间批注")
        return parsed
      }
      await fetchDiffNotes(sessionId: cleanSess)
      return sessionDiffNotes[cleanSess]?.last
    } catch {
      appendAudit("添加 Diff 批注失败：\(error.localizedDescription)")
      showToast("添加批注失败：\(error.localizedDescription)")
      return nil
    }
  }

  @discardableResult
  public func sendDiffNotes(sessionId: String, noteIds: [String]? = nil) async -> Bool {
    let cleanSess = sessionId.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !cleanSess.isEmpty, isCoreAPIConfigured else { return false }
    var payload: [String: Any] = [:]
    if let noteIds, !noteIds.isEmpty {
      payload["noteIds"] = noteIds
    }
    do {
      _ = try await performCoreRequest(
        method: "POST",
        segments: ["api", "harness", "sessions", cleanSess, "diff-notes", "send"],
        jsonBody: payload
      )
      await fetchDiffNotes(sessionId: cleanSess)
      appendAudit("已将 Diff 批注回发给会话 \(cleanSess)")
      showToast("已将批注发送给 Agent 处理")
      return true
    } catch {
      appendAudit("回发 Diff 批注失败：\(error.localizedDescription)")
      showToast("回发批注失败：\(error.localizedDescription)")
      return false
    }
  }

  private static func parseDiffNote(_ row: [String: Any]) -> HarnessDiffNote? {
    let noteId = (row["noteId"] as? String) ?? (row["note_id"] as? String) ?? (row["id"] as? String) ?? ""
    let sessionId = (row["sessionId"] as? String) ?? (row["session_id"] as? String) ?? ""
    let filePath = (row["filePath"] as? String) ?? (row["file_path"] as? String) ?? ""
    let body = (row["body"] as? String) ?? ""
    guard !noteId.isEmpty, !filePath.isEmpty else { return nil }
    let startLine = (row["startLine"] as? Int) ?? (row["start_line"] as? Int) ?? 1
    let endLine = (row["endLine"] as? Int) ?? (row["end_line"] as? Int) ?? startLine
    return HarnessDiffNote(
      noteId: noteId,
      sessionId: sessionId,
      worktreeId: (row["worktreeId"] as? String) ?? (row["worktree_id"] as? String),
      diffIdentity: (row["diffIdentity"] as? String) ?? (row["diff_identity"] as? String),
      filePath: filePath,
      startLine: startLine,
      endLine: endLine,
      body: body,
      status: (row["status"] as? String) ?? "pending",
      createdAt: (row["createdAt"] as? Int64) ?? (row["created_at"] as? Int64),
      sentAt: (row["sentAt"] as? Int64) ?? (row["sent_at"] as? Int64)
    )
  }

  public func refreshHarnessState() async {
    guard isCoreAPIConfigured else { return }
    do {
      let data = try await performCoreRequest(method: "GET", segments: ["api", "harness", "runs"])
      let decoder = JSONDecoder()
      if let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] {
        var foundSessions = false
        for key in ["runs", "items"] {
          if let arr = obj[key], let arrData = try? JSONSerialization.data(withJSONObject: arr),
             let decoded = try? decoder.decode([HarnessRun].self, from: arrData) {
            harnessRuns = decoded
            break
          }
        }
        if let arr = obj["sessions"], let arrData = try? JSONSerialization.data(withJSONObject: arr),
           let decoded = try? decoder.decode([HarnessSession].self, from: arrData) {
          harnessSessions = decoded
          foundSessions = true
        }
        for key in ["boardMessages", "board_messages"] {
          if let arr = obj[key], let arrData = try? JSONSerialization.data(withJSONObject: arr),
             let decoded = try? decoder.decode([HarnessBoardMessage].self, from: arrData) {
            harnessBoardMessages = decoded
            break
          }
        }
        if let arr = obj["tasks"], let arrData = try? JSONSerialization.data(withJSONObject: arr),
           let decoded = try? decoder.decode([HarnessTask].self, from: arrData) {
          harnessTasks = decoded
        }
        if !foundSessions, let firstRun = harnessRuns.first {
          await refreshHarnessRunDetail(runId: firstRun.runId)
        }
      } else if let directRuns = try? decoder.decode([HarnessRun].self, from: data) {
        harnessRuns = directRuns
        if let firstRun = harnessRuns.first {
          await refreshHarnessRunDetail(runId: firstRun.runId)
        }
      }
    } catch {
      appendAudit("刷新 Harness 状态失败：\(error.localizedDescription)")
    }
  }

  private func refreshHarnessRunDetail(runId: String) async {
    guard isCoreAPIConfigured else { return }
    guard let data = try? await performCoreRequest(method: "GET", segments: ["api", "harness", "runs", runId]),
          let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return }
    let decoder = JSONDecoder()
    if let arr = obj["sessions"], let arrData = try? JSONSerialization.data(withJSONObject: arr),
       let decoded = try? decoder.decode([HarnessSession].self, from: arrData) {
      harnessSessions = decoded
    }
    for key in ["boardMessages", "board_messages"] {
      if let arr = obj[key], let arrData = try? JSONSerialization.data(withJSONObject: arr),
         let decoded = try? decoder.decode([HarnessBoardMessage].self, from: arrData) {
        harnessBoardMessages = decoded
        break
      }
    }
    if let arr = obj["tasks"], let arrData = try? JSONSerialization.data(withJSONObject: arr),
       let decoded = try? decoder.decode([HarnessTask].self, from: arrData) {
      harnessTasks = decoded
    }
  }

  @discardableResult
  public func addAgentToBoard(
    runId: String,
    specId: String,
    runtimeId: String,
    model: String? = nil,
    prompt: String? = nil,
    standby: Bool = false,
    cwd: String? = nil,
    workspaceMode: String? = nil
  ) async -> Bool {
    let cleanRun = runId.trimmingCharacters(in: .whitespacesAndNewlines)
    let cleanSpec = specId.trimmingCharacters(in: .whitespacesAndNewlines)
    let cleanRuntime = runtimeId.trimmingCharacters(in: .whitespacesAndNewlines)
    let cleanPrompt = prompt?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    guard !cleanRun.isEmpty, !cleanSpec.isEmpty, !cleanRuntime.isEmpty, isCoreAPIConfigured else {
      return false
    }
    guard !cleanPrompt.isEmpty || standby else {
      showToast("请填写初始任务 Prompt，或显式勾选「待命模式」后再加入 Agent")
      return false
    }
    if let pending = specSyncTailTasks[cleanSpec]?.task {
      _ = await pending.value
    }
    var payload: [String: Any] = [
      "specId": cleanSpec,
      "runtimeId": cleanRuntime,
      "source": "owner_ui",
      "auto_start": !cleanPrompt.isEmpty && !standby,
    ]
    if !cleanPrompt.isEmpty {
      payload["prompt"] = cleanPrompt
    }
    if let cwd = cwd?.trimmingCharacters(in: .whitespacesAndNewlines), !cwd.isEmpty {
      payload["cwd"] = cwd
    }
    if let workspaceMode = workspaceMode?.trimmingCharacters(in: .whitespacesAndNewlines), !workspaceMode.isEmpty {
      payload["workspace_mode"] = workspaceMode
    }
    if let cleanModel = model?.trimmingCharacters(in: .whitespacesAndNewlines), !cleanModel.isEmpty {
      payload["model"] = cleanModel
    }
    do {
      let data = try await performCoreRequest(
        method: "POST",
        segments: ["api", "harness", "runs", cleanRun, "agents"],
        jsonBody: payload
      )
      let decoder = JSONDecoder()
      if let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] {
        if let sessObj = obj["session"], !(sessObj is NSNull),
           let sData = try? JSONSerialization.data(withJSONObject: sessObj),
           let sess = try? decoder.decode(HarnessSession.self, from: sData),
           !sess.sessionId.isEmpty {
          upsertHarnessSession(sess)
        } else if let arr = obj["sessions"],
                  let aData = try? JSONSerialization.data(withJSONObject: arr),
                  let list = try? decoder.decode([HarnessSession].self, from: aData) {
          for sess in list where !sess.sessionId.isEmpty {
            upsertHarnessSession(sess)
          }
        }
      }
      appendAudit("已向协作面板 \(cleanRun) 添加 Agent \(cleanSpec)（runtime=\(cleanRuntime)）")
      showToast("已将 Agent 加入当前协作面板")
      return true
    } catch {
      appendAudit("添加 Agent \(cleanSpec) 失败：\(error.localizedDescription)")
      showToast("添加 Agent 失败：\(error.localizedDescription)")
      return false
    }
  }

  @discardableResult
  public func steerSession(sessionId: String, message: String, action: String) async -> Bool {
    let cleanSess = sessionId.trimmingCharacters(in: .whitespacesAndNewlines)
    let cleanAction = action.trimmingCharacters(in: .whitespacesAndNewlines)
    let cleanMsg = message.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !cleanSess.isEmpty, !cleanAction.isEmpty, isCoreAPIConfigured else { return false }
    let payload: [String: Any] = [
      "message": cleanMsg,
      "action": cleanAction,
    ]
    do {
      let data = try await performCoreRequest(
        method: "POST",
        segments: ["api", "harness", "sessions", cleanSess, "steer"],
        jsonBody: payload
      )
      if let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
         let sessObj = obj["session"], !(sessObj is NSNull),
         let sData = try? JSONSerialization.data(withJSONObject: sessObj),
         let sess = try? JSONDecoder().decode(HarnessSession.self, from: sData),
         !sess.sessionId.isEmpty {
        upsertHarnessSession(sess)
      }
      appendAudit("已向会话 \(cleanSess) 发送干预指令（action=\(cleanAction)）")
      showToast("已下发会话干预指令")
      return true
    } catch {
      appendAudit("干预会话 \(cleanSess) 失败：\(error.localizedDescription)")
      showToast("干预会话失败：\(error.localizedDescription)")
      return false
    }
  }

  @discardableResult
  public func switchSessionModel(sessionId: String, model: String) async -> Bool {
    let cleanSess = sessionId.trimmingCharacters(in: .whitespacesAndNewlines)
    let cleanModel = model.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !cleanSess.isEmpty, !cleanModel.isEmpty, isCoreAPIConfigured else { return false }
    let payload: [String: Any] = ["model": cleanModel]
    do {
      let data = try await performCoreRequest(
        method: "POST",
        segments: ["api", "harness", "sessions", cleanSess, "model"],
        jsonBody: payload
      )
      if let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
         let sessObj = obj["session"], !(sessObj is NSNull),
         let sData = try? JSONSerialization.data(withJSONObject: sessObj),
         let sess = try? JSONDecoder().decode(HarnessSession.self, from: sData),
         !sess.sessionId.isEmpty {
        upsertHarnessSession(sess)
      } else if let idx = harnessSessions.firstIndex(where: { $0.sessionId == cleanSess }) {
        harnessSessions[idx].model = cleanModel
      }
      appendAudit("会话 \(cleanSess) 模型已热切换为 \(cleanModel)")
      showToast("模型已热切换为 \(cleanModel)")
      return true
    } catch {
      appendAudit("切换模型 \(cleanModel) 失败：\(error.localizedDescription)")
      showToast("切换模型失败：\(error.localizedDescription)")
      return false
    }
  }

  @discardableResult
  public func stopHarnessRun(runId: String) async -> Bool {
    let cleanRun = runId.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !cleanRun.isEmpty, isCoreAPIConfigured else { return false }
    do {
      let data = try await performCoreRequest(
        method: "POST",
        segments: ["api", "harness", "runs", cleanRun, "stop"],
        jsonBody: ["reason": "owner_ui_stop"]
      )
      if let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
         let runObj = obj["run"], !(runObj is NSNull),
         let rData = try? JSONSerialization.data(withJSONObject: runObj),
         let updatedRun = try? JSONDecoder().decode(HarnessRun.self, from: rData),
         !updatedRun.runId.isEmpty {
        if let idx = harnessRuns.firstIndex(where: { $0.runId == updatedRun.runId }) {
          harnessRuns[idx] = updatedRun
        }
      } else if let idx = harnessRuns.firstIndex(where: { $0.runId == cleanRun }) {
        harnessRuns[idx].state = .stopped
        harnessRuns[idx].outboxFrozen = true
      }
      for idx in harnessSessions.indices where harnessSessions[idx].runId == cleanRun {
        harnessSessions[idx].state = .stopped
      }
      appendAudit("已一键停止 Harness 运行 \(cleanRun) 并冻结 Outbox")
      showToast("已停止当前运行并冻结外发队列")
      return true
    } catch {
      appendAudit("停止运行 \(cleanRun) 失败：\(error.localizedDescription)")
      showToast("停止运行失败：\(error.localizedDescription)")
      return false
    }
  }

  private func upsertHarnessSession(_ session: HarnessSession) {
    if let idx = harnessSessions.firstIndex(where: { $0.sessionId == session.sessionId }) {
      harnessSessions[idx] = session
    } else {
      harnessSessions.insert(session, at: 0)
    }
  }

  private func performCoreRequest(
    method: String,
    segments: [String],
    query: [URLQueryItem] = [],
    jsonBody: [String: Any]? = nil
  ) async throws -> Data {
    guard let base = Self.validatedLoopbackURL(coreBaseURL),
          let token = bearerToken, !token.isEmpty else {
      throw CoreReadError.missingToken
    }
    guard var comps = URLComponents(url: base, resolvingAgainstBaseURL: false) else {
      throw CoreReadError.invalidOrigin
    }
    let unreserved = CharacterSet(charactersIn: "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-._~")
    var encoded: [String] = []
    for seg in segments {
      guard !seg.isEmpty, seg != ".", seg != "..",
            let part = seg.addingPercentEncoding(withAllowedCharacters: unreserved) else {
        throw CoreReadError.badResponse
      }
      encoded.append(part)
    }
    comps.percentEncodedPath = "/" + encoded.joined(separator: "/")
    if !query.isEmpty {
      comps.queryItems = query
    }
    guard let url = comps.url else { throw CoreReadError.badResponse }
    var req = URLRequest(url: url)
    req.httpMethod = method
    req.setValue(token, forHTTPHeaderField: "X-SupaMec-Token")
    req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
    req.setValue("application/json", forHTTPHeaderField: "Accept")
    if let jsonBody {
      req.httpBody = try JSONSerialization.data(withJSONObject: jsonBody)
      req.setValue("application/json", forHTTPHeaderField: "Content-Type")
    }
    let (data, response) = try await apiSession.data(for: req)
    guard let http = response as? HTTPURLResponse else {
      throw CoreReadError.badResponse
    }
    switch http.statusCode {
    case 200...299:
      return data
    case 401, 403:
      throw CoreReadError.forbidden
    case 404:
      throw CoreReadError.missing
    default:
      throw CoreReadError.badStatus(http.statusCode)
    }
  }

  /// Parses conversational input: "忘掉 xxx" forgets matching sentence; otherwise remembers and infers section.
  public func submitMemoryInput(_ raw: String) {
    let text = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !text.isEmpty else { return }

    let forgetPrefixes = ["忘掉", "忘记", "删除记忆"]
    for prefix in forgetPrefixes where text.hasPrefix(prefix) {
      let kw = String(text.dropFirst(prefix.count))
        .trimmingCharacters(in: CharacterSet.whitespacesAndNewlines.union(CharacterSet(charactersIn: "：:")))
        .lowercased()
      if !kw.isEmpty, let hit = memorySentences.first(where: { $0.text.lowercased().contains(kw) }) {
        deleteMemorySentence(hit.id, label: "已忘掉：\(String(hit.text.prefix(16)))…")
        return
      }
    }

    var cleaned = text
    for p in ["请记住", "记住"] where cleaned.hasPrefix(p) {
      cleaned = String(cleaned.dropFirst(p.count))
        .trimmingCharacters(in: CharacterSet.whitespacesAndNewlines.union(CharacterSet(charactersIn: "：:")))
    }
    guard !cleaned.isEmpty else { return }

    let section: MemorySectionKind
    if cleaned.contains("时段") || cleaned.contains("每天") || cleaned.contains("每周") || cleaned.contains("作息") || cleaned.contains("开发机") || cleaned.contains("早报") || cleaned.contains("晚报") {
      section = .rhythm
    } else if cleaned.contains("语气") || cleaned.contains("风格") || cleaned.contains("简洁") || cleaned.contains("回复") || cleaned.contains("周报") || cleaned.contains("不要") || cleaned.contains("避免") || cleaned.contains("偏好") || cleaned.contains("习惯") {
      section = .style
    } else {
      section = .focus
    }
    let normalized = cleaned.hasSuffix("。") ? cleaned : "\(cleaned)。"
    let item = MemorySentence(
      id: "ms_\(UUID().uuidString.prefix(6).lowercased())",
      section: section,
      text: String(normalized.prefix(240)),
      source: "刚刚通过指令记住",
      updatedAt: Date()
    )
    memorySentences.append(item)
    syncMemoryMarkdownToDisk()
    flashSentenceId = item.id
    showToast("已记住并写入 Memory.md")
    Task { @MainActor [weak self] in
      try? await Task.sleep(nanoseconds: 1_400_000_000)
      if self?.flashSentenceId == item.id { self?.flashSentenceId = nil }
    }
  }

  public func editMemorySentence(_ id: String, text: String) {
    let cleaned = text.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !cleaned.isEmpty, let idx = memorySentences.firstIndex(where: { $0.id == id }) else { return }
    memorySentences[idx].text = String(cleaned.prefix(240))
    memorySentences[idx].source = "手动修改"
    memorySentences[idx].updatedAt = Date()
    syncMemoryMarkdownToDisk()
    showToast("已更新并写入 Memory.md")
  }

  public func deleteMemorySentence(_ id: String, label: String = "已忘掉该条记忆") {
    guard let removed = memorySentences.first(where: { $0.id == id }) else { return }
    memorySentences.removeAll { $0.id == id }
    syncMemoryMarkdownToDisk()
    undoMemoryTask?.cancel()
    pendingMemoryUndo = SuperUndoMemory(item: removed, message: label)
    undoMemoryTask = Task { @MainActor [weak self] in
      try? await Task.sleep(nanoseconds: 5_000_000_000)
      if !Task.isCancelled, self?.pendingMemoryUndo?.item.id == removed.id {
        self?.pendingMemoryUndo = nil
      }
    }
  }

  public func undoDeleteMemory() {
    undoMemoryTask?.cancel()
    guard let pending = pendingMemoryUndo else { return }
    pendingMemoryUndo = nil
    if !memorySentences.contains(where: { $0.id == pending.item.id }) {
      memorySentences.append(pending.item)
      syncMemoryMarkdownToDisk()
      showToast("已恢复记忆")
    }
  }

  public func saveRawMarkdown(fileName: String, content: String) {
    guard ["Identity.md", "Soul.md", "Memory.md"].contains(fileName) else { return }
    if fileName == "Identity.md" { identityMarkdown = content }
    else if fileName == "Soul.md" { soulMarkdown = content }
    else { memoryMarkdown = content }
    try? writeText(content, to: rootURL.appendingPathComponent(fileName))
    profile.lastOrganizedAt = Date()
    persistJSON(profile, file: "profile.json")
    showToast("已保存 ~/.superagent/\(fileName)")
  }

  private func syncMemoryMarkdownToDisk() {
    var lines = [
      "# Memory.md",
      "",
      "<!-- 仅存本机私有笔记，由 Active Memory 自动整理；禁止直接作为 WAL 外发依据 -->",
      "",
    ]
    for sec in MemorySectionKind.allCases {
      let rows = memorySentences.filter { $0.section == sec }
      guard !rows.isEmpty else { continue }
      lines.append("## \(sec.heading)")
      for r in rows { lines.append("- \(r.text)") }
      lines.append("")
    }
    memoryMarkdown = lines.joined(separator: "\n").trimmingCharacters(in: .newlines) + "\n"
    try? writeText(memoryMarkdown, to: rootURL.appendingPathComponent("Memory.md"))
    if demoMode || !memorySentences.isEmpty {
      persistJSON(memorySentences, file: "memory-sentences.json")
    }
  }

  // MARK: - Vault (Zero-Exposure Masked Credentials in macOS Keychain; 0600 metadata only)

  public func addVaultSecret(name: String, kind: VaultSecretKind, scope: String, rawSecret: String) {
    let n = name.trimmingCharacters(in: .whitespacesAndNewlines)
    let raw = rawSecret.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !n.isEmpty, !raw.isEmpty else { return }
    let tail = raw.count >= 4 ? String(raw.suffix(4)) : "••••"
    let sc = scope.trimmingCharacters(in: .whitespacesAndNewlines)
    let entry = VaultSecret(
      id: "vk_\(UUID().uuidString.prefix(6).lowercased())",
      name: String(n.prefix(48)),
      kind: kind,
      masked: "\(kind.rawValue)_••••••••••\(tail)",
      scope: sc.isEmpty ? "仅授权主机代理层注入" : String(sc.prefix(80)),
      lastUsedAt: Date(),
      expiresLabel: "macOS Keychain 存储（模型不可见）"
    )
    do {
      try storeRawSecretProtected(id: entry.id, value: raw)
      vault.insert(entry, at: 0)
      persistVaultMetadata()
      showToast("凭证已脱敏存入 macOS Keychain（模型不可见）")
    } catch {
      appendAudit("Vault 写入 Keychain 失败（\(entry.id)）：\(error.localizedDescription)")
      showToast("存入 Keychain 失败：\(error.localizedDescription)")
    }
  }

  public func deleteVaultSecret(_ id: String) {
    vault.removeAll { $0.id == id }
    persistVaultMetadata()
    removeRawSecretProtected(id: id)
    showToast("已从 Vault 及 Keychain 移除凭证")
  }

  public func rawVaultSecret(for id: String) -> String? {
    try? vaultStorage.getSecret(forKey: id)
  }

  private func persistVaultMetadata() {
    persistJSON(vault, file: "vault.json", posixMode: 0o600)
  }

  private func storeRawSecretProtected(id: String, value: String) throws {
    try vaultStorage.setSecret(value, forKey: id)
  }

  private func removeRawSecretProtected(id: String) {
    try? vaultStorage.deleteSecret(forKey: id)
  }

  private func migrateLegacyVaultSecretsIfPresent() {
    let legacyURL = rootURL.appendingPathComponent(".vault-secrets.json")
    guard fm.fileExists(atPath: legacyURL.path) else { return }
    do {
      let migratedKeys = try VaultMigration.migratePlaintextSecretsIfPresent(at: legacyURL, into: vaultStorage)
      if !migratedKeys.isEmpty {
        appendAudit("已将 \(migratedKeys.count) 条旧版 .vault-secrets.json 凭证迁移至 Keychain 并安全擦除明文文件")
      } else {
        appendAudit("已安全擦除空的旧版 .vault-secrets.json 文件")
      }
    } catch {
      appendAudit("迁移旧版 .vault-secrets.json 失败（fail-closed，拒绝降级写盘）：\(error.localizedDescription)")
    }
  }

  // MARK: - Local macOS CLI Auto-Detection (Non-Blocking)

  public func probeLocalCLIs() async {
    let home = fm.homeDirectoryForCurrentUser.path
    let candidates: [(preset: CliPreset, names: [String])] = [
      (.claude, ["\(home)/.local/bin/claude", "/opt/homebrew/bin/claude", "/usr/local/bin/claude"]),
      (.codex, ["\(home)/.nvm/versions/node/v24.15.0/bin/codex", "/opt/homebrew/bin/codex", "/usr/local/bin/codex"]),
      (.opencode, ["\(home)/.nvm/versions/node/v24.15.0/bin/opencode", "\(home)/.opencode/bin/opencode", "/opt/homebrew/bin/opencode", "/usr/local/bin/opencode"]),
    ]
    let pathDirs = (ProcessInfo.processInfo.environment["PATH"] ?? "").split(separator: ":").map(String.init)
    var nvmBins: [String] = []
    let nvmRoot = "\(home)/.nvm/versions/node"
    if let versions = try? fm.contentsOfDirectory(atPath: nvmRoot) {
      nvmBins = versions.sorted().reversed().map { "\(nvmRoot)/\($0)/bin" }
    }

    let found: [CliPreset: String] = await Task.detached(priority: .utility) {
      let localFM = FileManager.default
      var map: [CliPreset: String] = [:]
      for (preset, explicit) in candidates {
        let binName = preset.rawValue
        let dynamicPaths = (pathDirs + nvmBins).map { "\($0)/\(binName)" }
        for path in explicit + dynamicPaths {
          if localFM.isExecutableFile(atPath: path) {
            map[preset] = path
            break
          }
        }
      }
      return map
    }.value

    for i in runtimes.indices where runtimes[i].hostId == "local" {
      let preset = runtimes[i].preset
      if let path = found[preset] {
        runtimes[i].binaryPath = path
        runtimes[i].detectedOnDisk = true
        runtimes[i].auth = .ok
        runtimes[i].authHint = "已探测到本机可执行文件"
      } else {
        runtimes[i].detectedOnDisk = false
      }
    }
    if demoMode {
      persistJSON(runtimes, file: "runtimes.json")
    }
  }

  // MARK: - Q2 Runtime / Session / Turn / Permission / Stale Operations

  public func syncRouterSeedSnapshots(
    chatEpisodeId: String?,
    chatContextRev: Int?,
    chatKnowledge: KnowledgeSnapshotRef?,
    mrEpisodeId: String?,
    mrContextRev: Int?
  ) {
    var changed = false
    if let idx = sessions.firstIndex(where: { $0.id == "sess_lin_local" && $0.origin == .router }) {
      if sessions[idx].episodeId == nil, let chatEpisodeId {
        sessions[idx].episodeId = chatEpisodeId
        if !sessions[idx].turns.isEmpty {
          sessions[idx].turns[0].contextRev = chatContextRev ?? 1
        }
        changed = true
      }
      if !sessions[idx].turns.isEmpty, sessions[idx].turns[0].knowledgeSnapshot.isEmpty, let chatKnowledge {
        sessions[idx].turns[0].knowledgeSnapshot = [chatKnowledge]
        changed = true
      }
    }
    if let idx = sessions.firstIndex(where: { $0.id == "sess_mr17_bj02" && $0.origin == .router }) {
      if sessions[idx].episodeId == nil, let mrEpisodeId {
        sessions[idx].episodeId = mrEpisodeId
        if !sessions[idx].turns.isEmpty {
          sessions[idx].turns[0].contextRev = mrContextRev ?? 1
        }
        changed = true
      }
    }
    if changed { persistSessionsAndPermissions() }
  }

  public func reconcileKnowledgeStaleness(revisions: [String: Int], contextRevs: [String: Int]) {
    var changed = false
    for sIdx in sessions.indices {
      let epId = sessions[sIdx].episodeId
      for tIdx in sessions[sIdx].turns.indices {
        var reasons: [String] = []
        for snap in sessions[sIdx].turns[tIdx].knowledgeSnapshot {
          if let latest = revisions[snap.id], latest != snap.rev {
            reasons.append("签名知识「\(snap.id)」已升至 v\(latest)（本轮锁定 v\(snap.rev)）")
          }
        }
        if let epId, let bound = sessions[sIdx].turns[tIdx].contextRev,
           let latestRev = contextRevs[epId], latestRev > bound {
          reasons.append("关联事项收到新消息 rev.\(latestRev)（本轮锁定 rev.\(bound)）")
        }
        if !reasons.isEmpty {
          sessions[sIdx].turns[tIdx].stale = true
          sessions[sIdx].turns[tIdx].staleReason = reasons.joined(separator: "；")
          changed = true
        }
      }
    }
    if changed { persistSessionsAndPermissions() }
  }

  public func toggleRuntimeAuth(_ id: String, auth: RuntimeAuthState) {
    guard let idx = runtimes.firstIndex(where: { $0.id == id }) else { return }
    runtimes[idx].auth = auth
    runtimes[idx].authHint = auth == .ok ? nil : auth == .loginRequired ? "需要通过终端完成 SSO 登录" : "探针离线"
    if demoMode {
      persistJSON(runtimes, file: "runtimes.json")
    }
    appendAudit("运行时 \(id) 状态切换为 \(auth.rawValue)")
    showToast("\(runtimes[idx].name) 状态已更新")
  }

  public func toggleRuntimeHidden(_ id: String) {
    guard let idx = runtimes.firstIndex(where: { $0.id == id }) else { return }
    runtimes[idx].hidden.toggle()
    if demoMode {
      persistJSON(runtimes, file: "runtimes.json")
    }
  }

  public func addHostOrRuntime(hostId: String, hostLabel: String, sshTarget: String?, preset: CliPreset, name: String) {
    let hid = sanitizeFileName(hostId).lowercased()
    guard !hid.isEmpty else { return }
    if !hosts.contains(where: { $0.id == hid }) {
      hosts.append(SuperHost(id: hid, label: hostLabel.isEmpty ? hid : hostLabel, shortLabel: String(hid.prefix(6)), isLocal: false, sshTarget: sshTarget, latencyMs: 24))
      if demoMode {
        persistJSON(hosts, file: "hosts.json")
      }
    }
    let rid = "\(hid):\(preset.rawValue)"
    guard !runtimes.contains(where: { $0.id == rid }) else {
      showToast("运行时 \(rid) 已存在")
      return
    }
    let rt = SuperRuntime(
      id: rid,
      hostId: hid,
      preset: preset,
      name: name.isEmpty ? preset.defaultName : name,
      version: "acp",
      binaryPath: nil,
      detectedOnDisk: false,
      channel: .acp,
      auth: .ok,
      authHint: sshTarget.map { "SSH: \($0)" },
      hidden: false,
      recentCwds: ["/srv/repos"],
      capabilities: [
        RuntimeCapability(name: "ACP JSON-RPC", enforcement: .hard, note: "stdio over SSH"),
        RuntimeCapability(name: "工具审批拦截", enforcement: .approval, note: "仅下发 allow_once"),
      ]
    )
    runtimes.append(rt)
    if demoMode {
      persistJSON(runtimes, file: "runtimes.json")
    }
    appendAudit("新增运行时槽 \(rid)")
    showToast("已接入 \(rid)")
  }

  /// Atomic Session + Turn #1 creation (zero zombie sessions per Opus consensus).
  @discardableResult
  public func createSession(
    runtimeId: String,
    cwd: String,
    prompt: String,
    sandbox: SandboxMode = .readOnly,
    worktreeBranch: String = "",
    episodeId: String? = nil,
    episodeTitle: String? = nil,
    knowledgeSnapshot: [KnowledgeSnapshotRef] = [],
    contextRev: Int? = nil,
    origin: SessionOrigin = .userDock,
    parentSessionId: String? = nil,
    liveMode: Bool = false
  ) -> SuperSession? {
    let cleanCwd = cwd.trimmingCharacters(in: .whitespacesAndNewlines)
    let cleanPrompt = prompt.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !cleanCwd.isEmpty, !cleanPrompt.isEmpty,
          let rtIdx = runtimes.firstIndex(where: { $0.id == runtimeId }),
          runtimes[rtIdx].auth == .ok else { return nil }
    let rt = runtimes[rtIdx]
    if !rt.recentCwds.contains(cleanCwd) { runtimes[rtIdx].recentCwds.insert(cleanCwd, at: 0) }

    // Opus #9: unattached sessions MUST inject empty knowledgeSnapshot
    let lockedSnap = episodeId == nil ? [] : knowledgeSnapshot
    let now = Date()
    let sessId = "sess_\(UUID().uuidString.prefix(8).lowercased())"
    let turnId = "turn_\(UUID().uuidString.prefix(8).lowercased())"
    let branch = worktreeBranch.trimmingCharacters(in: .whitespacesAndNewlines)
    let title = episodeTitle.map { "\($0.components(separatedBy: "·").last?.trimmingCharacters(in: .whitespaces) ?? $0) · \(rt.name)" }
      ?? String(cleanPrompt.prefix(24))
    let useLive = liveMode && rt.hostId == "local" && rt.detectedOnDisk && rt.binaryPath != nil

    let turn = SuperTurn(
      id: turnId,
      sessionId: sessId,
      seq: 1,
      prompt: cleanPrompt,
      contextRev: episodeId == nil ? nil : (contextRev ?? 1),
      knowledgeSnapshot: lockedSnap,
      stale: false,
      staleReason: nil,
      status: "running",
      enforcement: rt.preset == .codex && sandbox == .readOnly ? .hard : .approval,
      steps: [
        TurnStep(
          id: UUID().uuidString,
          at: now,
          ok: true,
          text: useLive
            ? "启动本机真实 \(rt.name) 进程 @ \(cleanCwd)"
            : (episodeId != nil
              ? "已通过 \(rt.channel.rawValue.uppercased()) 创建 Session 与 Turn #1（锁定 \(lockedSnap.count) 条签名知识）"
              : "已创建直连 Session 与 Turn #1（未关联待办事项，knowledgeSnapshot 为空）")
        ),
      ],
      response: nil,
      permission: nil,
      artifacts: [],
      startedAt: now,
      finishedAt: nil
    )

    let session = SuperSession(
      id: sessId,
      title: title,
      runtimeId: runtimeId,
      specId: nil,
      episodeId: episodeId,
      episodeTitle: episodeTitle,
      parentSessionId: parentSessionId,
      cwd: cleanCwd,
      worktree: branch.isEmpty ? nil : WorktreeInfo(branch: branch, path: "\(cleanCwd)/.worktrees/\(branch.replacingOccurrences(of: "/", with: "-"))"),
      nativeSessionId: "\(rt.preset == .claude ? "cc" : "thr")_\(UUID().uuidString.prefix(10).lowercased())",
      status: .working,
      link: .attached,
      ptyAttachable: true,
      ptyNeedsOtp: false,
      origin: origin,
      sandbox: sandbox,
      isLiveMode: useLive,
      diffAdded: 0,
      diffRemoved: 0,
      diffLines: [],
      diffComments: [],
      hubApprovalCache: [],
      turns: [turn],
      ptyLog: [
        PtyLogLine(id: UUID().uuidString, at: now, kind: "sys", text: "[\(useLive ? "live-cli" : rt.channel.rawValue)] session/new @ \(rt.hostId):\(cleanCwd) (\(sandbox.rawValue))"),
        PtyLogLine(id: UUID().uuidString, at: now, kind: "in", text: "> \(cleanPrompt)"),
      ],
      createdAt: now,
      updatedAt: now
    )

    sessions.insert(session, at: 0)
    if demoMode {
      persistJSON(runtimes, file: "runtimes.json")
    }
    persistSessionsAndPermissions()
    appendAudit("原子创建 \(sessId) + Turn #1 (\(runtimeId), origin=\(origin.rawValue)\(useLive ? ", live" : ""))")
    if useLive {
      executeLiveLocalCLI(sessionId: sessId, turnId: turnId, runtime: rt, cwd: cleanCwd, prompt: cleanPrompt)
      return sessions.first(where: { $0.id == sessId }) ?? session
    } else if demoMode {
      scheduleSimulatedTurn(sessionId: sessId, turnId: turnId, runtime: rt, prompt: cleanPrompt, isEphemeral: origin == .agent)
      return session
    } else {
      executeLiveLocalCLI(sessionId: sessId, turnId: turnId, runtime: rt, cwd: cleanCwd, prompt: cleanPrompt)
      return sessions.first(where: { $0.id == sessId }) ?? session
    }
  }

  public func sendTurn(sessionId: String, prompt: String, knowledgeSnapshot: [KnowledgeSnapshotRef] = [], contextRev: Int? = nil) {
    let clean = prompt.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !clean.isEmpty, let sIdx = sessions.firstIndex(where: { $0.id == sessionId }) else { return }
    let sess = sessions[sIdx]
    guard sess.link == .attached, sess.status != .lost,
          let rt = runtimes.first(where: { $0.id == sess.runtimeId }) else { return }

    let now = Date()
    let seq = (sess.turns.last?.seq ?? 0) + 1
    let turnId = "turn_\(UUID().uuidString.prefix(8).lowercased())"
    let lockedSnap = sess.episodeId == nil ? [] : knowledgeSnapshot
    let turn = SuperTurn(
      id: turnId,
      sessionId: sess.id,
      seq: seq,
      prompt: clean,
      contextRev: sess.episodeId == nil ? nil : (contextRev ?? 1),
      knowledgeSnapshot: lockedSnap,
      stale: false,
      staleReason: nil,
      status: "running",
      enforcement: sess.sandbox == .readOnly ? .hard : .approval,
      steps: [TurnStep(id: UUID().uuidString, at: now, ok: true, text: "发出 Turn #\(seq)（锁定 \(lockedSnap.count) 条签名知识）")],
      response: nil,
      permission: nil,
      artifacts: [],
      startedAt: now,
      finishedAt: nil
    )
    sessions[sIdx].turns.append(turn)
    sessions[sIdx].status = .working
    sessions[sIdx].updatedAt = now
    sessions[sIdx].ptyLog.append(PtyLogLine(id: UUID().uuidString, at: now, kind: "in", text: "> [Turn #\(seq)] \(clean)"))
    persistSessionsAndPermissions()

    if sess.isLiveMode && rt.hostId == "local" && rt.binaryPath != nil {
      executeLiveLocalCLI(sessionId: sess.id, turnId: turnId, runtime: rt, cwd: sess.cwd, prompt: clean)
    } else if demoMode {
      scheduleSimulatedTurn(sessionId: sess.id, turnId: turnId, runtime: rt, prompt: clean, isEphemeral: sess.origin == .agent)
    } else {
      executeLiveLocalCLI(sessionId: sess.id, turnId: turnId, runtime: rt, cwd: sess.cwd, prompt: clean)
    }
  }

  /// Hub-owned permission decision: ALWAYS sends "allow_once" (never "allow_always").
  /// Ephemeral child sessions (origin == .agent) strictly reject .session caching!
  @discardableResult
  public func resolvePermission(permissionId: String, decision: PermissionDecision, note: String = "") -> Bool {
    for sIdx in sessions.indices {
      for tIdx in sessions[sIdx].turns.indices {
        guard var perm = sessions[sIdx].turns[tIdx].permission, perm.id == permissionId else { continue }
        if decision == .session && sessions[sIdx].origin == .agent {
          showToast("临时子 Agent 仅允许单次放行或拒绝")
          return false
        }
        let now = Date()
        perm.decision = decision
        perm.decidedAt = now
        perm.note = note.isEmpty ? nil : note
        perm.downstreamSent = decision == .reject ? "deny" : "allow_once"
        sessions[sIdx].turns[tIdx].permission = perm

        if decision == .reject {
          sessions[sIdx].turns[tIdx].status = "interrupted"
          sessions[sIdx].turns[tIdx].finishedAt = now
          sessions[sIdx].turns[tIdx].steps.append(TurnStep(id: UUID().uuidString, at: now, ok: false, text: "本人已拒绝执行\(note.isEmpty ? "" : "（\(note)）")"))
          sessions[sIdx].status = .idle
          sessions[sIdx].updatedAt = now
          sessions[sIdx].ptyLog.append(PtyLogLine(id: UUID().uuidString, at: now, kind: "warn", text: "[acp] permission \(permissionId) denied"))
          persistSessionsAndPermissions()
          appendAudit("审批 \(permissionId): reject (deny)")
          return true
        }

        if decision == .session {
          let key = "\(perm.tool):go test"
          if !sessions[sIdx].hubApprovalCache.contains(key) { sessions[sIdx].hubApprovalCache.append(key) }
          sessions[sIdx].turns[tIdx].steps.append(TurnStep(id: UUID().uuidString, at: now, ok: true, text: "已记录 Hub 本地会话缓存；向下游 CLI 发送 allow_once（永不发 allow_always）"))
          appendAudit("审批 \(permissionId): session(Hub缓存) -> 下游 allow_once")
        } else {
          sessions[sIdx].turns[tIdx].steps.append(TurnStep(id: UUID().uuidString, at: now, ok: true, text: "本人批准「仅本次允许」；向下游 CLI 发送 allow_once"))
          appendAudit("审批 \(permissionId): once -> 下游 allow_once")
        }
        sessions[sIdx].turns[tIdx].status = "running"
        sessions[sIdx].status = .working
        sessions[sIdx].updatedAt = now
        sessions[sIdx].ptyLog.append(PtyLogLine(id: UUID().uuidString, at: now, kind: "ok", text: "[acp] respond_approval \(permissionId) -> allow_once"))
        persistSessionsAndPermissions()

        let sid = sessions[sIdx].id
        let tid = sessions[sIdx].turns[tIdx].id
        let rid = sessions[sIdx].runtimeId
        if demoMode {
          Task { @MainActor [weak self] in
            try? await Task.sleep(nanoseconds: 750_000_000)
            guard let self,
                  let si = self.sessions.firstIndex(where: { $0.id == sid }),
                  let ti = self.sessions[si].turns.firstIndex(where: { $0.id == tid }),
                  self.sessions[si].turns[ti].status == "running" else { return }
            let hash = SuperImageHelper.sha256Short("report:\(sid):\(tid)")
            let doneAt = Date()
            self.sessions[si].turns[ti].status = "completed"
            self.sessions[si].turns[ti].finishedAt = doneAt
            self.sessions[si].turns[ti].steps.append(TurnStep(id: UUID().uuidString, at: doneAt, ok: true, text: "PASS · Demo 竞态单测全绿"))
            self.sessions[si].turns[ti].response = "命令已通过并全部绿灯（--demo）。"
            self.sessions[si].turns[ti].artifacts.append(SuperArtifact(
              id: "art_\(UUID().uuidString.prefix(8).lowercased())",
              turnId: tid,
              kind: "test_report",
              title: "go test -race 报告",
              summary: "14 passed, 0 failed, 0 race (0.42s)",
              sha256: hash,
              uri: "artifact://\(rid)/\(sid)/race.log",
              createdAt: doneAt
            ))
            self.sessions[si].status = .done
            self.sessions[si].updatedAt = doneAt
            self.sessions[si].ptyLog.append(PtyLogLine(id: UUID().uuidString, at: doneAt, kind: "ok", text: "ok   pkg/retry  0.421s  (14 tests, -race clean) · sha256=\(hash)"))
            self.persistSessionsAndPermissions()
          }
        }
        return true
      }
    }
    return false
  }

  public func resumeSession(_ id: String) {
    guard let idx = sessions.firstIndex(where: { $0.id == id }) else { return }
    sessions[idx].status = .idle
    sessions[idx].link = .attached
    sessions[idx].updatedAt = Date()
    sessions[idx].ptyLog.append(PtyLogLine(id: UUID().uuidString, at: Date(), kind: "ok", text: "[acp] session/resume \(sessions[idx].nativeSessionId) -> attached"))
    persistSessionsAndPermissions()
    appendAudit("已恢复会话 \(id)")
    showToast("已恢复会话连接")
  }

  public func toggleSessionLink(_ id: String) {
    guard let idx = sessions.firstIndex(where: { $0.id == id }) else { return }
    let next: SessionLinkState = sessions[idx].link == .attached ? .detached : .attached
    sessions[idx].link = next
    sessions[idx].updatedAt = Date()
    sessions[idx].ptyLog.append(PtyLogLine(
      id: UUID().uuidString,
      at: Date(),
      kind: next == .detached ? "warn" : "ok",
      text: next == .detached ? "[ssh] 隧道闪断 link=detached（远端保活，最后已知 status=\(sessions[idx].status.rawValue)）" : "[ssh] 隧道已重连 link=attached"
    ))
    persistSessionsAndPermissions()
  }

  public func addDiffComment(sessionId: String, lineId: String, text: String) {
    let clean = text.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !clean.isEmpty, let idx = sessions.firstIndex(where: { $0.id == sessionId }) else { return }
    sessions[idx].diffComments.append(DiffComment(id: UUID().uuidString, lineId: lineId, text: clean, at: Date()))
    persistSessionsAndPermissions()
    showToast("已添加行级批注")
  }

  public func attachSessionToEpisode(sessionId: String, episodeId: String, episodeTitle: String, contextRev: Int) {
    guard let idx = sessions.firstIndex(where: { $0.id == sessionId }) else { return }
    sessions[idx].episodeId = episodeId
    sessions[idx].episodeTitle = episodeTitle
    if let lastIdx = sessions[idx].turns.indices.last, sessions[idx].turns[lastIdx].contextRev == nil {
      sessions[idx].turns[lastIdx].contextRev = contextRev
    }
    persistSessionsAndPermissions()
    appendAudit("Session \(sessionId) 已关联待办事项「\(episodeTitle)」")
    showToast(L10n.text("已关联待办事项", "Linked to task"))
  }

  public func interruptSession(_ id: String) {
    if let proc = runningProcesses[id], proc.isRunning {
      proc.terminate()
      runningProcesses.removeValue(forKey: id)
    }
    guard let idx = sessions.firstIndex(where: { $0.id == id }) else { return }
    if let last = sessions[idx].turns.indices.last, sessions[idx].turns[last].status == "running" {
      sessions[idx].turns[last].status = "interrupted"
      sessions[idx].turns[last].finishedAt = Date()
      sessions[idx].turns[last].steps.append(TurnStep(id: UUID().uuidString, at: Date(), ok: false, text: "已由本人手动中断"))
    }
    sessions[idx].status = .idle
    sessions[idx].updatedAt = Date()
    persistSessionsAndPermissions()
    showToast("已中断当前轮次")
  }

  /// Native macOS Terminal escape hatch — opens Terminal.app directly at cwd (or SSH target hint).
  public func openInSystemTerminal(cwd: String, sshTarget: String? = nil) {
    let expanded = (cwd as NSString).expandingTildeInPath
    let targetDir = fm.fileExists(atPath: expanded) ? expanded : fm.homeDirectoryForCurrentUser.path
    if let ssh = sshTarget, !ssh.isEmpty {
      NSPasteboard.general.clearContents()
      NSPasteboard.general.setString("ssh \(ssh) -t 'cd \(cwd) && exec $SHELL -l'", forType: .string)
      showToast("已复制远端 SSH 命令并打开终端")
    }
    let proc = Process()
    proc.executableURL = URL(fileURLWithPath: "/usr/bin/open")
    proc.arguments = ["-a", "Terminal", targetDir]
    try? proc.run()
  }

  public func revealSuperAgentFolderInFinder(subpath: String? = nil) {
    let url = subpath.map { rootURL.appendingPathComponent($0) } ?? rootURL
    try? fm.createDirectory(at: url.hasDirectoryPath ? url : rootURL, withIntermediateDirectories: true)
    NSWorkspace.shared.activateFileViewerSelecting([url])
  }

  private func scheduleSimulatedTurn(sessionId: String, turnId: String, runtime: SuperRuntime, prompt: String, isEphemeral: Bool) {
    guard demoMode else { return }
    let lower = prompt.lowercased()
    let needsShell = ["test", "race", "build", "run", "单测", "审批", "patch", "lint"].contains { lower.contains($0) }
    Task { @MainActor [weak self] in
      try? await Task.sleep(nanoseconds: 850_000_000)
      guard let self,
            let si = self.sessions.firstIndex(where: { $0.id == sessionId }),
            let ti = self.sessions[si].turns.firstIndex(where: { $0.id == turnId }),
            self.sessions[si].turns[ti].status == "running" else { return }
      let now = Date()
      let cached = !isEphemeral && self.sessions[si].hubApprovalCache.contains("shell:go test")
      if needsShell && !cached {
        let permId = "perm_\(UUID().uuidString.prefix(8).lowercased())"
        let cmd = runtime.hostId == "bj02" ? "go test ./pkg/retry/... -race -count=1" : "swift test --filter DeskStoreTests"
        self.sessions[si].turns[ti].status = "blocked"
        self.sessions[si].turns[ti].permission = SuperPermissionRequest(
          id: permId,
          sessionId: sessionId,
          turnId: turnId,
          tool: "shell",
          command: cmd,
          cwd: self.sessions[si].worktree?.path ?? self.sessions[si].cwd,
          network: false,
          summary: isEphemeral ? "临时子 Agent 请求只读校验（仅允许单次或拒绝）" : "在断网沙箱中运行测试命令",
          options: isEphemeral ? [.once, .reject] : [.once, .session, .reject],
          decision: nil,
          downstreamSent: nil,
          autoAnsweredByHubCache: false,
          note: nil,
          decidedAt: nil
        )
        self.sessions[si].status = .blocked
        self.sessions[si].updatedAt = now
        self.persistSessionsAndPermissions()
        self.appendAudit("\(runtime.id) Turn #\(self.sessions[si].turns[ti].seq) 进入 blocked 等待审批")
        return
      }
      if needsShell && cached {
        self.sessions[si].turns[ti].steps.append(TurnStep(id: UUID().uuidString, at: now, ok: true, text: "命中 Hub 本地审批缓存：向下游发送 allow_once"))
        self.appendAudit("Hub 缓存代答 \(sessionId)，下游发送 allow_once")
      }
      let hash = SuperImageHelper.sha256Short("\(sessionId):\(turnId):\(prompt)")
      self.sessions[si].turns[ti].status = "completed"
      self.sessions[si].turns[ti].finishedAt = now
      self.sessions[si].turns[ti].steps.append(TurnStep(id: UUID().uuidString, at: now, ok: true, text: "完成 · sha256:\(hash)"))
      self.sessions[si].turns[ti].response = self.sessions[si].episodeId != nil
        ? "已基于锁定上下文（签名知识 \(self.sessions[si].turns[ti].knowledgeSnapshot.count) 条）完成只读核查与产出。"
        : "已完成直连排错（未关联待办事项，未注入业务约定）。如需更新回复草稿，请先关联待办事项。"
      self.sessions[si].turns[ti].artifacts.append(SuperArtifact(
        id: "art_\(UUID().uuidString.prefix(8).lowercased())",
        turnId: turnId,
        kind: isEphemeral ? "test_report" : (self.sessions[si].episodeId != nil ? "draft" : "file"),
        title: "Turn #\(self.sessions[si].turns[ti].seq) 执行产物",
        summary: String(prompt.prefix(48)),
        sha256: hash,
        uri: "artifact://\(runtime.id)/\(sessionId)/t\(self.sessions[si].turns[ti].seq)",
        createdAt: now
      ))
      self.sessions[si].status = .done
      self.sessions[si].updatedAt = now
      self.persistSessionsAndPermissions()
    }
  }

  /// Disabled unsandboxed bare `Process()` execution (fail-closed until Core `RuntimeAdapter` handles sandboxed CLI runs).
  private func executeLiveLocalCLI(sessionId: String, turnId: String, runtime: SuperRuntime, cwd: String, prompt: String) {
    let now = Date()
    let sandboxMode: SandboxMode = sessions.first(where: { $0.id == sessionId })?.sandbox ?? .readOnly
    let reason: String
    if sandboxMode == .readOnly {
      reason = "已拒绝执行（fail-closed）：当前会话为 .readOnly 模式且未接入 Core RuntimeAdapter 沙箱，已禁用直接裸 Process() 启动 \(runtime.name)（cwd=\(cwd)）。"
    } else {
      reason = "已拒绝执行（fail-closed）：未沙箱化的裸 Process() 已禁用，请通过 Core RuntimeAdapter 沙箱执行 \(runtime.name)（cwd=\(cwd)）。"
    }

    if let si = sessions.firstIndex(where: { $0.id == sessionId }),
       let ti = sessions[si].turns.firstIndex(where: { $0.id == turnId }) {
      sessions[si].turns[ti].status = "interrupted"
      sessions[si].turns[ti].finishedAt = now
      sessions[si].turns[ti].response = reason
      sessions[si].turns[ti].steps.append(TurnStep(id: UUID().uuidString, at: now, ok: false, text: reason))
      sessions[si].ptyLog.append(PtyLogLine(id: UUID().uuidString, at: now, kind: "warn", text: "[sandbox-guard] \(reason)"))
      sessions[si].status = .idle
      sessions[si].updatedAt = now
      persistSessionsAndPermissions()
    }
    appendAudit("安全门禁拦截裸 Process() 执行：\(runtime.id) (\(sandboxMode.rawValue))")
    showToast("已拦截未沙箱化的本地 CLI 裸进程启动")
  }

  public func appendAudit(_ text: String) {
    hubAuditLog.insert(HubAuditEntry(id: "aud_\(UUID().uuidString.prefix(6).lowercased())", at: Date(), text: text), at: 0)
    if hubAuditLog.count > 40 { hubAuditLog = Array(hubAuditLog.prefix(40)) }
    if demoMode {
      persistJSON(hubAuditLog, file: "audit-log.json")
    }
  }

  private func persistSessionsAndPermissions() {
    var collected: [SuperPermissionRequest] = []
    var seenIds = Set<String>()
    for s in sessions {
      for t in s.turns {
        if let perm = t.permission {
          collected.append(perm)
          seenIds.insert(perm.id)
        }
      }
    }
    for existing in permissions where !seenIds.contains(existing.id) {
      collected.append(existing)
    }
    permissions = collected
    guard demoMode else { return }
    persistJSON(sessions, file: "sessions.json")
    persistJSON(permissions, file: "permissions.json")
  }

  // MARK: - Reset Demo Overlay (Preserves ~/.superagent/ User Files Unless Confirmed!)

  public func resetDemoSessionsAndOverlay() {
    guard demoMode else {
      showToast("当前为真实模式（需使用 --demo 启动才可重置演示数据）")
      return
    }
    for (_, p) in runningProcesses where p.isRunning { p.terminate() }
    runningProcesses.removeAll()
    seedExecutionDemoData(forceSeedAll: true)
    selectedPageId = nil
    showToast("已重置演示 Session 与叠加态（保留你的 ~/.superagent 本地文件）")
  }

  // MARK: - Disk Bootstrap & Seeding

  private func ensureDirectories() throws {
    try fm.createDirectory(at: rootURL, withIntermediateDirectories: true)
    try fm.createDirectory(at: rootURL.appendingPathComponent("files", isDirectory: true), withIntermediateDirectories: true)
    try fm.createDirectory(at: rootURL.appendingPathComponent("skills", isDirectory: true), withIntermediateDirectories: true)
  }

  private func writeText(_ text: String, to url: URL) throws {
    try text.write(to: url, atomically: true, encoding: .utf8)
  }

  private func persistJSON<T: Encodable>(_ value: T, file: String, posixMode: Int? = nil) {
    try? ensureDirectories()
    let encoder = JSONEncoder()
    encoder.outputFormatting = [.prettyPrinted, .sortedKeys]
    encoder.dateEncodingStrategy = .iso8601
    let url = rootURL.appendingPathComponent(file)
    if let data = try? encoder.encode(value) {
      try? data.write(to: url, options: .atomic)
      if let posixMode {
        try? fm.setAttributes([.posixPermissions: posixMode], ofItemAtPath: url.path)
      }
    }
  }

  private func loadJSON<T: Decodable>(_ type: T.Type, file: String) -> T? {
    let url = rootURL.appendingPathComponent(file)
    guard var data = try? Data(contentsOf: url) else { return nil }
    if let raw = String(data: data, encoding: .utf8) {
      let cleaned = L10n.normalizeLegacyChinese(raw)
      if cleaned != raw, let nextData = cleaned.data(using: .utf8) {
        data = nextData
        try? nextData.write(to: url, options: .atomic)
      }
    }
    let decoder = JSONDecoder()
    decoder.dateDecodingStrategy = .iso8601
    return try? decoder.decode(type, from: data)
  }

  private func persistSkills() {
    persistJSON(skills, file: "skills-meta.json")
  }

  private func sanitizeFileName(_ raw: String) -> String {
    let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    let forbidden = CharacterSet(charactersIn: "/:\\\0\n\r")
    let cleaned = trimmed.components(separatedBy: forbidden).joined(separator: "-")
    if cleaned == "." || cleaned == ".." { return "" }
    return String(cleaned.prefix(64))
  }

  private func bootstrapFromDiskOrSeed(now: Date = Date()) {
    try? ensureDirectories()

    if let loaded: SuperProfile = loadJSON(SuperProfile.self, file: "profile.json") {
      profile = loaded
    } else {
      profile = SuperProfile.initial(now: now)
      persistJSON(profile, file: "profile.json")
    }

    let idURL = rootURL.appendingPathComponent("Identity.md")
    if let s = try? String(contentsOf: idURL, encoding: .utf8) {
      let cleaned = L10n.normalizeLegacyChinese(s)
      identityMarkdown = cleaned
      if cleaned != s { try? writeText(cleaned, to: idURL) }
    } else {
      identityMarkdown = profile.renderIdentityMarkdown()
      try? writeText(identityMarkdown, to: idURL)
    }

    let soulURL = rootURL.appendingPathComponent("Soul.md")
    if let s = try? String(contentsOf: soulURL, encoding: .utf8) {
      let cleaned = L10n.normalizeLegacyChinese(s)
      soulMarkdown = cleaned
      if cleaned != s { try? writeText(cleaned, to: soulURL) }
    } else {
      soulMarkdown = [
        "# Soul.md",
        "",
        "## 表达风格",
        "- 先给明确结论，再列关键依据与时间点。",
        "- 用短句和主动语态，不写空话套话，不堆装饰性表情。",
        "- 重要判断附上原始消息或代码行号引用。",
        "",
        "## 不可绕过的边界",
        "- 绝不代点审批或未授权的外部写操作。",
        "- 全部外发草稿必须经过 5 秒本地撤回缓冲与 WAL 幂等记录。",
        "- 未关联待办事项的临时 CLI 会话禁止直接外发消息。",
        "- 临时子 Agent 仅允许单次放行或拒绝，禁止会话级自动放行。",
        "",
      ].joined(separator: "\n")
      try? writeText(soulMarkdown, to: soulURL)
    }

    if let loadedMem: [MemorySentence] = loadJSON([MemorySentence].self, file: "memory-sentences.json") {
      memorySentences = loadedMem
    } else if demoMode {
      memorySentences = [
        MemorySentence(id: "ms_1", section: .rhythm, text: "担任研发平台技术负责人，每天 09:30 至 12:00 为深度工作时段，非阻塞事项汇总到 12:15 或晚报处理。", source: "初始设定", updatedAt: now.addingTimeInterval(-5 * 86400)),
        MemorySentence(id: "ms_2", section: .rhythm, text: "后端核心仓 backend-core 托管在远程开发机 devbox-bj-02，涉及重试与并发改动优先执行 go test -race。", source: "昨晚自动整理 · sess_mr17_bj02", updatedAt: now.addingTimeInterval(-8 * 3600)),
        MemorySentence(id: "ms_3", section: .focus, text: "本周最高优先级是推进发布 A 灰度与 MR!17 安全合入，审批单 APR_801 须等 MR!17 评审完成后再处理。", source: "昨晚自动整理 · 待办", updatedAt: now.addingTimeInterval(-6 * 3600)),
        MemorySentence(id: "ms_4", section: .focus, text: "正在日常 dogfooding SupaMec 纯 SwiftUI 桌面端与本机 CLI 接入。", source: "对话沉淀", updatedAt: now.addingTimeInterval(-86400)),
        MemorySentence(id: "ms_5", section: .style, text: "对外回复与周报习惯先给 1 句明确结论，再列关键风险与截止时间，避免空洞套话与装饰性表情。", source: "对话指令", updatedAt: now.addingTimeInterval(-4 * 86400)),
        MemorySentence(id: "ms_6", section: .style, text: "小林发送周报核对后常在 10 分钟内补发 v2 数据表链接，起草前优先确认是否为最新版本。", source: "自动观察 · 协作会话", updatedAt: now.addingTimeInterval(-2 * 86400)),
      ]
      persistJSON(memorySentences, file: "memory-sentences.json")
    } else {
      memorySentences = []
    }
    let memURL = rootURL.appendingPathComponent("Memory.md")
    if let s = try? String(contentsOf: memURL, encoding: .utf8) {
      memoryMarkdown = s
    } else {
      syncMemoryMarkdownToDisk()
    }

    guard demoMode else {
      reloadSharedFiles()
      if let loadedVault: [VaultSecret] = loadJSON([VaultSecret].self, file: "vault.json") {
        vault = loadedVault
      } else {
        vault = []
        persistVaultMetadata()
      }
      pages = []
      routines = []
      connectors = []
      hosts = []
      runtimes = []
      sessions = []
      permissions = []
      specs = []
      skills = []
      hubAuditLog = []
      migrateLegacyVaultSecretsIfPresent()
      return
    }

    if let loadedPages: [LivePage] = loadJSON([LivePage].self, file: "pages.json") {
      pages = loadedPages
    } else {
      pages = [
        LivePage(
          id: "page_release_a", title: "发布 A 实时追踪页", subtitle: "由 Routine 与本机 Core 自动刷新",
          kind: .tracker, pinned: true, autoRefresh: "每 30 分钟及飞书/MR 变更时刷新",
          updatedAt: now.addingTimeInterval(-4 * 60),
          summary: "聚合发布 A 窗口内的待审代码、未结飞书请求、条件审批门禁与开发机活跃 Session，结论不再埋在聊天记录里。",
          sections: [
            LivePageSection(heading: "关键依赖链", bullets: [
              "前置关卡 demo/work!17（pkg/retry 超时重试上限）正在 devbox-bj-02 等待单测审批。",
              "审批单 APR_801 建议设置前置条件，待 MR!17 通过后自动提醒确认。",
              "同人重复请求已自动合并为单份草稿，减少重复沟通。",
            ]),
            LivePageSection(heading: "已核验风险", bullets: [
              "MaxRetries == 0 时需要明确兜底上限为 3 次，避免重试风暴。",
              "若聊天中出现新版数据表链接，相关草稿与 Turn 会自动锁死提示复核。",
            ]),
          ],
          sourceLabel: "Core 实时账本 + bj02:codex"
        ),
        LivePage(
          id: "page_daily_brief", title: "每日简报 · 归档", subtitle: "每天 08:30 / 19:00 自动归档",
          kind: .briefing, pinned: true, autoRefresh: "每日 08:30 与 19:00",
          updatedAt: now.addingTimeInterval(-52 * 60),
          summary: "将跨飞书、审批与代码仓的新增、进展与自动完成事项整理为清爽的每日简报，可随时展开全屏阅读。",
          sections: [
            LivePageSection(heading: "阅读约定", bullets: [
              "仅收录需要你关注或确认的重点变化，低优通知折叠在底部。",
              "支持一键把非紧急事项推迟到晚间时段，保护上午专注时间。",
            ]),
          ],
          sourceLabel: "Core /api/briefings"
        ),
        LivePage(
          id: "page_mr17_report", title: "MR!17 边界与重试复核页", subtitle: "来自 devbox-bj-02 · wt/mr-17-retry",
          kind: .report, pinned: false, autoRefresh: "新 commit 推送时更新",
          updatedAt: now.addingTimeInterval(-19 * 60),
          summary: "针对 backend-core/pkg/retry 的改动摘要、边界断言检查与竞态测试状态，审批放行后自动回填最新测试报告。",
          sections: [
            LivePageSection(heading: "改动范围 (+14 -2)", bullets: [
              "pkg/retry/client.go 补齐默认最大重试次数兜底与退避抖动保护。",
              "pkg/retry/client_test.go 新增 MaxRetries 边界用例，待执行 -race 校验。",
            ]),
          ],
          sourceLabel: "Session sess_mr17_bj02"
        ),
      ]
      persistJSON(pages, file: "pages.json")
    }

    // Seed starter files into ~/.superagent/files only if folder is completely empty
    let filesDir = rootURL.appendingPathComponent("files", isDirectory: true)
    if ((try? fm.contentsOfDirectory(atPath: filesDir.path)) ?? []).isEmpty {
      let relDir = filesDir.appendingPathComponent("发布 A", isDirectory: true)
      let archDir = filesDir.appendingPathComponent("架构笔记", isDirectory: true)
      try? fm.createDirectory(at: relDir, withIntermediateDirectories: true)
      try? fm.createDirectory(at: archDir, withIntermediateDirectories: true)
      try? writeText("# 发布 A 灰度检查清单\n\n1. MR!17 补齐重试上限断言并通过 go test -race\n2. 核对小林最新 v2 周报口径\n3. 确认灰度回滚开关与值班联系人\n4. 审批单 APR_801 由本人最终确认放行\n", to: relDir.appendingPathComponent("release-a-checklist.md"))
      try? writeText("project,channel,reminder_hours,owner\n发布 A,chat,48,me\n发布 A,approval,24,me\n研发平台,codebase-mr,24,me\n", to: relDir.appendingPathComponent("team-sla-baseline.csv"))
      try? writeText("# ACP 接入备忘\n\n- 主通道使用 JSON-RPC 2.0 over stdio / SSH\n- 远端 devbox-bj-02 由 systemd --user 保活，避免合盖 SIGHUP\n- 遇 SSO 或 OTP 交互时一键打开系统终端接管\n", to: archDir.appendingPathComponent("acp-runtime-notes.md"))
    }
    reloadSharedFiles()

    if let loadedRt: [SuperRoutine] = loadJSON([SuperRoutine].self, file: "routines.json") {
      routines = loadedRt
    } else {
      routines = [
        SuperRoutine(
          id: "rt_briefing", name: "每日简报自动整理", triggerKind: .schedule, triggerLabel: "工作日 08:30 · 19:00",
          runtimeId: "local:claude", enabled: true,
          description: "按优先级汇总飞书未结请求、代码评审与已自动完成项，更新「每日简报 · 归档」。",
          instruction: "读取过去一个窗口内 Core 账本变化，合并同人重复消息，将非紧急项归入静默摘要，不触发任何外部发送。",
          dryRunSample: RoutineDryRun(scanned: 46, matched: 7, examples: ["汇总 2 条小林重复请求为 1 项", "标出 demo/work!17 为关键前置", "自动折叠 19 条已完结通知"]),
          runs: [RoutineRunLog(id: "rr_1", at: now.addingTimeInterval(-52 * 60), durationMs: 1420, status: "ok", summary: "已生成最近窗口快照，归并节省重复提醒")]
        ),
        SuperRoutine(
          id: "rt_mr_prereview", name: "MR 新提交自动预审", triggerKind: .event, triggerLabel: "事件 · Codebase MR 提及我",
          runtimeId: "bj02:codex", enabled: true,
          description: "检测到指派给我的新 MR 或新 commit 时，在 devbox-bj-02 自动建隔离 worktree 做只读预审。",
          instruction: "执行只读 diff 审查并列出缺失边界测试；涉及运行测试命令前必须暂停等待本人审批。",
          dryRunSample: RoutineDryRun(scanned: 14, matched: 3, examples: ["demo/work!17（已触发预审）", "infra/gateway!88（命中只读审查）", "docs/readme!12（纯文档跳过）"]),
          runs: [RoutineRunLog(id: "rr_3", at: now.addingTimeInterval(-26 * 60), durationMs: 2150, status: "ok", summary: "已拉起 sess_mr17_bj02 并定位 MaxRetries 边界，等待单测审批")]
        ),
        SuperRoutine(
          id: "rt_release_page", name: "刷新「发布 A 实时追踪页」", triggerKind: .event, triggerLabel: "每 30 分钟 · 事项变更触发",
          runtimeId: "local:claude", enabled: true,
          description: "一旦 MR!17、APR_801 或小林会话状态变化，自动更新追踪页中的依赖链与风险段。",
          instruction: "仅同步经系统核验的状态，若上下文版本升级则标记旧草稿待复核。",
          dryRunSample: RoutineDryRun(scanned: 28, matched: 5, examples: ["同步 MR!17 +14 -2 变更", "更新 APR_801 前置条件提示", "记录小林会话待核验状态"]),
          runs: [RoutineRunLog(id: "rr_4", at: now.addingTimeInterval(-4 * 60), durationMs: 680, status: "ok", summary: "已同步最新待处理状态至追踪页")]
        ),
        SuperRoutine(
          id: "rt_friday_hygiene", name: "周五代码与记忆整理", triggerKind: .schedule, triggerLabel: "每周五 17:30",
          runtimeId: "local:codex", enabled: false,
          description: "扫描本周临时 worktree 与过时私有笔记，给出清理建议清单，默认不自动删除。",
          instruction: "列出超过 7 天未活跃的 worktree 与过期 deadline 记录，生成只读清理报告。",
          dryRunSample: RoutineDryRun(scanned: 19, matched: 2, examples: ["wt/debug-canvas-zoom（已停止 9 天）", "1 条过期临时笔记"]),
          runs: []
        ),
      ]
      persistJSON(routines, file: "routines.json")
    }

    if let loadedSk: [SuperSkill] = loadJSON([SuperSkill].self, file: "skills-meta.json") {
      skills = loadedSk.map { sk in
        var copy = sk
        let url = rootURL.appendingPathComponent("skills", isDirectory: true).appendingPathComponent(sk.fileName)
        if let raw = try? String(contentsOf: url, encoding: .utf8) { copy.markdown = raw }
        return copy
      }
    } else {
      skills = [
        SuperSkill(id: "sk_mr_review", command: "/mr-review", name: "Go 并发与重试边界预审", summary: "检查 timeout、retry 上限、context 取消与 data race，输出最小改动补丁建议。", enabled: true, usageCount: 18, source: "builtin · SKILL.md", fileName: "mr-review.md", markdown: "# /mr-review\n\n## 目标\n在隔离 worktree 中只读审查 Go MR，重点定位并发竞态与重试风暴。\n\n## 步骤\n1. 阅读变更文件与调用方。\n2. 核对 MaxRetries、退避上限与 context.Done() 处理。\n3. 如需执行 `go test -race`，发起显式审批请求。\n4. 输出「结论 + 风险行号 + 建议断言」三段式摘要。\n"),
        SuperSkill(id: "sk_merge_reply", command: "/merge-reply", name: "同人多条飞书消息合并回复", summary: "将同一协作者的碎片追问收拢为 1 条结构化回复草稿，附引用锚点。", enabled: true, usageCount: 31, source: "从历史会话沉淀", fileName: "merge-reply.md", markdown: "# /merge-reply\n\n## 规则\n- 先给 1 句总体结论与预计时间。\n- 按要点逐项回应，保留原消息锚点。\n- 若检测到对方短时间内补发新版链接，暂停草稿并提示复核。\n- 控制在 5 行以内。\n"),
        SuperSkill(id: "sk_release_page", command: "/release-page", name: "生成发布窗口活追踪页", summary: "拉取指定项目的 MR、审批与关键群聊，装配成持续自动刷新的追踪页。", enabled: true, usageCount: 9, source: "从发布 A 沉淀", fileName: "release-page.md", markdown: "# /release-page\n\n## 输入\n- 项目名（如 `发布 A`）\n\n## 输出结构\n1. 核心阻塞与依赖链\n2. 待处理清单\n3. 关联 CLI 运行态与测试状态\n4. 风险与回滚检查\n"),
      ]
      let skDir = rootURL.appendingPathComponent("skills", isDirectory: true)
      for s in skills { try? writeText(s.markdown, to: skDir.appendingPathComponent(s.fileName)) }
      persistSkills()
    }

    if let loadedConn: [SuperConnector] = loadJSON([SuperConnector].self, file: "connectors.json") {
      connectors = loadedConn
    } else {
      connectors = [
        SuperConnector(id: "conn_lark", name: "飞书 Lark", category: "消息与协作", desc: "读取会话与提醒上下文；设为「可交互」时外发仍受 5 秒撤回缓冲与本地 WAL 保护。", level: .read, maxLevel: .interact, lockReason: nil, statusText: "实时 SSE 在线", accountHint: "Core 只读感知源", glyph: "飞", tintHex: "#e8f3ec"),
        SuperConnector(id: "conn_codebase", name: "Codebase & Git", category: "研发与代码", desc: "读取 MR Diff、CI 结果并在隔离 Git worktree 内创建本地改动与补测。", level: .interact, maxLevel: .interact, lockReason: nil, statusText: "已就绪 · worktree 隔离", accountHint: "本机 + devbox-bj-02", glyph: "G", tintHex: "#fdece8"),
        SuperConnector(id: "conn_approval", name: "飞书审批", category: "消息与协作", desc: "实时追踪待我审批单与前置依赖；按安全红线锁定只读，绝不代点同意。", level: .read, maxLevel: .read, lockReason: "安全红线已锁定：审批动作必须由本人亲自确认", statusText: "只读锁定", accountHint: "仅追踪与条件唤醒", glyph: "审", tintHex: "#fef6e7"),
        SuperConnector(id: "conn_devbox", name: "devbox-bj-02 节点", category: "算力与主机", desc: "通过 SSH 隧道连接远程 Linux 开发机，由 systemd --user 常驻保活 CLI 进程。", level: .interact, maxLevel: .interact, lockReason: nil, statusText: "18ms · SSH 在线", accountHint: "ACP + 终端逃生舱", glyph: "B2", tintHex: "#eaedff"),
        SuperConnector(id: "conn_calendar", name: "Mac 日历与本地文件", category: "本机环境", desc: "同步会议安排以避开深度工作时段，按需读取授权目录内的参考文档。", level: .off, maxLevel: .interact, lockReason: nil, statusText: "未开启", accountHint: "仅授权文件夹可见", glyph: "历", tintHex: "#f2f2f5"),
        SuperConnector(id: "conn_mcp", name: "MCP 工具扩展", category: "扩展协议", desc: "挂载内部文档、监控告警或数据库只读查询等 Model Context Protocol 服务。", level: .read, maxLevel: .interact, lockReason: nil, statusText: "2 个本地服务已连接", accountHint: "仅只读查询工具", glyph: "M", tintHex: "#f6ede2"),
      ]
      persistJSON(connectors, file: "connectors.json")
    }

    if let loadedVault: [VaultSecret] = loadJSON([VaultSecret].self, file: "vault.json") {
      vault = loadedVault
    } else {
      vault = [
        VaultSecret(id: "vk_ssh_bj02", name: "devbox-bj-02 SSH 密钥", kind: .ssh, masked: "SHA256:9fA2••••••••••k8Q1", scope: "仅 SSH 隧道与远程 Node Daemon", lastUsedAt: now.addingTimeInterval(-180), expiresLabel: "长期有效 · 硬件钥匙保护"),
        VaultSecret(id: "vk_sso_corp", name: "内部 Go Proxy SSO 令牌", kind: .sso, masked: "sso_live_••••••••••4c9e", scope: "bj02 依赖拉取（代理层注入）", lastUsedAt: now.addingTimeInterval(-48 * 60), expiresLabel: "剩余 11h 42m"),
        VaultSecret(id: "vk_git_pat", name: "Codebase 只读访问令牌", kind: .token, masked: "cb_pat_••••••••••7b12", scope: "MR Diff / CI 状态查询", lastUsedAt: now.addingTimeInterval(-14 * 60), expiresLabel: "28 天后轮换"),
        VaultSecret(id: "vk_lark_ro", name: "飞书只读感知会话", kind: .session, masked: "lark_ro_••••••••••f7ce", scope: "Core 本地消息同步（禁外发）", lastUsedAt: now.addingTimeInterval(-60), expiresLabel: "活跃中"),
      ]
      persistVaultMetadata()
    }

    if let loadedSpecs: [SuperAgentSpec] = loadJSON([SuperAgentSpec].self, file: "specs.json") {
      specs = loadedSpecs
    } else {
      specs = [
        SuperAgentSpec(
          id: "spec_mr_rev", name: "mr-reviewer", kind: .configured,
          summary: "在隔离 worktree 中只读审查代码变更、边界断言与并发竞态。",
          defaultRuntimeId: "bj02:codex", iconAsset: "codex", enforcement: .hard,
          role: "reviewer", model: "", sandbox: .readOnly,
          systemPrompt: "在隔离 worktree 中只读审查代码变更、边界断言与并发竞态。"
        ),
        SuperAgentSpec(
          id: "spec_chat_draft", name: "chat-synthesizer", kind: .configured,
          summary: "归并同一协作者的多条飞书请求，按签名知识起草带引用回复。",
          defaultRuntimeId: "local:claude", iconAsset: "claude", enforcement: .approval,
          role: "synthesizer", model: "", sandbox: .readOnly,
          systemPrompt: "归并同一协作者的多条飞书请求，按签名知识起草带引用回复。"
        ),
        SuperAgentSpec(
          id: "spec_approval_prep", name: "approval-prep", kind: .configured,
          summary: "为飞书审批单整理前置依赖清单，严格禁止代点审批。",
          defaultRuntimeId: "local:claude", iconAsset: "manus", enforcement: .hard,
          role: "planner", model: "", sandbox: .readOnly,
          systemPrompt: "为飞书审批单整理前置依赖清单，严格禁止代点审批。"
        ),
        SuperAgentSpec(
          id: "spec_eph_race", name: "retry-race-auditor", kind: .ephemeral,
          summary: "临时派生的只读竞态核查子 Agent，仅允许单次放行或拒绝。",
          defaultRuntimeId: "bj02:codex", iconAsset: nil, enforcement: .approval,
          role: "auditor", model: "", sandbox: .readOnly,
          systemPrompt: "临时派生的只读竞态核查子 Agent，仅允许单次放行或拒绝。"
        ),
      ]
      if demoMode {
        persistJSON(specs, file: "specs.json")
      }
    }

    seedExecutionDemoData(now: now, forceSeedAll: false)
    migrateLegacyVaultSecretsIfPresent()
  }

  private func seedExecutionDemoData(now: Date = Date(), forceSeedAll: Bool = false) {
    guard demoMode else { return }
    let home = fm.homeDirectoryForCurrentUser.path

    if !forceSeedAll, let loadedHosts: [SuperHost] = loadJSON([SuperHost].self, file: "hosts.json") {
      hosts = loadedHosts
    } else {
      hosts = [
        SuperHost(id: "local", label: "本机 Mac", shortLabel: "本机", isLocal: true, sshTarget: nil, latencyMs: 1),
        SuperHost(id: "bj02", label: "devbox-bj-02", shortLabel: "bj02", isLocal: false, sshTarget: "dev@devbox-bj-02", latencyMs: 18),
      ]
      persistJSON(hosts, file: "hosts.json")
    }

    if !forceSeedAll, let loadedRuntimes: [SuperRuntime] = loadJSON([SuperRuntime].self, file: "runtimes.json") {
      runtimes = loadedRuntimes
    } else {
      runtimes = [
      SuperRuntime(
        id: "local:codex", hostId: "local", preset: .codex, name: "Codex", version: "0.172.0",
        binaryPath: nil, detectedOnDisk: false, channel: .acp, auth: .ok, authHint: nil, hidden: false,
        recentCwds: ["\(home)/Documents", "\(home)"],
        capabilities: [
          RuntimeCapability(name: "Seatbelt 只读沙箱", enforcement: .hard, note: "断网文件系统隔离"),
          RuntimeCapability(name: "命令执行审批", enforcement: .approval, note: "仅下发 allow_once"),
          RuntimeCapability(name: "JSON-RPC app-server", enforcement: .hard, note: "常驻 daemon 支持"),
        ]
      ),
      SuperRuntime(
        id: "local:claude", hostId: "local", preset: .claude, name: "Claude", version: "2.1.335",
        binaryPath: nil, detectedOnDisk: false, channel: .acp, auth: .ok, authHint: nil, hidden: false,
        recentCwds: ["\(home)/Documents", "\(home)"],
        capabilities: [
          RuntimeCapability(name: "stream-json / ACP", enforcement: .hard, note: "双向结构化事件"),
          RuntimeCapability(name: "工具调用审批", enforcement: .approval, note: "Hub 本地缓存"),
          RuntimeCapability(name: "Soul.md 语气约束", enforcement: .prompt, note: "草稿风格指导"),
        ]
      ),
      SuperRuntime(
        id: "local:opencode", hostId: "local", preset: .opencode, name: "OpenCode", version: "acp",
        binaryPath: nil, detectedOnDisk: false, channel: .acp, auth: .ok, authHint: nil, hidden: false,
        recentCwds: ["\(home)/Documents"],
        capabilities: [
          RuntimeCapability(name: "原生 opencode acp", enforcement: .hard, note: "标准 LSP 式协议"),
          RuntimeCapability(name: "写入前确认", enforcement: .approval, note: "默认只读"),
        ]
      ),
      SuperRuntime(
        id: "bj02:codex", hostId: "bj02", preset: .codex, name: "Codex", version: "0.172.0",
        binaryPath: "/usr/local/bin/codex", detectedOnDisk: false, channel: .acp, auth: .ok, authHint: "systemd --user 保活", hidden: false,
        recentCwds: ["/srv/repos/backend-core", "/srv/repos/gateway"],
        capabilities: [
          RuntimeCapability(name: "bwrap 断网沙箱", enforcement: .hard, note: "独立 Git worktree"),
          RuntimeCapability(name: "命令执行审批", enforcement: .approval, note: "仅下发 allow_once"),
        ]
      ),
      SuperRuntime(
        id: "bj02:claude", hostId: "bj02", preset: .claude, name: "Claude", version: "2.1.335",
        binaryPath: "/usr/local/bin/claude", detectedOnDisk: false, channel: .pty, auth: .loginRequired, authHint: "远端 SSO 令牌过期，请在终端重新登录", hidden: false,
        recentCwds: ["/srv/repos/backend-core"],
        capabilities: [
          RuntimeCapability(name: "PTY 登录恢复", enforcement: .approval, note: "支持一键打开终端"),
        ]
      ),
      SuperRuntime(
        id: "bj02:opencode", hostId: "bj02", preset: .opencode, name: "OpenCode", version: "acp",
        binaryPath: nil, detectedOnDisk: false, channel: .acp, auth: .offline, authHint: "远端探针未启动", hidden: false,
        recentCwds: ["/srv/repos/backend-core"],
        capabilities: [
          RuntimeCapability(name: "ACP 通道", enforcement: .hard, note: "离线"),
        ]
      ),
      ]
      persistJSON(runtimes, file: "runtimes.json")
    }

    if !forceSeedAll, let loadedSessions: [SuperSession] = loadJSON([SuperSession].self, file: "sessions.json") {
      sessions = loadedSessions
      if let loadedPerms: [SuperPermissionRequest] = loadJSON([SuperPermissionRequest].self, file: "permissions.json") {
        permissions = loadedPerms
      } else {
        persistSessionsAndPermissions()
      }
    } else {
      let perm = SuperPermissionRequest(
      id: "perm_mr17_race",
      sessionId: "sess_mr17_bj02",
      turnId: "turn_mr17_1",
      tool: "shell",
      command: "go test ./pkg/retry/... -race -count=1",
      cwd: "/srv/repos/backend-core/.worktrees/wt-mr-17-retry",
      network: false,
      summary: "在断网沙箱 worktree 中运行 Go 竞态单测",
      options: [.once, .session, .reject],
      decision: nil,
      downstreamSent: nil,
      autoAnsweredByHubCache: false,
      note: nil,
      decidedAt: nil
    )

    sessions = [
      SuperSession(
        id: "sess_mr17_bj02",
        title: "MR!17 超时重试预审与单测",
        runtimeId: "bj02:codex",
        specId: "spec_mr_rev",
        episodeId: nil,
        episodeTitle: "研发项目 · demo/work!17",
        parentSessionId: nil,
        cwd: "/srv/repos/backend-core",
        worktree: WorktreeInfo(branch: "wt/mr-17-retry", path: "/srv/repos/backend-core/.worktrees/wt-mr-17-retry"),
        nativeSessionId: "thr_91a84b0c",
        status: .blocked,
        link: .attached,
        ptyAttachable: true,
        ptyNeedsOtp: false,
        origin: .router,
        sandbox: .readOnly,
        isLiveMode: false,
        diffAdded: 14,
        diffRemoved: 2,
        diffLines: [
          DiffLine(id: "d0", kind: "hdr", oldNo: nil, newNo: nil, text: "@@ pkg/retry/client.go +38,10 @@"),
          DiffLine(id: "d1", kind: "ctx", oldNo: 38, newNo: 38, text: "func (c *Client) Do(ctx context.Context, req *Request) error {"),
          DiffLine(id: "d2", kind: "del", oldNo: 39, newNo: nil, text: "  limit := c.cfg.MaxRetries"),
          DiffLine(id: "d3", kind: "add", oldNo: nil, newNo: 39, text: "  limit := c.cfg.MaxRetries"),
          DiffLine(id: "d4", kind: "add", oldNo: nil, newNo: 40, text: "  if limit <= 0 { limit = defaultMaxRetries } // cap = 3"),
          DiffLine(id: "d5", kind: "ctx", oldNo: 40, newNo: 41, text: "  for attempt := 0; attempt <= limit; attempt++ {"),
          DiffLine(id: "d6", kind: "add", oldNo: nil, newNo: 42, text: "    if err := ctx.Err(); err != nil { return err }"),
        ],
        diffComments: [],
        hubApprovalCache: [],
        turns: [
          SuperTurn(
            id: "turn_mr17_1",
            sessionId: "sess_mr17_bj02",
            seq: 1,
            prompt: "只读预审 demo/work!17 的 pkg/retry 变更，检查 MaxRetries 兜底并跑 -race 单测。",
            contextRev: 1,
            knowledgeSnapshot: [],
            stale: false,
            staleReason: nil,
            status: "blocked",
            enforcement: .hard,
            steps: [
              TurnStep(id: "st1", at: now.addingTimeInterval(-18 * 60), ok: true, text: "已在 devbox-bj-02 创建 worktree wt/mr-17-retry"),
              TurnStep(id: "st2", at: now.addingTimeInterval(-17 * 60), ok: true, text: "发现 MaxRetries == 0 时缺少默认上限兜底（建议 cap = 3）"),
              TurnStep(id: "st3", at: now.addingTimeInterval(-16 * 60), ok: true, text: "等待本人批准执行 go test ./pkg/retry/... -race"),
            ],
            response: nil,
            permission: perm,
            artifacts: [
              SuperArtifact(id: "art_mr17_diff", turnId: "turn_mr17_1", kind: "diff", title: "pkg/retry/client.go & client_test.go", summary: "收紧默认最大重试次数为 3 并补超时边界断言", sha256: "aefefbbb", uri: "artifact://bj02:codex/sess_mr17_bj02/diff", createdAt: now.addingTimeInterval(-16 * 60)),
            ],
            startedAt: now.addingTimeInterval(-18 * 60),
            finishedAt: nil
          ),
        ],
        ptyLog: [
          PtyLogLine(id: "pl1", at: now.addingTimeInterval(-18 * 60), kind: "sys", text: "[acp] connected dev@devbox-bj-02 (systemd --user)"),
          PtyLogLine(id: "pl2", at: now.addingTimeInterval(-16 * 60), kind: "warn", text: "[acp] awaiting PermissionRequest perm_mr17_race: go test ./pkg/retry/... -race -count=1"),
        ],
        createdAt: now.addingTimeInterval(-18 * 60),
        updatedAt: now.addingTimeInterval(-16 * 60)
      ),
      SuperSession(
        id: "sess_lin_local",
        title: "小林合并请求预核与起草",
        runtimeId: "local:claude",
        specId: "spec_chat_draft",
        episodeId: nil,
        episodeTitle: "发布 A · 小林",
        parentSessionId: nil,
        cwd: "\(home)/Documents",
        worktree: nil,
        nativeSessionId: "cc_48f201da",
        status: .done,
        link: .attached,
        ptyAttachable: true,
        ptyNeedsOtp: false,
        origin: .router,
        sandbox: .readOnly,
        isLiveMode: false,
        diffAdded: 0,
        diffRemoved: 0,
        diffLines: [],
        diffComments: [],
        hubApprovalCache: [],
        turns: [
          SuperTurn(
            id: "turn_lin_1",
            sessionId: "sess_lin_local",
            seq: 1,
            prompt: "合并小林的两条周报口径追问，对齐签名知识时限并起草简短回复。",
            contextRev: 1,
            knowledgeSnapshot: [],
            stale: false,
            staleReason: nil,
            status: "completed",
            enforcement: .approval,
            steps: [
              TurnStep(id: "sl1", at: now.addingTimeInterval(-35 * 60), ok: true, text: "已读取签名知识快照并归并 2 条重复请求"),
              TurnStep(id: "sl2", at: now.addingTimeInterval(-34 * 60), ok: true, text: "已生成回复草稿（未通过 WAL 外发）"),
            ],
            response: "已合并小林两条消息并生成带原文来源引用的回复草稿，可在待办中一键确认发送或修改。",
            permission: nil,
            artifacts: [
              SuperArtifact(id: "art_lin_draft", turnId: "turn_lin_1", kind: "draft", title: "合并回复草稿 · 小林", summary: "基于签名知识快照起草，尚未通过 WAL 外发", sha256: "05842c8b", uri: "artifact://local:claude/sess_lin_local/draft", createdAt: now.addingTimeInterval(-34 * 60)),
            ],
            startedAt: now.addingTimeInterval(-35 * 60),
            finishedAt: now.addingTimeInterval(-34 * 60)
          ),
        ],
        ptyLog: [
          PtyLogLine(id: "pl3", at: now.addingTimeInterval(-34 * 60), kind: "ok", text: "Turn #1 completed · sha256=05842c8b"),
        ],
        createdAt: now.addingTimeInterval(-35 * 60),
        updatedAt: now.addingTimeInterval(-34 * 60)
      ),
      SuperSession(
        id: "sess_zoom_lost",
        title: "排查 SwiftUI Canvas 缩放抖动",
        runtimeId: "local:codex",
        specId: nil,
        episodeId: nil,
        episodeTitle: nil,
        parentSessionId: nil,
        cwd: "\(home)/Documents",
        worktree: WorktreeInfo(branch: "debug/canvas-zoom", path: "\(home)/Documents/.worktrees/debug-canvas-zoom"),
        nativeSessionId: "thr_02c99e1a",
        status: .lost,
        link: .attached,
        ptyAttachable: false,
        ptyNeedsOtp: false,
        origin: .userDock,
        sandbox: .readOnly,
        isLiveMode: false,
        diffAdded: 0,
        diffRemoved: 0,
        diffLines: [],
        diffComments: [],
        hubApprovalCache: [],
        turns: [],
        ptyLog: [
          PtyLogLine(id: "pl4", at: now.addingTimeInterval(-3 * 3600), kind: "warn", text: "[acp] process exited cleanly; nativeSessionId=thr_02c99e1a resumable"),
        ],
        createdAt: now.addingTimeInterval(-4 * 3600),
        updatedAt: now.addingTimeInterval(-3 * 3600)
      ),
      ]
      permissions = []
      persistSessionsAndPermissions()
    }

    if !forceSeedAll, let loadedAudit: [HubAuditEntry] = loadJSON([HubAuditEntry].self, file: "audit-log.json") {
      hubAuditLog = loadedAudit
    } else {
      hubAuditLog = [
        HubAuditEntry(id: "aud_1", at: now.addingTimeInterval(-16 * 60), text: "bj02:codex Turn #1 进入 blocked，等待审批 perm_mr17_race"),
        HubAuditEntry(id: "aud_2", at: now.addingTimeInterval(-34 * 60), text: "local:claude Turn #1 只读草稿完成 (sha256:05842c8b)"),
      ]
      persistJSON(hubAuditLog, file: "audit-log.json")
    }
  }
}
