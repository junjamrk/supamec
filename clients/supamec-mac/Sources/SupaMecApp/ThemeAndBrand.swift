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
  // Option C (Ligne Claire) palette: ink charcoal, muted slate, warm line, cinnabar terracotta agent, warm blush, deep teal.
  static let ink = Color(rgb: 0x18181b), muted = Color(rgb: 0x666a73), line = Color(rgb: 0xe9e2d8)
  static let agent = Color(rgb: 0xe04f33), purple = Color(rgb: 0xfdece8),
    green = Color(rgb: 0x0f766e)
  static let rail = LinearGradient(
    stops: [
      .init(color: Color(rgb: 0xffe7da), location: 0),
      .init(color: Color(rgb: 0xfde4de), location: 0.28),
      .init(color: Color(rgb: 0xf6efe6), location: 0.56),
      .init(color: Color(rgb: 0xddf3ee), location: 0.82),
      .init(color: Color(rgb: 0xdae7f8), location: 1),
    ], startPoint: .top, endPoint: .bottom)
  static let sidebar = LinearGradient(
    stops: [
      .init(color: Color(rgb: 0xfff2e8), location: 0),
      .init(color: Color(rgb: 0xfffaf5), location: 0.22),
      .init(color: Color(rgb: 0xfaf8f5), location: 0.72),
      .init(color: Color(rgb: 0xf4f8f7), location: 1),
    ], startPoint: .top, endPoint: .bottom)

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
