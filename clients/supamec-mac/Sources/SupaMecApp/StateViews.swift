import AppKit
import SwiftUI

/// Native animated image view uses the frame timings embedded in SupaMec's bundled module GIFs.

struct LoadingRows: View {
  let compact: Bool
  @ObservedObject private var preferences = DesktopPreferences.shared
  @Environment(\.accessibilityReduceMotion) private var reduced
  var body: some View {
    TimelineView(.animation(minimumInterval: 0.04, paused: reduced || preferences.reduceMotion)) {
      tick in
      let phase = reduced || preferences.reduceMotion
        ? 0.0 : tick.date.timeIntervalSinceReferenceDate * 2.6
      VStack(alignment: .leading, spacing: compact ? 15 : 22) {
        if !compact {
          HStack(spacing: 8) {
            Circle()
              .fill(Color(rgb: 0x14b8a6))
              .frame(width: 7, height: 7)
              .opacity(reduced || preferences.reduceMotion ? 1.0 : 0.55 + 0.45 * (0.5 + 0.5 * sin(phase * 1.4)))
            Text(preferences.text("Salut mec · 正在同步本机双脑与待办…", "Salut mec · Syncing local workspace…"))
              .font(Theme.font(12, .semibold))
              .foregroundStyle(Theme.muted)
          }
          .padding(.horizontal, 10)
          .padding(.vertical, 5)
          .background(Color(rgb: 0xfff8f0), in: Capsule())
        }
        ForEach(0..<(compact ? 5 : 4), id: \.self) { i in
          row(i, wave: phase - Double(i) * 0.45, staticMode: reduced || preferences.reduceMotion)
        }
      }
    }.accessibilityElement(children: .ignore).accessibilityLabel(
      preferences.text("正在加载", "Loading"))
  }
  private func row(_ i: Int, wave: Double, staticMode: Bool) -> some View {
    let width = CGFloat(compact ? 122 + (i % 2) * 24 : 242 + (i % 3) * 66)
    let avatar: CGFloat = compact ? 38 : 36
    let shimmer = staticMode ? 0.92 : 0.72 + 0.26 * (0.5 + 0.5 * cos(wave))
    return HStack(alignment: .top, spacing: 11) {
      Circle().fill(Color(rgb: 0xefe6da)).frame(width: avatar, height: avatar)
      VStack(alignment: .leading, spacing: 9) {
        Capsule().fill(Color(rgb: 0xece2d5)).frame(width: CGFloat(64 + i % 3 * 22), height: 10)
        RoundedRectangle(cornerRadius: compact ? 4 : 13).fill(Color(rgb: 0xf6ede2)).frame(
          maxWidth: width
        ).frame(height: compact ? 9 : 38)
      }.padding(.top, 3)
    }
    .opacity(shimmer)
  }
}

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
