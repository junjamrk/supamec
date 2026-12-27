import SupaMecAPI
import SwiftUI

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
  @ObservedObject var desk: DeskStore
  let store: SuperAgentStore
  @ObservedObject var navigation: SessionNavigation
  @Binding var pins: [String: CGPoint]
  @Binding var zoom: CGFloat
  let onOpenEpisode: (String) -> Void
  let onOpenRuleEditor: (String) -> Void
  var onInspectEvidence: ((DeskDrawerContent) -> Void)? = nil

  var body: some View {
    NativeClueCanvasView(
      desk: desk,
      store: store,
      navigation: navigation,
      onOpenEpisode: onOpenEpisode
    )
  }
}
