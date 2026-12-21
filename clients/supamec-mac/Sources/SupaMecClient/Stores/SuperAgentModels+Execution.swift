import Foundation

// MARK: - Execution Runtime, Host, Sandbox & Audit Models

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
  /// The preset a program id names, such as "acp:demo-codex" → codex.
  init(program: String) {
    let parts = program.lowercased().split { !$0.isLetter && !$0.isNumber }
    self = parts.reversed().compactMap { CliPreset(rawValue: String($0)) }.first ?? .custom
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

  public init(name: String, enforcement: EnforcementLevel, note: String) {
    self.name = name
    self.enforcement = enforcement
    self.note = note
  }
}

public struct SuperHost: Codable, Equatable, Identifiable, Sendable {
  public let id: String
  public var label: String
  public var shortLabel: String
  public var isLocal: Bool
  public var sshTarget: String?
  public var latencyMs: Int

  public init(id: String, label: String, shortLabel: String, isLocal: Bool, sshTarget: String?, latencyMs: Int) {
    self.id = id
    self.label = label
    self.shortLabel = shortLabel
    self.isLocal = isLocal
    self.sshTarget = sshTarget
    self.latencyMs = latencyMs
  }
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

  public init(
    id: String,
    hostId: String,
    preset: CliPreset,
    name: String,
    version: String,
    binaryPath: String?,
    detectedOnDisk: Bool,
    channel: RuntimeChannel,
    auth: RuntimeAuthState,
    authHint: String?,
    hidden: Bool,
    recentCwds: [String],
    capabilities: [RuntimeCapability]
  ) {
    self.id = id
    self.hostId = hostId
    self.preset = preset
    self.name = name
    self.version = version
    self.binaryPath = binaryPath
    self.detectedOnDisk = detectedOnDisk
    self.channel = channel
    self.auth = auth
    self.authHint = authHint
    self.hidden = hidden
    self.recentCwds = recentCwds
    self.capabilities = capabilities
  }
}

public enum SandboxMode: String, Codable, CaseIterable, Equatable, Sendable {
  case readOnly = "read_only"
  case workspaceWrite = "workspace_write"
  public var label: String { self == .readOnly ? "只读沙箱" : "工作区可写" }
}

public struct HubAuditEntry: Codable, Equatable, Identifiable, Sendable {
  public let id: String
  public let at: Date
  public let text: String

  public init(id: String, at: Date, text: String) {
    self.id = id
    self.at = at
    self.text = text
  }
}
