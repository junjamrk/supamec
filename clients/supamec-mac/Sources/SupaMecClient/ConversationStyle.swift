import AppKit
import CoreText
import SwiftUI

extension Color {
  init(rgb: Int) {
    self.init(
      .sRGB, red: Double(rgb >> 16) / 255, green: Double((rgb >> 8) & 255) / 255,
      blue: Double(rgb & 255) / 255, opacity: 1)
  }
}
public struct WorkbenchThemePreset: Identifiable, Equatable, Sendable {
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

  public static let builtins: [WorkbenchThemePreset] = [
    WorkbenchThemePreset(
      id: "supamec-ligne-claire", name: "SupaMec 清线暖彩（默认）", subtitle: "Ligne Claire 多色粉彩渐变",
      uiTheme: "vs", isDark: false, bgHex: 0xfffdf9, surfaceHex: 0xffffff, inkHex: 0x18181b,
      mutedHex: 0x666a73, lineHex: 0xe9e2d8, agentHex: 0xe04f33, badgeBgHex: 0xfdece8, greenHex: 0x0f766e,
      railStops: [0xffe7da, 0xfde4de, 0xf6efe6, 0xddf3ee, 0xdae7f8],
      sidebarStops: [0xfff2e8, 0xfffaf5, 0xfaf8f5, 0xf4f8f7]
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
      id: "supamec-dakar-night", name: "SupaMec 达喀尔夜航（默认深色）", subtitle: "夜航微光渐变 · 朱砂与薄荷",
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
}

public final class WorkbenchThemeStore: ObservableObject, @unchecked Sendable {
  public static let shared = WorkbenchThemeStore()
  private let themeKey = "supamec.workbench.colorTheme"
  private let autoKey = "supamec.workbench.autoDetectColorScheme"

  @Published public var selectedThemeId: String {
    didSet {
      UserDefaults.standard.set(selectedThemeId, forKey: themeKey)
      syncWindowAppearance()
    }
  }
  @Published public var autoDetectColorScheme: Bool {
    didSet {
      UserDefaults.standard.set(autoDetectColorScheme, forKey: autoKey)
      syncWindowAppearance()
    }
  }
  @Published public var customThemes: [WorkbenchThemePreset] = []

  private init() {
    self.selectedThemeId = UserDefaults.standard.string(forKey: themeKey) ?? "supamec-ligne-claire"
    self.autoDetectColorScheme = UserDefaults.standard.bool(forKey: autoKey)
  }

  public var allThemes: [WorkbenchThemePreset] {
    WorkbenchThemePreset.builtins + customThemes
  }

  public var active: WorkbenchThemePreset {
    if autoDetectColorScheme {
      let sysDark = NSApp?.effectiveAppearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
      let targetId = sysDark ? "supamec-dakar-night" : "supamec-ligne-claire"
      return allThemes.first(where: { $0.id == targetId }) ?? WorkbenchThemePreset.builtins[0]
    }
    return allThemes.first(where: { $0.id == selectedThemeId }) ?? WorkbenchThemePreset.builtins[0]
  }

  public func select(_ id: String) {
    if autoDetectColorScheme { autoDetectColorScheme = false }
    selectedThemeId = id
  }

  public func importVSCodeJson(_ data: Data, fallbackName: String = "Imported Theme") throws -> WorkbenchThemePreset {
    guard let obj = try JSONSerialization.jsonObject(with: data) as? [String: Any],
          let colors = obj["colors"] as? [String: Any] else {
      throw NSError(domain: "SupaMecTheme", code: 1, userInfo: [NSLocalizedDescriptionKey: "缺少有效的 VS Code colors 字段"])
    }
    func parseHex(_ key: String, _ fallback: Int) -> Int {
      guard let raw = (colors[key] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines),
            raw.hasPrefix("#") else { return fallback }
      let hex = String(raw.dropFirst().prefix(6))
      return Int(hex, radix: 16) ?? fallback
    }
    let name = (obj["name"] as? String) ?? fallbackName
    let typeStr = (obj["type"] as? String) ?? "dark"
    let dark = typeStr == "dark" || typeStr == "hcDark"
    let bg = parseHex("editor.background", dark ? 0x1e1e2e : 0xffffff)
    let side = parseHex("sideBar.background", dark ? 0x181825 : 0xf6f8fa)
    let rail = parseHex("activityBar.background", side)
    let preset = WorkbenchThemePreset(
      id: "custom-\(name.lowercased().replacingOccurrences(of: " ", with: "-"))",
      name: name,
      subtitle: "用户导入的 VS Code 主题 JSON",
      uiTheme: dark ? "vs-dark" : "vs",
      isDark: dark,
      bgHex: bg,
      surfaceHex: parseHex("editorWidget.background", bg),
      inkHex: parseHex("editor.foreground", dark ? 0xf4f0ea : 0x18181b),
      mutedHex: parseHex("descriptionForeground", dark ? 0x9ba1b0 : 0x666a73),
      lineHex: parseHex("sideBar.border", dark ? 0x2f3549 : 0xe9e2d8),
      agentHex: parseHex("button.background", dark ? 0xff6b4a : 0xe04f33),
      badgeBgHex: dark ? 0x2b2538 : 0xfdece8,
      greenHex: parseHex("testing.iconPassed", dark ? 0x2dd4bf : 0x0f766e),
      railStops: [rail, side],
      sidebarStops: [side, bg]
    )
    customThemes.removeAll(where: { $0.id == preset.id })
    customThemes.insert(preset, at: 0)
    select(preset.id)
    return preset
  }

  public func syncWindowAppearance() {
    let dark = active.isDark
    DispatchQueue.main.async {
      guard let app = NSApp else { return }
      let target = NSAppearance(named: dark ? .darkAqua : .aqua)
      for win in app.windows {
        win.appearance = target
      }
    }
  }
}

enum Theme {
  static var bg: Color { Color(rgb: WorkbenchThemeStore.shared.active.bgHex) }
  static var surface: Color { Color(rgb: WorkbenchThemeStore.shared.active.surfaceHex) }
  static var ink: Color { Color(rgb: WorkbenchThemeStore.shared.active.inkHex) }
  static var muted: Color { Color(rgb: WorkbenchThemeStore.shared.active.mutedHex) }
  static var line: Color { Color(rgb: WorkbenchThemeStore.shared.active.lineHex) }
  static var agent: Color { Color(rgb: WorkbenchThemeStore.shared.active.agentHex) }
  static var purple: Color { Color(rgb: WorkbenchThemeStore.shared.active.badgeBgHex) }
  static var green: Color { Color(rgb: WorkbenchThemeStore.shared.active.greenHex) }
  static var rail: LinearGradient {
    LinearGradient(
      colors: WorkbenchThemeStore.shared.active.railStops.map { Color(rgb: $0) },
      startPoint: .top, endPoint: .bottom)
  }
  static var sidebar: LinearGradient {
    LinearGradient(
      colors: WorkbenchThemeStore.shared.active.sidebarStops.map { Color(rgb: $0) },
      startPoint: .top, endPoint: .bottom)
  }
  private static let registeredFont: Void = {
    if let url = Bundle.main.url(forResource: "figtree", withExtension: "ttf", subdirectory: "assets")
        ?? Bundle.module.url(forResource: "figtree", withExtension: "ttf") {
      CTFontManagerRegisterFontsForURL(url as CFURL, .process, nil)
    }
  }()
  private static let fontCache = NSCache<NSString, NSFont>()
  static func nativeFont(_ size: CGFloat, _ weight: Font.Weight = .regular) -> NSFont {
    _ = registeredFont
    let value =
      weight == .bold
      ? 700 : weight == .semibold ? 600 : weight == .medium ? 500 : weight == .light ? 300 : 400
    let key = (String(Double(size)) + "-" + String(value)) as NSString
    if let cached = fontCache.object(forKey: key) { return cached }
    let descriptor = NSFontDescriptor(fontAttributes: [
      .name: "Figtree-Light", .variation: [NSNumber(value: 0x7767_6874): NSNumber(value: value)],
    ])
    let font = NSFont(descriptor: descriptor, size: size) ?? .systemFont(ofSize: size)
    fontCache.setObject(font, forKey: key)
    return font
  }
  static func font(_ size: CGFloat, _ weight: Font.Weight = .regular) -> Font {
    Font(nativeFont(size, weight))
  }
}
struct Avatar: View {
  let label: String
  let size: CGFloat
  static func initialColor(_ label: String) -> Color {
    let colors = [0x905b20, 0x17634e, 0x475d88, 0xa64532, 0x765387, 0x905e51]
    let sum = label.utf8.reduce(UInt32(0)) { $0 &* 31 &+ UInt32($1) }
    return Color(rgb: colors[Int(sum % UInt32(colors.count))])
  }

  var body: some View {
    Text(String(label.prefix(1)).uppercased()).font(Theme.font(size * 0.42, .semibold))
      .foregroundStyle(.white).frame(width: size, height: size)
      .background(Self.initialColor(label), in: Circle()).accessibilityHidden(true)
  }
}
struct Badge: View {
  let text: String
  let foreground: Color
  let background: Color
  var body: some View {
    Text(text).font(Theme.font(11, .semibold)).foregroundStyle(foreground).padding(.horizontal, 7)
      .frame(height: 19).background(background, in: Capsule()).fixedSize()
  }
}

/// Native AppKit animated GIF banner grounded in SupaMec's bundled module collateral (`Resources/assets/<name>.gif`).
/// Automatically pauses on frame 0 when `reduceMotion` is enabled.
public struct SupaMecGifBannerView: View {
  public let name: String
  public let aspect: CGFloat
  public let reduceMotion: Bool

  public init(name: String, aspect: CGFloat = 640.0 / 230.0, reduceMotion: Bool = false) {
    self.name = name
    self.aspect = aspect
    self.reduceMotion = reduceMotion
  }

  fileprivate static func resolveURL(_ name: String) -> URL? {
    if let url = Bundle.main.url(forResource: name, withExtension: "gif", subdirectory: "assets") {
      return url
    }
    if let url = Bundle.main.resourceURL?.appendingPathComponent("assets/\(name).gif"),
       FileManager.default.fileExists(atPath: url.path) {
      return url
    }
    return nil
  }

  public var body: some View {
    if let url = Self.resolveURL(name) {
      SupaMecGifNSView(url: url, animates: !reduceMotion)
        .aspectRatio(aspect, contentMode: .fit)
        .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
        .overlay(
          RoundedRectangle(cornerRadius: 12, style: .continuous)
            .stroke(Theme.ink.opacity(0.14), lineWidth: 1)
        )
        .accessibilityHidden(true)
    }
  }
}

private struct SupaMecGifNSView: NSViewRepresentable {
  let url: URL
  let animates: Bool

  func makeNSView(context: Context) -> NSImageView {
    let v = NSImageView()
    v.imageScaling = .scaleProportionallyUpOrDown
    v.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
    v.setContentCompressionResistancePriority(.defaultLow, for: .vertical)
    v.image = NSImage(contentsOf: url)
    v.animates = animates
    return v
  }

  func updateNSView(_ nsView: NSImageView, context: Context) {
    if nsView.animates != animates {
      nsView.animates = animates
    }
  }
}
struct Bubble: Shape {
  var own = false
  func path(in r: CGRect) -> Path {
    let big = min(16, r.height / 2, r.width / 2)
    let small = min(6, big)
    var p = Path()
    p.move(to: CGPoint(x: small, y: 0))
    p.addLine(to: CGPoint(x: r.maxX - big, y: 0))
    p.addQuadCurve(to: CGPoint(x: r.maxX, y: big), control: CGPoint(x: r.maxX, y: 0))
    p.addLine(to: CGPoint(x: r.maxX, y: r.maxY - big))
    p.addQuadCurve(to: CGPoint(x: r.maxX - big, y: r.maxY), control: CGPoint(x: r.maxX, y: r.maxY))
    p.addLine(to: CGPoint(x: big, y: r.maxY))
    p.addQuadCurve(to: CGPoint(x: 0, y: r.maxY - big), control: CGPoint(x: 0, y: r.maxY))
    p.addLine(to: CGPoint(x: 0, y: small))
    p.addQuadCurve(to: CGPoint(x: small, y: 0), control: .zero)
    p.closeSubpath()
    return own ? p.applying(CGAffineTransform(a: -1, b: 0, c: 0, d: 1, tx: r.width, ty: 0)) : p
  }
}
