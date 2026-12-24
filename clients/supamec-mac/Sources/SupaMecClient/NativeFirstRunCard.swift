import SupaMecAPI
import SwiftUI

/// The first run, in place of an empty conversation: choose an agent that is already here, answer one question, done.
@MainActor
struct NativeFirstRunCard: View {
  let context: SessionContext
  let session: SessionRecord
  @ObservedObject var agents: NativeAgentConnection
  @State private var usingKey = false

  static func shows(_ agents: NativeAgentConnection) -> Bool { agents.status == .missing || agents.asksAboutReading }

  private var scope: NativeMarketScope {
    NativeMarketScope(context: context, owner: session.owner, destination: .session(session.id))
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 16) {
      if agents.asksAboutReading {
        NativeReadingQuestion(scope: scope, agents: agents, changed: refresh)
      } else {
        VStack(alignment: .leading, spacing: 5) {
          Text(sessionText("agent_first_title", ["name": context.store.memory.profile.assistantName]))
            .font(Theme.font(19, .bold)).accessibilityAddTraits(.isHeader).accessibilityIdentifier("chief.connect")
          Text(sessionText("agent_first_note")).font(Theme.font(13)).foregroundStyle(.secondary)
            .fixedSize(horizontal: false, vertical: true)
        }
        NativeAgentTiles(scope: scope, agents: agents, changed: refresh)
        Divider()
        Button(sessionText("agent_use_key")) { usingKey.toggle() }
          .buttonStyle(.plain).foregroundStyle(Theme.agent).font(Theme.font(12.5)).accessibilityIdentifier("agent.key.open")
        if usingKey { NativeAgentKeyForm(scope: scope, agents: agents, changed: refresh) }
      }
    }
    .padding(22)
    .frame(maxWidth: 640, alignment: .leading)
    .background(Theme.surface, in: RoundedRectangle(cornerRadius: 16))
    .overlay(RoundedRectangle(cornerRadius: 16).stroke(Theme.line, lineWidth: 1))
    .frame(maxWidth: .infinity)
    .accessibilityElement(children: .contain)
    .accessibilityIdentifier("chief.firstRun")
  }

  private func refresh() async {
    await context.refresh()
    await context.navigation.refreshPrograms(context.client)
  }
}
