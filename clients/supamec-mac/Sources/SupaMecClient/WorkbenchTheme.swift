import AppKit
import SwiftUI

/// A workbench colour theme. Built-ins mirror popular VS Code themes; users can
/// import any VS Code theme JSON (`colors` map) and it is persisted locally.
public struct WorkbenchThemePreset: Codable, Identifiable, Equatable, Sendable {
  public let id: String
  public let name: String
  public let subtitle: String
  public let uiTheme: String
  public let isDark: Bool
  public let bgHex: Int
  public let surfaceHex: Int
  public let inkHex: Int
  public let mutedHex: Int
  public let lineHex: Int
  public let agentHex: Int
  public let badgeBgHex: Int
  public let greenHex: Int
  public let railStops: [Int]
  public let sidebarStops: [Int]
  /// Optional gradient locations (same count as the stops); evenly spaced when nil.
  public var railLocations: [Double]? = nil
  public var sidebarLocations: [Double]? = nil

  public static let defaultLightId = "supamec-ligne-claire"
  public static let defaultDarkId = "supamec-dakar-night"

  public static let builtins: [WorkbenchThemePreset] = [
    WorkbenchThemePreset(
      id: defaultLightId, name: "SupaMec 清线暖彩（默认）", subtitle: "Ligne Claire 多色粉彩渐变",
      uiTheme: "vs", isDark: false, bgHex: 0xfffdf9, surfaceHex: 0xffffff, inkHex: 0x18181b,
      mutedHex: 0x666a73, lineHex: 0xe9e2d8, agentHex: 0xe04f33, badgeBgHex: 0xfdece8, greenHex: 0x0f766e,
      railStops: [0xffe7da, 0xfde4de, 0xf6efe6, 0xddf3ee, 0xdae7f8],
      sidebarStops: [0xfff2e8, 0xfffaf5, 0xfaf8f5, 0xf4f8f7],
      railLocations: [0, 0.28, 0.56, 0.82, 1],
      sidebarLocations: [0, 0.22, 0.72, 1]
    ),
    WorkbenchThemePreset(
      id: "github-light-default", name: "GitHub Light Default", subtitle: "极简冷白工程工作台",
      uiTheme: "vs", isDark: false, bgHex: 0xffffff, surfaceHex: 0xffffff, inkHex: 0x1f2328,
      mutedHex: 0x59636e, lineHex: 0xd0d7de, agentHex: 0x0969da, badgeBgHex: 0xddf4ff, greenHex: 0x1a7f37,
      railStops: [0xe8eff8, 0xeef2f6, 0xe6f4ef],
      sidebarStops: [0xf3f6fa, 0xf6f8fa]
    ),
    WorkbenchThemePreset(
      id: "solarized-light", name: "Solarized Light", subtitle: "经典护眼羊皮纸阅读配色",
      uiTheme: "vs", isDark: false, bgHex: 0xfdf6e3, surfaceHex: 0xfffbf0, inkHex: 0x073642,
      mutedHex: 0x586e75, lineHex: 0xdcd5be, agentHex: 0xcb4b16, badgeBgHex: 0xf5e6d3, greenHex: 0x2aa198,
      railStops: [0xeadfc8, 0xe5dec9, 0xd9e5dc],
      sidebarStops: [0xf1ead6, 0xeee8d5]
    ),
    WorkbenchThemePreset(
      id: "rose-pine-dawn", name: "Rosé Pine Dawn", subtitle: "晨曦松林玫瑰粉雾",
      uiTheme: "vs", isDark: false, bgHex: 0xfffaf3, surfaceHex: 0xffffff, inkHex: 0x464261,
      mutedHex: 0x797593, lineHex: 0xe4dfde, agentHex: 0xb4637a, badgeBgHex: 0xfae8ec, greenHex: 0x286983,
      railStops: [0xf7e7e4, 0xf2e9e1, 0xe4edf0],
      sidebarStops: [0xfbf1ec, 0xfaf4ed]
    ),
    WorkbenchThemePreset(
      id: defaultDarkId, name: "SupaMec 达喀尔夜航（默认深色）", subtitle: "夜航微光渐变 · 朱砂与薄荷",
      uiTheme: "vs-dark", isDark: true, bgHex: 0x111318, surfaceHex: 0x1b1f28, inkHex: 0xf4f0ea,
      mutedHex: 0x9ba1b0, lineHex: 0x2a2f3c, agentHex: 0xff6b4a, badgeBgHex: 0x35201e, greenHex: 0x2dd4bf,
      railStops: [0x2a1a19, 0x1f1b24, 0x152325, 0x161f2f],
      sidebarStops: [0x1d191e, 0x16181f, 0x14171e]
    ),
    WorkbenchThemePreset(
      id: "vscode-dark-modern", name: "VS Code Dark Modern", subtitle: "VS Code 官方默认现代深色",
      uiTheme: "vs-dark", isDark: true, bgHex: 0x1f1f1f, surfaceHex: 0x252526, inkHex: 0xe4e4e4,
      mutedHex: 0x9d9d9d, lineHex: 0x333333, agentHex: 0x0078d4, badgeBgHex: 0x132f4c, greenHex: 0x4ec9b0,
      railStops: [0x181818, 0x1b1d21],
      sidebarStops: [0x181818, 0x1a1a1a]
    ),
    WorkbenchThemePreset(
      id: "catppuccin-mocha", name: "Catppuccin Mocha", subtitle: "摩卡粉彩夜色 · Mauve × Teal",
      uiTheme: "vs-dark", isDark: true, bgHex: 0x1e1e2e, surfaceHex: 0x26273a, inkHex: 0xcdd6f4,
      mutedHex: 0xa6adc8, lineHex: 0x36384f, agentHex: 0xcba6f7, badgeBgHex: 0x302744, greenHex: 0x94e2d5,
      railStops: [0x1f1926, 0x161624, 0x142026],
      sidebarStops: [0x1c192a, 0x181825]
    ),
    WorkbenchThemePreset(
      id: "tokyo-night", name: "Tokyo Night", subtitle: "东京午夜深蓝霓虹",
      uiTheme: "vs-dark", isDark: true, bgHex: 0x1a1b26, surfaceHex: 0x222436, inkHex: 0xc8d3f5,
      mutedHex: 0x7982a9, lineHex: 0x2f3549, agentHex: 0x7aa2f7, badgeBgHex: 0x222d4a, greenHex: 0x73daca,
      railStops: [0x191b29, 0x16161e, 0x152028],
      sidebarStops: [0x181924, 0x16161e]
    ),
    WorkbenchThemePreset(
      id: "hc-midnight", name: "High Contrast Dark", subtitle: "VS Code 无障碍纯黑高对比度",
      uiTheme: "hc-black", isDark: true, bgHex: 0x000000, surfaceHex: 0x0a0d12, inkHex: 0xffffff,
      mutedHex: 0xd4d4d4, lineHex: 0x6fc3df, agentHex: 0xf38518, badgeBgHex: 0x241605, greenHex: 0x89d185,
      railStops: [0x000000, 0x000000],
      sidebarStops: [0x000000, 0x000000]
    ),
  ]

