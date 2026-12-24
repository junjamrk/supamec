import SupaMecAPI
import SwiftUI

/// A task drawn with its session's avatar; without a person or group session, the counterpart's first character.
struct DeskEpisodeAvatar: View {
  let episode: DeskEpisode
  let size: CGFloat

  var body: some View {
    if let room = episode.room, room.kind == .person || room.kind == .group {
      NativeSessionIcon(row: room, size: size)
    } else {
      DeskAssetAvatar(assetName: nil, label: episode.person, color: Color(rgb: 0xe04f33), size: size)
    }
  }
}

/// The web's .progress-track: a filled share of the time allowed, or a pulsing bar while an assistant works.
struct DeskProgressBar: View {
  let value: Double?
  let tint: Color
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @State private var pulse = false

  var body: some View {
    GeometryReader { geo in
      Capsule().fill(DeskColors.control(light: 0xefeff2))
        .overlay(alignment: .leading) {
          Capsule().fill(tint)
            .frame(width: geo.size.width * CGFloat(min(1, max(0, value ?? 1))))
            .opacity(value == nil ? (pulse ? 0.35 : 0.9) : 1)
        }
    }
    .frame(height: 5)
    .onAppear {
      guard value == nil, !reduceMotion else { return }
      withAnimation(.easeInOut(duration: 0.9).repeatForever(autoreverses: true)) { pulse = true }
    }
    .accessibilityHidden(true)
  }
}

struct DeskCanvasView: View {
  static let zoomRange: ClosedRange<CGFloat> = 0.75...1.25

  @ObservedObject var desk: DeskStore
  let store: SuperAgentStore
  @ObservedObject var navigation: SessionNavigation
  @Binding var pins: [String: CGPoint]
  @Binding var zoom: CGFloat
  let onOpenEpisode: (String) -> Void
  let onOpenRuleEditor: (String) -> Void

  var body: some View {
    NativeClueCanvasView(
      desk: desk,
      store: store,
      navigation: navigation,
      onOpenEpisode: onOpenEpisode
    )
  }
}
