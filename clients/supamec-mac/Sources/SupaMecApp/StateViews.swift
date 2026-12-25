import AppKit
import SwiftUI

struct EmptyPane: View {
  let icon: String
  let title: String
  let detail: String
  var body: some View {
    VStack(spacing: 11) {
      Image(systemName: icon).font(.system(size: 28, weight: .light)).foregroundStyle(Theme.agent)
        .frame(width: 68, height: 68).background(
          Theme.purple, in: RoundedRectangle(cornerRadius: 22))
      Text(title).font(Theme.font(20, .semibold)).padding(.top, 4)
      Text(detail).font(Theme.font(14)).foregroundStyle(Theme.muted).multilineTextAlignment(.center)
        .frame(maxWidth: 340)
    }.padding(20).frame(maxWidth: .infinity, maxHeight: .infinity)
  }
}

struct IconHover: ViewModifier {
  @State private var hovered = false
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @ObservedObject private var preferences = DesktopPreferences.shared
  func body(content: Content) -> some View {
    content.background(
      Color.white.opacity(hovered ? 0.72 : 0), in: RoundedRectangle(cornerRadius: 9)
    )
    .scaleEffect(hovered && !reduceMotion && !preferences.reduceMotion ? 1.06 : 1)
    .animation(
      reduceMotion || preferences.reduceMotion ? nil : .easeOut(duration: 0.13), value: hovered
    )
    .onHover { hovered = $0 }
  }
}