  public var railGradient: LinearGradient { Self.gradient(railStops, railLocations) }
  public var sidebarGradient: LinearGradient { Self.gradient(sidebarStops, sidebarLocations) }

  static func gradient(_ stops: [Int], _ locations: [Double]?) -> LinearGradient {
    guard let locations, locations.count == stops.count else {
      return LinearGradient(colors: stops.map { Color(rgb: $0) }, startPoint: .top, endPoint: .bottom)
    }
    return LinearGradient(
      stops: zip(stops, locations).map { .init(color: Color(rgb: $0), location: $1) },
      startPoint: .top, endPoint: .bottom)
  }

  /// Maps a VS Code colour theme JSON (`name`, `type`, `colors`) onto workbench slots.
  public static func fromVSCode(_ data: Data, fallbackName: String) throws -> WorkbenchThemePreset {
    // VS Code theme files are JSONC (comments, trailing commas); JSON5 parsing accepts both.
    guard let obj = try JSONSerialization.jsonObject(with: data, options: [.json5Allowed]) as? [String: Any],
          let colors = obj["colors"] as? [String: Any] else {
      throw NSError(domain: "SupaMecTheme", code: 1, userInfo: [
        NSLocalizedDescriptionKey: L10n.text("缺少有效的 VS Code colors 字段", "Missing a valid VS Code \"colors\" map"),
      ])
    }
    func hex(_ key: String, _ fallback: Int) -> Int {
      guard let raw = (colors[key] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines),
            raw.hasPrefix("#") else { return fallback }
      return Int(String(raw.dropFirst().prefix(6)), radix: 16) ?? fallback
    }
    let name = (obj["name"] as? String) ?? fallbackName
    let type = (obj["type"] as? String) ?? "dark"
    let dark = type == "dark" || type == "hcDark"
    let bg = hex("editor.background", dark ? 0x1e1e2e : 0xffffff)
    let side = hex("sideBar.background", dark ? 0x181825 : 0xf6f8fa)
    let rail = hex("activityBar.background", side)
    return WorkbenchThemePreset(
      id: "custom-\(name.lowercased().replacingOccurrences(of: " ", with: "-"))",
      name: name,
      subtitle: L10n.text("导入的 VS Code 主题", "Imported VS Code theme"),
      uiTheme: dark ? "vs-dark" : "vs",
      isDark: dark,
      bgHex: bg,
      surfaceHex: hex("editorWidget.background", bg),
      inkHex: hex("editor.foreground", dark ? 0xf4f0ea : 0x18181b),
      mutedHex: hex("descriptionForeground", dark ? 0x9ba1b0 : 0x666a73),
      lineHex: hex("sideBar.border", dark ? 0x2f3549 : 0xe9e2d8),
      agentHex: hex("button.background", dark ? 0xff6b4a : 0xe04f33),
      badgeBgHex: dark ? 0x2b2538 : 0xfdece8,
      greenHex: hex("testing.iconPassed", dark ? 0x2dd4bf : 0x0f766e),
      railStops: [rail, side],
      sidebarStops: [side, bg]
    )
  }
}

