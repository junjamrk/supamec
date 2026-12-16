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

  private static let registeredFont: Void = {
    if let url = Bundle.main.url(forResource: "figtree", withExtension: "ttf", subdirectory: "assets")
      ?? SupaMecClientResources.bundle.url(forResource: "figtree", withExtension: "ttf")
    {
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
    if let url = SupaMecClientResources.bundle.url(forResource: name, withExtension: "gif", subdirectory: "assets") {
      return url
    }
    let packageAssets = URL(fileURLWithPath: #filePath)
      .deletingLastPathComponent()
      .deletingLastPathComponent()
      .deletingLastPathComponent()
      .appendingPathComponent("Resources/assets/\(name).gif")
    if FileManager.default.fileExists(atPath: packageAssets.path) {
      return packageAssets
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
