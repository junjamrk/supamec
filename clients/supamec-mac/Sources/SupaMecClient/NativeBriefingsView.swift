import SwiftUI

@MainActor
struct NativeBriefingsView: View {
  let context: SessionContext

  var body: some View {
    NativeAutomationHost(context: context) { scope in
      VStack(spacing: 0) {
        HStack(spacing: 14) {
          Text(sessionText("past_briefings"))
            .font(.title2.bold())
            .accessibilityAddTraits(.isHeader)
          Spacer()
          NativeAutomationRefresh(scope: scope)
          Button { context.navigation.showChief() } label: {
            Label(sessionText("brief_home"), systemImage: "chevron.left")
          }
        }
        .padding(.horizontal, 22).padding(.vertical, 16)
        Divider()
        ScrollView {
          NativeAutomationRead(scope: scope, failureKey: "auto_results_failed") {
            try await NativeBriefingsSnapshot.load(scope)
          } content: { feed in
            let index = NativeBriefingIndex(scope.sessions)
            LazyVStack(alignment: .leading, spacing: 12) {
              NativeBriefingsAlerts(scope: scope, feed: feed)
              if !feed.resultsFailed {
                section(sessionText("brief_name"), count: feed.briefings.count, symbol: "newspaper")
                if feed.briefings.isEmpty {
                  Text(sessionText("brief_empty"))
                    .foregroundStyle(.secondary)
                    .padding(.vertical, 12)
                }
                ForEach(feed.briefings, id: \.id) { result in
                  NativeBriefingDisclosure(title: nativeResultTitle(result), detail: nativeAutomationStamp(result.at),
                                           initiallyOpen: result.id == feed.briefings.first?.id) {
                    NativeAutomationReport(scope: scope, result: result)
                  }
                }
              }
              if !feed.windows.isEmpty {
                section(sessionText("auto_ledger_history"), count: feed.windows.count, symbol: "list.bullet.rectangle")
                  .padding(.top, 12)
                ForEach(feed.windows, id: \.slot) { window in
                  NativeBriefingDisclosure(title: nativeAutomationStamp(window.slot), detail: window.interval) {
                    NativeBriefingLedger(scope: scope, index: index, window: window, desk: context.desk)
                  }
                }
              }
            }
          }
          .frame(maxWidth: 900, alignment: .leading)
          .padding(22)
          .frame(maxWidth: .infinity)
        }
      }
      .frame(maxWidth: .infinity, maxHeight: .infinity)
      .background(Color(nsColor: .windowBackgroundColor))
    }
  }

  private func section(_ title: String, count: Int, symbol: String) -> some View {
    HStack {
      Label(title, systemImage: symbol)
      Text(verbatim: String(count)).monospacedDigit().foregroundStyle(.secondary)
    }
    .font(.headline)
    .accessibilityElement(children: .combine)
    .accessibilityAddTraits(.isHeader)
  }
}

@MainActor
struct NativeBriefingsAlerts: View {
  let scope: NativeAutomationScope
  let feed: NativeBriefingsSnapshot

  var body: some View {
    if feed.resultsFailed {
      NativeAutomationFailure(message: sessionText("auto_results_failed"), retry: scope.invalidate)
    }
    if feed.ledgerFailed {
      NativeAutomationFailure(message: sessionText("mac_automation_ledgerFailed"), retry: scope.invalidate)
    }
  }
}

@MainActor
private struct NativeBriefingDisclosure<Content: View>: View {
  let title: String
  let detail: String
  @State private var expanded: Bool
  private let content: () -> Content

  init(title: String, detail: String, initiallyOpen: Bool = false, @ViewBuilder content: @escaping () -> Content) {
    self.title = title
    self.detail = detail
    self.content = content
    _expanded = State(initialValue: initiallyOpen)
  }

  var body: some View {
    DisclosureGroup(isExpanded: $expanded) {
      content().padding(.top, 10)
    } label: {
      VStack(alignment: .leading, spacing: 4) {
        Text(verbatim: title).font(.headline)
        Text(verbatim: detail).font(.callout.monospacedDigit()).foregroundStyle(.secondary)
      }
      .frame(maxWidth: .infinity, alignment: .leading)
      .contentShape(Rectangle())
      .onTapGesture { expanded.toggle() }
    }
    .nativeAutomationCard()
  }
}

@MainActor
private struct NativeBriefingLedger: View {
  let scope: NativeAutomationScope
  let index: NativeBriefingIndex
  let window: NativeBriefingWindow
  @ObservedObject var desk: DeskStore
  @State private var unavailable = false

  var body: some View {
    VStack(alignment: .leading, spacing: 10) {
      if window.entries.isEmpty {
        Text(sessionText("setup_empty")).foregroundStyle(.secondary)
      }
      ForEach(window.entries.indices, id: \.self) { offset in
        let item = window.entries[offset]
        if offset > 0 { Divider() }
        HStack(spacing: 16) {
          VStack(alignment: .leading, spacing: 4) {
            Text(verbatim: item.title).fixedSize(horizontal: false, vertical: true).textSelection(.enabled)
            Text(verbatim: [item.label, item.project].filter { !$0.isEmpty }.joined(separator: " · "))
              .font(.callout)
              .foregroundStyle(.secondary)
          }
          Spacer(minLength: 0)
          if let sessionID = index.session(for: item) {
            Button(sessionText("session_open")) {
              guard scope.isCurrent, scope.session(sessionID) != nil else {
                unavailable = true
                return
              }
              scope.context.navigation.open(sessionID)
            }
            .buttonStyle(.link)
          } else if let id = item.obligationID, let episode = desk.episodes.first(where: { episode in
            episode.members.contains { $0.owner == item.owner && $0.id == id }
          }) {
            Button(sessionText("session_last_seen")) {
              guard scope.isCurrent, desk.episodes.contains(where: { $0.id == episode.id }) else {
                unavailable = true
                return
              }
              scope.context.openEpisode(episode.id)
            }
            .buttonStyle(.link)
          }
        }
      }
    }
    .frame(maxWidth: .infinity, alignment: .leading)
    .alert(sessionText("mac_automation_missingSession"), isPresented: $unavailable) {
      Button(sessionText("computer_refresh")) {
        scope.invalidate()
        Task { await scope.context.refresh() }
      }
      Button(sessionText("btn_close"), role: .cancel) {}
    }
  }
}
