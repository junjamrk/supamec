import AppKit
import CoreGraphics
import CryptoKit
import Foundation
import ImageIO
import SwiftUI
import UniformTypeIdentifiers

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
  case clues, preferences, pages, routines, skills, connectors, memory
  public var id: String { rawValue }
  public var title: String {
    switch self {
    case .clues: return L10n.text("线索", "Clues")
    case .preferences: return L10n.text("偏好", "Preferences")
    case .pages: return L10n.text("追踪页与文件", "Pages & Files")
    case .routines: return L10n.text("自动化", "Routines")
    case .skills: return L10n.text("技能与 Agent", "Skills & Agents")
    case .connectors: return L10n.text("连接器", "Connectors")
    case .memory: return L10n.text("记忆与知识", "Memory & Knowledge")
    }
  }
  public var subtitle: String {
    switch self {
    case .clues: return L10n.text("线索 · 证据 · 关联", "Clues · Evidence · Links")
    case .preferences: return L10n.text("风格 · 起草 · 关注", "Style · Drafting · Attention")
    case .pages: return "Pages · Files"
    case .routines: return L10n.text("定时 · 事件 · 过滤", "Schedule · Events · Rules")
    case .skills: return L10n.text("SKILL.md · 模板", "SKILL.md · Specs")
    case .connectors: return L10n.text("应用市场 · 权限", "Market · Access")
    case .memory: return L10n.text("画像 · .md · 约定", "Profile · .md · Conventions")
    }
  }
  public var sfSymbol: String {
    switch self {
    case .clues: return "point.3.connected.trianglepath.dotted"
    case .preferences: return "slider.horizontal.3"
    case .pages: return "rectangle.grid.2x2"
    case .routines: return "clock.arrow.2.circlepath"
    case .skills: return "sparkles"
    case .connectors: return "powerplug"
    case .memory: return "book.closed"
    }
  }
}

public enum SuperSettingsTab: String, CaseIterable, Identifiable, Sendable {
  case general, appearance, vault, privacy, remote, about
  public var id: String { rawValue }
  public var label: String {
    switch self {
    case .general: return L10n.text("通用", "General")
    case .appearance: return L10n.text("外观", "Appearance")
    case .vault: return "Vault"
    case .privacy: return L10n.text("隐私与记录", "Privacy & Logs")
    case .remote: return L10n.text("远程访问", "Remote Access")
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

public enum MemorySectionKind: String, Codable, CaseIterable, Equatable, Identifiable, Sendable {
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
