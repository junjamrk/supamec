import AppKit
import SwiftUI

/// Native animated image view uses the frame timings embedded in Pachat's reconnecting GIF.
private struct ReconnectingImage: NSViewRepresentable {
  func makeNSView(context: Context) -> NSImageView {
    let view = NSImageView()
    view.imageScaling = .scaleProportionallyUpOrDown
    view.image = NSImage(contentsOf: Assets.file("reconnecting", ext: "gif"))
    view.animates = true
    return view
  }
  func updateNSView(_ view: NSImageView, context: Context) {}
  func sizeThatFits(_ proposal: ProposedViewSize, nsView: NSImageView, context: Context) -> CGSize?
  {
    proposal.replacingUnspecifiedDimensions(by: CGSize(width: 500, height: 190))
  }
}

struct OfflinePage: View {
  let detail: String
  let busy: Bool
  let retry: () -> Void
  let useLocal: () -> Void
  @ObservedObject private var preferences = DesktopPreferences.shared
  @Environment(\.accessibilityReduceMotion) private var reduced
  var body: some View {
    VStack(spacing: 0) {
      GeometryReader { bounds in
        ZStack(alignment: .bottom) {
          if busy && !preferences.reduceMotion && !reduced {
            ReconnectingImage().frame(width: min(500, bounds.size.width), height: 190).padding(
              .bottom, 14)
          } else if let still = Picture.image("unplugged") {
            Image(nsImage: still).resizable().scaledToFit().frame(maxWidth: 430, maxHeight: 240)
          }
        }.frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .bottom)
      }.frame(maxHeight: 240).blendMode(.multiply).accessibilityHidden(true)
      Text(preferences.text("连接已断开", "Can’t connect"))
        .font(Theme.font(28, .semibold)).padding(.top, 26)
      Text(detail).font(Theme.font(15.5)).foregroundStyle(Theme.muted).multilineTextAlignment(
        .center
      )
      .frame(maxWidth: 470).padding(.top, 10)
      Group {
        if busy {
          HStack(spacing: 10) {
            ProgressView().controlSize(.small)
            Text(preferences.text("正在重新连接…", "Reconnecting…"))
          }
          .font(Theme.font(15.5)).foregroundStyle(Theme.muted)
        } else {
          Button(action: retry) {
            Text(preferences.text("重新连接", "Try again")).font(Theme.font(15.5, .medium)).padding(
              .horizontal, 28
            ).frame(height: 46)
              .background(Theme.ink, in: Capsule()).foregroundStyle(.white)
          }.buttonStyle(.plain)
        }
      }.frame(height: 46).padding(.top, 24)
      Button(preferences.text("打开本机工作区", "Open local workspace"), action: useLocal)
        .font(Theme.font(13)).foregroundStyle(Theme.muted).padding(.top, 12)
    }.padding(24).frame(maxWidth: .infinity, maxHeight: .infinity)
      .background(
        LinearGradient(
          colors: [
            .init(rgb: 0xfff0e7), .init(rgb: 0xfeeef2), .init(rgb: 0xf4edfc), .init(rgb: 0xeaedff),
          ], startPoint: .top, endPoint: .bottom))
  }
}

struct LoadingRows: View {
  let compact: Bool
  @ObservedObject private var preferences = DesktopPreferences.shared
  @Environment(\.accessibilityReduceMotion) private var reduced
  var body: some View {
    TimelineView(.animation(minimumInterval: 0.05, paused: reduced || preferences.reduceMotion)) {
      tick in
      rows.opacity(
        reduced || preferences.reduceMotion
          ? 0.9 : 0.80 + 0.17 * cos(tick.date.timeIntervalSinceReferenceDate * 3))
    }.accessibilityElement(children: .ignore).accessibilityLabel(
      preferences.text("正在加载", "Loading"))
  }
  private var rows: some View {
    VStack(alignment: .leading, spacing: compact ? 17 : 27) {
      ForEach(0..<(compact ? 5 : 4), id: \.self) { i in row(i) }
    }
  }
  private func row(_ i: Int) -> some View {
    let width = CGFloat(compact ? 122 + (i % 2) * 24 : 242 + (i % 3) * 66)
    let avatar: CGFloat = compact ? 38 : 36
    return HStack(alignment: .top, spacing: 11) {
      Circle().fill(Color(rgb: 0xe8e4ec)).frame(width: avatar, height: avatar)
      VStack(alignment: .leading, spacing: 9) {
        Capsule().fill(Color(rgb: 0xe9e6ec)).frame(width: CGFloat(64 + i % 3 * 22), height: 10)
        RoundedRectangle(cornerRadius: compact ? 4 : 13).fill(Color(rgb: 0xf1eff4)).frame(
          maxWidth: width
        ).frame(height: compact ? 9 : 38)
      }.padding(.top, 3)
    }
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
