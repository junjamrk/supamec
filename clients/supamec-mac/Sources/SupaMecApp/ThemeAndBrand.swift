import AppKit
import CoreText
import SwiftUI
import SupaMecClient

extension Color {
  init(rgb: Int) {
    self.init(
      .sRGB, red: Double(rgb >> 16) / 255, green: Double((rgb >> 8) & 255) / 255,
      blue: Double(rgb & 255) / 255, opacity: 1)
  }
}

enum Theme {
  // Palette follows the active workbench theme (default: Option C Ligne Claire).
  static var bg: Color { Color(rgb: WorkbenchThemeStore.shared.active.bgHex) }
  static var surface: Color { Color(rgb: WorkbenchThemeStore.shared.active.surfaceHex) }
  static var ink: Color { Color(rgb: WorkbenchThemeStore.shared.active.inkHex) }
  static var muted: Color { Color(rgb: WorkbenchThemeStore.shared.active.mutedHex) }
  static var line: Color { Color(rgb: WorkbenchThemeStore.shared.active.lineHex) }
  static var agent: Color { Color(rgb: WorkbenchThemeStore.shared.active.agentHex) }
  static var purple: Color { Color(rgb: WorkbenchThemeStore.shared.active.badgeBgHex) }
  static var green: Color { Color(rgb: WorkbenchThemeStore.shared.active.greenHex) }
  static var rail: LinearGradient { WorkbenchThemeStore.shared.active.railGradient }
  static var sidebar: LinearGradient { WorkbenchThemeStore.shared.active.sidebarGradient }

  static func registerFont() {
    if let fontURL = SupaMecClientResources.figtreeFontURL
      ?? Bundle.main.url(forResource: "figtree", withExtension: "ttf", subdirectory: "assets")
      ?? Bundle.main.url(forResource: "figtree", withExtension: "ttf")
    {
      CTFontManagerRegisterFontsForURL(fontURL as CFURL, .process, nil)
    }
  }

  private static let fontCache = NSCache<NSString, NSFont>()
  static func nativeFont(_ size: CGFloat, _ weight: Font.Weight = .regular) -> NSFont {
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