/// Selected workbench theme. `Theme.*` colours read `active`, and the app root
/// keys its view tree on `active.id` so a switch re-renders everything.
public final class WorkbenchThemeStore: ObservableObject, @unchecked Sendable {
  public static let shared = WorkbenchThemeStore()
  private let defaults: UserDefaults
  private let themeKey = "supamec.workbench.colorTheme"
  private let autoKey = "supamec.workbench.autoDetectColorScheme"
  private let customKey = "supamec.workbench.customThemes"
  private var appearanceObserver: NSObjectProtocol?

  @Published public var selectedThemeId: String {
    didSet { defaults.set(selectedThemeId, forKey: themeKey); syncWindowAppearance() }
  }
  @Published public var autoDetectColorScheme: Bool {
    didSet { defaults.set(autoDetectColorScheme, forKey: autoKey); syncWindowAppearance() }
  }
  @Published public private(set) var customThemes: [WorkbenchThemePreset] {
    didSet { defaults.set(try? JSONEncoder().encode(customThemes), forKey: customKey) }
  }

  public init(defaults: UserDefaults = .standard) {
    self.defaults = defaults
    selectedThemeId = defaults.string(forKey: themeKey) ?? WorkbenchThemePreset.defaultLightId
    autoDetectColorScheme = defaults.bool(forKey: autoKey)
    customThemes = defaults.data(forKey: customKey)
      .flatMap { try? JSONDecoder().decode([WorkbenchThemePreset].self, from: $0) } ?? []
    // With auto-detect on, `active` depends on the system appearance; republish when it flips.
    appearanceObserver = DistributedNotificationCenter.default().addObserver(
      forName: Notification.Name("AppleInterfaceThemeChangedNotification"), object: nil, queue: .main
    ) { [weak self] _ in
      guard let self, self.autoDetectColorScheme else { return }
      self.objectWillChange.send()
      self.syncWindowAppearance()
    }
  }

  public var allThemes: [WorkbenchThemePreset] { WorkbenchThemePreset.builtins + customThemes }

  public var active: WorkbenchThemePreset {
    let id: String
    if autoDetectColorScheme {
      let dark = NSApp?.effectiveAppearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
      id = dark ? WorkbenchThemePreset.defaultDarkId : WorkbenchThemePreset.defaultLightId
    } else {
      id = selectedThemeId
    }
    return allThemes.first(where: { $0.id == id }) ?? WorkbenchThemePreset.builtins[0]
  }

  public func select(_ id: String) {
    if autoDetectColorScheme { autoDetectColorScheme = false }
    selectedThemeId = id
  }

  @discardableResult
  public func importVSCodeJson(_ data: Data, fallbackName: String = "Imported Theme") throws -> WorkbenchThemePreset {
    let preset = try WorkbenchThemePreset.fromVSCode(data, fallbackName: fallbackName)
    customThemes.removeAll(where: { $0.id == preset.id })
    customThemes.insert(preset, at: 0)
    select(preset.id)
    return preset
  }

  public func syncWindowAppearance() {
    let dark = active.isDark
    DispatchQueue.main.async {
      let target = NSAppearance(named: dark ? .darkAqua : .aqua)
      NSApp?.windows.forEach { $0.appearance = target }
    }
  }
}
