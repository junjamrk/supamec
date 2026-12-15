import AppKit
import SwiftUI

struct Picture: View {
  let key: String
  let width: CGFloat
  let height: CGFloat
  init(_ key: String, _ width: CGFloat, _ height: CGFloat? = nil) {
    self.key = key
    self.width = width
    self.height = height ?? width
  }
  private static let cache = NSCache<NSString, NSImage>()
  static func image(_ key: String) -> NSImage? {
    if let found = cache.object(forKey: key as NSString) { return found }
    guard let img = NSImage(contentsOf: Assets.file(key)) else { return nil }
    cache.setObject(img, forKey: key as NSString)
    return img
  }
  var body: some View {
    Group {
      if let image = Self.image(key) {
        Image(nsImage: image).resizable().interpolation(.high)
      } else {
        Color.clear
      }
    }.frame(width: width, height: height).accessibilityHidden(true)
  }
}
struct Avatar: View {
  let key: String?
  let label: String
  let size: CGFloat
  static func initialColor(_ label: String) -> Color {
    let colors = [0x905b20, 0x17634e, 0x475d88, 0xa64532, 0x765387, 0x905e51]
    let sum = label.utf8.reduce(UInt32(0)) { $0 &* 31 &+ UInt32($1) }
    return Color(rgb: colors[Int(sum % UInt32(colors.count))])
  }
  var body: some View {
    if let key, key != "W", Picture.image(key) != nil {
      Picture(key, size).clipShape(Circle())
    } else {
      Text(String(label.prefix(1)).uppercased()).font(Theme.font(size * 0.42, .semibold))
        .foregroundStyle(.white)
        .frame(width: size, height: size).background(
          key == "W" ? Theme.green : Self.initialColor(label), in: Circle()
        ).accessibilityHidden(
          true)
    }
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
