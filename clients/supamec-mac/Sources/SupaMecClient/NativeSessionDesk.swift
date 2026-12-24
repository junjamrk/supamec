import SupaMecAPI
import SwiftUI

@MainActor
public struct NativeSessionDesk: View {
  private typealias DroppedLink = (target: NativeLibraryTarget, url: URL)

  private let context: SessionContext
  private let sourceRow: (SourceMessage, CGFloat) -> AnyView
  private let messageSize: CGFloat
  private let reduceMotion: Bool
  @ObservedObject private var navigation: SessionNavigation
  @ObservedObject private var store: SuperAgentStore
  @ObservedObject private var desk: DeskStore
  @State private var droppedLink: DroppedLink?
  @State private var observedOwner: String?

  public init(
    reader: CoreInbox, reduceMotion: Bool, messageSize: CGFloat,
    sourceRow: @escaping (SourceMessage, CGFloat) -> AnyView
  ) {
    let store = reader.superAgent
    context = SessionContext(reader: reader, navigation: store.navigation)
    self.sourceRow = sourceRow
    self.messageSize = messageSize
    self.reduceMotion = reduceMotion
    self.store = store
    navigation = store.navigation
    desk = reader.desk
  }

  public var body: some View {
    ZStack {
      if desk.privacyMasked {
        DeskPrivacyOverlay(desk: desk)
      } else {
        HStack(spacing: 0) {
          if !store.dockCollapsed { NativeAssistantDock(context: context, reduced: reduceMotion) }
          NativeSessionSidebar(context: context, reduced: reduceMotion, onDrop: acceptDrop).frame(width: 276)
          Divider()
          VStack(spacing: 0) {
            if desk.frozen { DeskFrozenBanner(desk: desk) }
            stage.frame(maxWidth: .infinity, maxHeight: .infinity)
          }
          .background(Theme.surface)
        }
        .animation(reduceMotion ? nil : .easeOut(duration: 0.15), value: navigation.selection)
        .sheet(item: $navigation.sheet, onDismiss: sheetClosed) { [droppedLink] target in
          sheet(target, droppedLink: droppedLink).id(target.id)
        }
        .task { await observe() }
        .onReceive(navigation.agents.$programs.map(NativeAgentConnection.ready).removeDuplicates().dropFirst()) { _ in
          Task {
            await context.refresh()
            await navigation.refreshPrograms(context.client)
          }
        }
        .task(id: ObjectIdentifier(context.client)) { await navigation.agents.follow(context.client) }
        .task(id: navigation.invalidation) {
          do { try await Task.sleep(for: .milliseconds(160)) } catch { return }
          await context.refresh()
          await desk.refreshFrozenState()
          await desk.refreshLedgerIfNeeded()
        }
        .onChange(of: navigation.selection) { next in
          if let pending = store.pendingDispatch, pending.specId != navigation.current?.specId {
            store.pendingDispatch = nil
          }
          if next == .desk || navigation.current?.kind == .superagent {
            Task { await desk.refresh() }
          }
          Task { await navigation.refreshPolicy(context.client) }
        }
      }
    }
    .frame(maxWidth: .infinity, maxHeight: .infinity)
    .onChange(of: desk.privacyMasked) { masked in
      if masked {
        droppedLink = nil
        navigation.chiefFocus = nil
        desk.cancelActiveChiefTurn()
      }
    }
    .onChange(of: navigation.chief?.owner) { nextOwner in
      if observedOwner != nil && observedOwner != nextOwner {
        navigation.chiefFocus = nil
        desk.cancelActiveChiefTurn()
      }
      observedOwner = nextOwner
    }
  }

  private func observe() async {
    while !Task.isCancelled {
      await context.refresh()
      guard !Task.isCancelled else { return }
      await desk.refreshFrozenState()
      await navigation.refreshPolicy(context.client)
      await navigation.refreshPrograms(context.client)
      await desk.refreshLedgerIfNeeded()
      if let chief = navigation.chief, navigation.selection != .briefings, navigation.current?.kind != .superagent {
        let scope = NativeAutomationScope(context: context, owner: chief.owner, chiefID: chief.id)
        _ = try? await NativeBriefingsSnapshot.load(scope)
      }
      do { try await Task.sleep(for: .seconds(15)) } catch { break }
    }
  }

