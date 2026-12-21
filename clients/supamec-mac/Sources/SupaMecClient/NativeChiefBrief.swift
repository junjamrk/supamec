import AppKit
import SwiftUI

@MainActor
struct NativeChiefBrief: View {
  let context: SessionContext

  var body: some View {
    NativeAutomationHost(context: context) { scope in
      HStack(alignment: .top, spacing: 14) {
        NativeLivingMecAvatar(memory: context.store.memory, size: 44)
        NativeAutomationRead(scope: scope, failureKey: "auto_results_failed") {
          try await NativeBriefingsSnapshot.load(scope)
        } content: { feed in
          let latest = feed.briefings.first
          HStack(alignment: .firstTextBaseline, spacing: 8) {
            Text(sessionText("brief_name")).font(Theme.font(14, .bold)).accessibilityAddTraits(.isHeader)
            if let latest {
              Badge(text: nativeShortStamp(latest.at), foreground: Theme.muted, background: Theme.ink.opacity(0.06))
            }
            Spacer()
            if latest != nil || !feed.windows.isEmpty {
              Button(sessionText("brief_full")) { context.navigation.showBriefings() }
                .buttonStyle(.link)
                .accessibilityIdentifier("briefing.open")
            }
          }
          NativeBriefingsAlerts(scope: scope, feed: feed)
          if let latest {
            NativeAutomationReport(scope: scope, result: latest)
          }
          if !feed.pending.isEmpty {
            Text(sessionText("auto_pending"))
              .font(Theme.font(12, .semibold)).foregroundStyle(.secondary)
              .accessibilityAddTraits(.isHeader)
            ForEach(feed.pending, id: \.id) { result in
              NativeBriefingLine(scope: scope, line: result.line, fallbackID: "briefing.pending." + result.id)
            }
          }
          if latest == nil && feed.pending.isEmpty && !feed.resultsFailed {
            if let window = feed.windows.first {
              Text(sessionText("auto_ledger_latest", ["at": nativeShortStamp(window.slot)])).foregroundStyle(.secondary)
            } else if !feed.ledgerFailed {
              Text(sessionText("brief_empty")).foregroundStyle(.secondary)
            }
          }
        }
      }
      .nativeAutomationCard()
    }
  }
}

/// The living Mec (web renderLivingAssistantAvatar): the built-in sprite plays its 16 frames; a custom avatar stays still.
@MainActor
struct NativeLivingMecAvatar: View {
  @ObservedObject var memory: DualBrainMemoryStore
  let size: CGFloat
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @Environment(\.scenePhase) private var phase

  private static let frames: [CGImage] = {
    guard let url = SupaMecClientResources.bundle.url(forResource: "supamec-sheet", withExtension: "png",
                                                       subdirectory: "sprites"),
          let sprite = NSImage(contentsOf: url)?.cgImage(forProposedRect: nil, context: nil, hints: nil) else { return [] }
    let width = sprite.width / 16
    return (0..<16).compactMap {
      sprite.cropping(to: CGRect(x: $0 * width, y: 0, width: width, height: sprite.height))
    }
  }()

  var body: some View {
    Group {
      if memory.profile.assistantAvatarKind == .asset,
         ["supamec", "hermes"].contains(memory.profile.assistantAvatarAsset), !Self.frames.isEmpty {
        TimelineView(.animation(minimumInterval: 0.125, paused: reduceMotion || phase != .active)) { timeline in
          let index = reduceMotion ? 0 : Int(timeline.date.timeIntervalSince1970 * 8) % Self.frames.count
          Image(decorative: Self.frames[index], scale: 2).resizable().interpolation(.high)
        }
      } else {
        SuperAssistantAvatarView(memory: memory, size: size)
      }
    }
    .frame(width: size, height: size)
    .background(.background)
    .clipShape(Circle())
    .overlay(Circle().strokeBorder(.tertiary))
    .accessibilityHidden(true)
  }
}
