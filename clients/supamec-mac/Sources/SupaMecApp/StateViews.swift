import AppKit
import SwiftUI

/// Native animated image view uses the frame timings embedded in SupaMec's bundled module GIFs.
struct BundledAnimatedGif: NSViewRepresentable {
  let name: String
  var defaultSize = CGSize(width: 500, height: 190)
  var animates = true
  func makeNSView(context: Context) -> NSImageView {
    let view = NSImageView()
    view.imageScaling = .scaleProportionallyUpOrDown
    view.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
    view.setContentCompressionResistancePriority(.defaultLow, for: .vertical)
    let url = Assets.file(name, ext: "gif")
    if FileManager.default.fileExists(atPath: url.path) {
      view.image = NSImage(contentsOf: url)
    } else if let mainUrl = Bundle.main.url(forResource: name, withExtension: "gif", subdirectory: "assets") {
      view.image = NSImage(contentsOf: mainUrl)
    }
    view.animates = animates
    return view
  }
  func updateNSView(_ view: NSImageView, context: Context) {
    if view.animates != animates { view.animates = animates }
  }
  func sizeThatFits(_ proposal: ProposedViewSize, nsView: NSImageView, context: Context) -> CGSize?
  {
    proposal.replacingUnspecifiedDimensions(by: defaultSize)
  }
}

/// Authentic 3-Plane Cold-Boot Handshake Page displayed while SupaMec syncs initial Core snapshot.
struct SupaMecBootPage: View {
  @ObservedObject private var preferences = DesktopPreferences.shared
  @Environment(\.accessibilityReduceMotion) private var reduced
  var body: some View {
    let quiet = reduced || preferences.reduceMotion
    ScrollView {
      VStack(alignment: .leading, spacing: 18) {
        VStack(alignment: .leading, spacing: 14) {
          BundledAnimatedGif(
            name: "core-boot",
            defaultSize: CGSize(width: 640, height: 245),
            animates: !quiet
          )
          .frame(maxWidth: 640, maxHeight: 245)
          .clipShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
          .overlay(
            RoundedRectangle(cornerRadius: 14, style: .continuous)
              .stroke(Theme.ink.opacity(0.14), lineWidth: 1)
          )

          HStack(spacing: 8) {
            planeChip("PLANE A · 感知漏斗", "L0–L3 降噪与 SoR 核验", tint: Color(rgb: 0xe6f7f4), fg: Theme.green)
            planeChip("PLANE B · 双脑记忆", "Work / Private (L4) 隔离", tint: Color(rgb: 0xfef5e1), fg: Color(rgb: 0x9a5b13))
            planeChip("PLANE C · 沙箱运行时", "Seatbelt · Petits Mecs", tint: Theme.purple, fg: Theme.agent)
          }
        }
        .padding(18)
        .background(.white, in: RoundedRectangle(cornerRadius: 18, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 18, style: .continuous).stroke(Theme.ink, lineWidth: 1.5))

        LoadingRows(compact: false)
          .padding(.horizontal, 6)
      }
      .frame(maxWidth: 680, alignment: .leading)
      .padding(28)
      .frame(maxWidth: .infinity, alignment: .center)
    }
    .background(
      LinearGradient(
        colors: [Color(rgb: 0xfffdf9), Color(rgb: 0xfff8f0)],
        startPoint: .top,
        endPoint: .bottom
      )
    )
  }

  private func planeChip(_ title: String, _ sub: String, tint: Color, fg: Color) -> some View {
    VStack(alignment: .leading, spacing: 3) {
      Text(verbatim: title)
        .font(.system(size: 10.5, weight: .heavy, design: .monospaced))
        .foregroundStyle(fg)
      Text(verbatim: sub)
        .font(Theme.font(11.5, .medium))
        .foregroundStyle(Theme.muted)
        .lineLimit(1)
    }
    .padding(.horizontal, 10)
    .padding(.vertical, 8)
    .frame(maxWidth: .infinity, alignment: .leading)
    .background(tint, in: RoundedRectangle(cornerRadius: 11, style: .continuous))
    .overlay(RoundedRectangle(cornerRadius: 11, style: .continuous).stroke(Theme.ink.opacity(0.12), lineWidth: 1))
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
            BundledAnimatedGif(name: "reconnecting").frame(width: min(500, bounds.size.width), height: 190).padding(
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
            .init(rgb: 0xfff8f0), .init(rgb: 0xfbf2e6), .init(rgb: 0xf6ede2),
          ], startPoint: .top, endPoint: .bottom))
  }
}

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
