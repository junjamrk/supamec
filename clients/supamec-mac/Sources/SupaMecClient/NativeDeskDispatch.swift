import SupaMecAPI
import SwiftUI

struct NativeDeskDispatch: View {
  private let store: SuperAgentStore
  private let episodeId: String
  private let inline: Bool
  @ObservedObject private var navigation: SessionNavigation

  init(store: SuperAgentStore, episodeId: String, inline: Bool = false) {
    self.store = store
    self.episodeId = episodeId
    self.inline = inline
    self.navigation = store.navigation
  }

  var body: some View {
    if inline {
      DeskFlowLayout(spacing: 8, lineSpacing: 8) {
        let suggested = navigation.suggestedAssistant?.specId
        ForEach(navigation.assistants, id: \.id) { row in
          if let specId = row.specId {
            let name = sessionCatalogLabel(row.title)
            Button {
              store.requestDispatch(specId: specId, episodeId: episodeId)
            } label: {
              HStack(spacing: 6) {
                NativeSessionIcon(row: row, size: 18)
                Text(verbatim: sessionText(specId == suggested ? "desk_detail_ask_suggested" : "desk_detail_ask",
                                           ["name": name]))
              }
              .font(Theme.font(12, .semibold))
              .foregroundStyle(specId == suggested ? Theme.agent : Theme.ink)
              .padding(.horizontal, 10).frame(height: 30)
              .background(specId == suggested ? Theme.purple : DeskColors.control(), in: Capsule())
              .overlay(Capsule().stroke(specId == suggested ? Theme.agent.opacity(0.4) : .clear, lineWidth: 1))
            }
            .accessibilityIdentifier("detail.assign." + specId)
          }
        }
        if navigation.assistants.isEmpty { unavailable }
      }
    } else {
      Menu { choices } label: {
        HStack(spacing: 4) {
          Text(sessionText("macDeskAssign"))
          Image(systemName: "chevron.down").font(.system(size: 9, weight: .semibold))
        }
        .font(Theme.font(11.5, .semibold))
        .padding(.horizontal, 9).frame(height: 24)
        .foregroundStyle(Theme.agent)
        .background(Theme.purple, in: Capsule())
      }
      .menuStyle(.borderlessButton)
      .menuIndicator(.hidden)
      .fixedSize()
      .help(sessionText("session_assistant"))
    }
  }

  @ViewBuilder private var unavailable: some View {
    Text(sessionText(navigation.failed ? "tree_unavailable" : "session_help"))
    Button(sessionText("settings_new_assistant")) { navigation.sheet = .newAssistant }
  }

  @ViewBuilder private var choices: some View {
    let assistants = navigation.assistants
    if assistants.isEmpty {
      unavailable
    } else {
      ForEach(assistants, id: \.id) { row in
        if let specId = row.specId {
          Button {
            store.requestDispatch(specId: specId, episodeId: episodeId)
          } label: {
            Text(verbatim: sessionCatalogLabel(row.title)).lineLimit(1)
          }
        }
      }
    }
  }
}

extension View {
  func deskEpisodeDrag(_ episode: DeskEpisode) -> some View {
    onDrag {
      NSItemProvider(object: (SuperAgentStore.dragEpisodePrefix + episode.id) as NSString)
    } preview: {
      Label(episode.title, systemImage: "rectangle.on.rectangle")
        .font(Theme.font(12, .semibold)).lineLimit(2)
        .frame(maxWidth: 240, alignment: .leading).padding(10)
        .background(.regularMaterial, in: RoundedRectangle(cornerRadius: 10))
    }
  }
}
