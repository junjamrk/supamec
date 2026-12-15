import SwiftUI

// MARK: - Session Stage View (Core Harness Session Cockpit)

public struct SuperAgentSessionStageView: View {
  let sessionId: String
  @ObservedObject var store: SuperAgentStore
  @ObservedObject var harness: HarnessCockpitStore
  @ObservedObject var desk: DeskStore
  let onOpenEpisode: (String) -> Void

  public init(sessionId: String, store: SuperAgentStore, desk: DeskStore, onOpenEpisode: @escaping (String) -> Void) {
    self.sessionId = sessionId
    self.store = store
    self.harness = store.harness
    self.desk = desk
    self.onOpenEpisode = onOpenEpisode
  }

  private var harnessSession: HarnessSession? {
    harness.harnessSessions.first { $0.sessionId == sessionId }
  }

  public var body: some View {
    ZStack {
      if let hs = harnessSession {
        VStack(spacing: 0) {
          if desk.frozen { DeskFrozenBanner(desk: desk) }
          ScrollView {
            SuperAgentHarnessCockpitView(
              store: store,
              desk: desk,
              initialRunId: hs.runId,
              initialSessionId: hs.sessionId
            )
            .padding(24)
            .frame(maxWidth: 900)
            .frame(maxWidth: .infinity)
          }
        }
      } else {
        VStack(spacing: 10) {
          Text("未找到该 Harness 会话").font(Theme.font(14)).foregroundStyle(Theme.muted)
          Button("刷新 Core 会话状态") {
            Task { await harness.refreshHarnessState() }
          }.modifier(DeskPillStyle())
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
      }
      if desk.privacyMasked { DeskPrivacyOverlay(desk: desk) }
    }
    .background(.white)
    .foregroundStyle(Theme.ink)
    .buttonStyle(.plain)
    .task {
      desk.syncCoreToSuperAgent()
      await harness.refreshHarnessState()
    }
  }
}
