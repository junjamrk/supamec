import SupaMecAPI
import SwiftUI

extension SessionContext {
  /// Puts an assistant on the left or takes it off. Work can be sent to it either way.
  func list(_ row: SessionRecord, on: Bool) async {
    do {
      let reply = try await client.send(CoreAPI.patchSession(sessionId: row.id, .init(listed: on)))
      await refresh()
      if on { navigation.open(reply.session.id) } else if navigation.current?.id == row.id { navigation.showChief() }
    } catch {
      store.showToast(sessionText("assistant_list_failed"))
    }
  }
}

/// "+" on the left: the assistants that are already here, one click each, and setting up a new one below them.
@MainActor
struct NativeAddAssistantView: View {
  let context: SessionContext
  @ObservedObject private var navigation: SessionNavigation
  @State private var adding: String?

  init(context: SessionContext) {
    self.context = context
    navigation = context.navigation
  }

  var body: some View {
    NativeMarketSheet(title: sessionText("session_add"), busy: adding != nil, close: { navigation.sheet = nil }) {
      if navigation.offeredAssistants.isEmpty {
        Text(sessionText("assistant_none_offered")).foregroundStyle(.secondary)
      } else {
        Text(sessionText("assistant_offered_note")).font(.callout).foregroundStyle(.secondary)
      }
      ForEach(navigation.offeredAssistants, id: \.id) { row in
        NativeOfferedAssistant(context: context, row: row, adding: $adding)
      }
    } footer: {
      Button(sessionText("assistant_custom")) { navigation.sheet = .customAssistant }
        .accessibilityIdentifier("assistant.custom")
    }
    .accessibilityIdentifier("assistant.add")
  }
}

/// One assistant the owner can add. The picker and Settings show the same row.
@MainActor
struct NativeOfferedAssistant: View {
  let context: SessionContext
  let row: SessionRecord
  @Binding var adding: String?

  /// Samples describe themselves in the shared strings; a detected agent says that it is one.
  private var about: String {
    guard let spec = row.specId else { return "" }
    let key = "assistant_about_" + spec.replacingOccurrences(of: "-", with: "_")
    let text = sessionText(key)
    let what = text == key ? sessionText("assistant_about_agent") : text
    return context.navigation.isReady(row) ? what : what + " · " + sessionText("assistant_needs_key")
  }

  var body: some View {
    HStack(spacing: 12) {
      icon
      VStack(alignment: .leading, spacing: 3) {
        Text(verbatim: sessionCatalogLabel(row.title)).font(.headline)
        Text(verbatim: about).font(.callout).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
      }
      Spacer(minLength: 8)
      Button(sessionText("assistant_add")) {
        adding = row.id
        Task {
          await context.list(row, on: true)
          adding = nil
          if context.navigation.sheet == .newAssistant { context.navigation.sheet = nil }
        }
      }
      .buttonStyle(.borderedProminent)
      .disabled(adding != nil)
      .accessibilityLabel(sessionText("assistant_add") + " · " + sessionCatalogLabel(row.title))
      .accessibilityIdentifier("assistant.add." + (row.specId ?? row.id))
    }
    .nativeMarketCard()
  }

  @ViewBuilder private var icon: some View {
    let preset = nativeProgramPreset(row.specId.flatMap { context.navigation.programs[$0] })
    if preset == .custom {
      NativeSessionIcon(row: row, size: 34)
    } else {
      CliSpriteIconView(preset: preset, size: 28).frame(width: 34, height: 34)
    }
  }
}