  private func acceptDrop(_ urls: [URL], on row: SessionRecord) -> Bool {
    guard !desk.privacyMasked, navigation.sheet == nil,
          let target = NativeLibraryTarget(context: context, sessionID: row.id, specID: nil),
          target.session(in: context)?.owner == row.owner, let drop = NativeLibraryDrop(urls) else { return false }
    switch drop {
    case .files(let files):
      navigation.openLibrary(row.id, files: files)
    case .link(let url):
      navigation.openRoom(row.id)
      droppedLink = (target, url)
      navigation.sheet = .knowledge(row.id)
    }
    return true
  }

  private func sheetClosed() {
    droppedLink = nil
    navigation.finishImport()
    Task {
      await context.refresh()
      await navigation.refreshPrograms(context.client)
    }
  }

  @ViewBuilder private func sheet(_ target: SessionSheet, droppedLink: DroppedLink?) -> some View {
    switch target {
    case .newAssistant:
      NativeAddAssistantView(context: context)
    case .customAssistant:
      NativeSetupView(context: context, specID: nil)
    case .setup(let id):
      NativeSetupView(context: context, specID: id)
    case .knowledge(let id):
      if let droppedLink, navigation.current?.id == id, droppedLink.target.session(in: context)?.id == id {
        NativeLibraryView(context: context, sessionID: id, droppedLink: droppedLink.url)
      } else {
        NativeLibraryView(context: context, sessionID: id, specID: nil, initialURLs: navigation.files(for: id))
      }
    case .notes(let spec):
      NativeLibraryView(context: context, sessionID: nil, specID: spec)
    case .automation(let spec):
      NativeAutomationEditor(context: context, specID: spec)
    }
  }

  @ViewBuilder private var stage: some View {
    switch navigation.selection {
    case .desk:
      PersonalDeskConversation(inbox: context.reader, messageSize: messageSize, english: L10n.isEnglish,
                               reduceMotion: reduceMotion, sourceRow: sourceRow)
    case .settings:
      NativeMarketView(context: context)
    case .market:
      NativeStoreView(context: context)
    case .briefings:
      NativeBriefingsView(context: context)
    case .execution(let id):
      if let owner = navigation.chief?.owner {
        NativeExecutionPage(context: context, owner: owner, sessionID: id)
          .id(id)
          .id(SessionConnection(context, owner: owner))
      } else {
        retry
      }
    case .session, nil:
      if let current = navigation.current {
        render(current)
          .id(current.owner + "/" + current.id)
          .dropDestination(for: URL.self) { urls, _ in
            navigation.current?.id == current.id && acceptDrop(urls, on: current)
          }
      } else if navigation.failed {
        retry
      } else {
        ProgressView().controlSize(.small)
      }
    }
  }

  @ViewBuilder private func render(_ row: SessionRecord) -> some View {
    switch (row.kind, row.surface) {
    case (.superagent, "builtin:chief"):
      PersonalAgentChatView(context: context, session: row)
    case (.brain, "builtin:brain"):
      NativeBrainView(context: context)
    case (.assistant, "builtin:assistant"):
      NativeAssistantView(context: context, session: row)
    case (_, "builtin:table"), (_, "builtin:board"):
      NativeBuiltinSurfacesView(context: context, session: row)
    case (.connection, "builtin:feed"), (.connection, "builtin:conversation"):
      NativeConnectionFeedConversationView(context: context, session: row)
    case (.person, "builtin:conversation"), (.group, "builtin:conversation"),
         (.connection, "builtin:review"), (.worktree, "builtin:worktree"),
         (.app, "builtin:feed"), (.app, "builtin:review"), (.app, "builtin:conversation"):
      NativeRoomView(context: context, session: row)
    case (.app, _) where row.surface.hasPrefix("ui://"),
         (.connection, _) where row.surface.hasPrefix("ui://"):
      VStack(spacing: 0) {
        NativeSessionHeader(context: context, row: row)
        Divider()
        NativePackageSurface(context: context, session: row).frame(maxWidth: .infinity, maxHeight: .infinity)
      }
    default:
      Text(sessionText("macUnknownView")).foregroundStyle(.secondary)
    }
  }

  private var retry: some View {
    VStack(spacing: 12) {
      Text(sessionText("macIndexFailed")).foregroundStyle(.secondary)
      Button(sessionText("macRetry")) { Task { await context.refresh() } }.buttonStyle(.bordered)
    }
  }
}
