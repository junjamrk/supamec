import SupaMecAPI
import SwiftUI

/// The Dock (web index.html runtime-dock, runtime-ui.js renderDock): the assistants the owner added in runtime order with their
/// status, the add slot, then language, theme, the market and settings, and the owner's avatar at the bottom.
@MainActor
struct NativeAssistantDock: View {
  let context: SessionContext
  let reduced: Bool
  @ObservedObject private var navigation: SessionNavigation
  @ObservedObject private var harness: HarnessCockpitStore
  @ObservedObject private var memory: DualBrainMemoryStore
  @StateObject private var sprites = SpritePlayerCoordinator()
  @AppStorage(L10n.languageKey) private var language = "system"
  @State private var target: String?
  @State private var themes = false

  init(context: SessionContext, reduced: Bool) {
    self.context = context
    self.reduced = reduced
    navigation = context.navigation
    harness = context.store.harness
    memory = context.store.memory
  }

  var body: some View {
    VStack(spacing: 10) {
      ScrollView(.vertical, showsIndicators: false) {
        VStack(spacing: 9) {
          ForEach(navigation.railAssistants, id: \.id) { row in
            if let spec = row.specId { slot(row, spec: spec) }
          }
          if !navigation.railAssistants.isEmpty { Divider().frame(width: 32) }
          Button { navigation.sheet = .newAssistant } label: {
            Image(systemName: "plus").font(.system(size: 15, weight: .medium))
              .foregroundStyle(.secondary).frame(width: 36, height: 36)
              .overlay(RoundedRectangle(cornerRadius: 12).stroke(Theme.line, style: StrokeStyle(lineWidth: 1.3, dash: [4, 3])))
              .contentShape(Rectangle())
          }
          .buttonStyle(.plain)
          .accessibilityIdentifier("dock.add")
          .accessibilityLabel(sessionText("session_add")).help(sessionText("session_add"))
        }.frame(maxWidth: .infinity).padding(.vertical, 3)
      }
      Button { language = L10n.isEnglish(language: language) ? "zh" : "en" } label: {
        Text(verbatim: L10n.isEnglish ? "中" : "EN").font(.system(size: 11.5, weight: .bold, design: .monospaced))
          .foregroundStyle(Theme.muted).frame(width: 36, height: 30).contentShape(Rectangle())
      }
      .buttonStyle(.plain)
      .help(sessionText("rail_lang_tip")).accessibilityLabel(sessionText("railLanguage"))
      .accessibilityIdentifier("dock.language")
      Button { themes.toggle() } label: {
        Image(systemName: "paintpalette").font(.system(size: 17))
          .foregroundStyle(themes ? Theme.agent : Theme.muted).frame(width: 36, height: 32).contentShape(Rectangle())
      }
      .buttonStyle(.plain)
      .help(sessionText("rail_theme_tip")).accessibilityLabel(sessionText("railTheme"))
      .accessibilityIdentifier("dock.theme")
      .popover(isPresented: $themes, arrowEdge: .trailing) {
        WorkbenchThemePicker(store: WorkbenchThemeStore.shared).padding(16).frame(width: 360)
      }
      Button { navigation.showMarket() } label: {
        Image(systemName: "square.grid.2x2").font(.system(size: 17))
          .foregroundStyle(navigation.selection == .market ? Theme.agent : Theme.muted)
          .frame(width: 36, height: 34).contentShape(Rectangle())
      }
      .buttonStyle(.plain)
      .help(sessionText("settings_market")).accessibilityLabel(sessionText("settings_market"))
      .accessibilityIdentifier("dock.market")
      Button { navigation.showSettings() } label: {
        Image(systemName: "gearshape").font(.system(size: 18))
          .foregroundStyle(navigation.selection == .settings ? Theme.agent : Theme.muted)
          .frame(width: 36, height: 34).contentShape(Rectangle())
      }
      .buttonStyle(.plain)
      .help(sessionText("setup_toggle") + " (⌘,)").accessibilityLabel(sessionText("setup_toggle"))
      .accessibilityIdentifier("dock.settings")
      Divider().frame(width: 32)
      Button { context.store.openProfile() } label: {
        SuperOwnerAvatarView(store: context.store, size: 36)
      }
      .buttonStyle(.plain)
      .help(owner).accessibilityLabel(owner)
      .accessibilityIdentifier("dock.me")
    }
    .padding(.top, 34).padding(.bottom, 16).frame(width: 62)
    .background(Theme.surface)
    .overlay(alignment: .trailing) { Divider() }
    .onDisappear { sprites.stopAll() }
    .task(id: navigation.invalidation) {
      await harness.refreshHarnessState()
      await harness.fetchPendingApprovalsFromCore()
    }
  }

  private var owner: String {
    sessionText("profile_dock_tip", ["name": memory.profile.name.isEmpty ? sessionText("me_short") : memory.profile.name])
  }

  private enum Status { case ready, running, blocked, offline }

  /// An assistant's light (web runtime-ui.js runtimeVisualState): its program cannot run, one of its executions waits
  /// on the owner, one is running, or it is ready.
  private func status(_ row: SessionRecord, spec: String) -> (Status, Int) {
    let mine = harness.activeExecutions.filter { $0.session.agentSpecId == spec }
    if !navigation.isReady(row) { return (.offline, mine.count) }
    if mine.contains(where: \.blocked) { return (.blocked, mine.count) }
    return (mine.isEmpty ? .ready : .running, mine.count)
  }

  private func slot(_ row: SessionRecord, spec: String) -> some View {
    let name = sessionCatalogLabel(row.title)
    let selected = navigation.current?.id == row.id
    let highlighted = target == row.id
    let preset = nativeProgramPreset(navigation.programs[spec])
    let (state, count) = status(row, spec: spec)
    let light: Color = switch state {
    case .blocked: Color(rgb: 0xd4892a)
    case .running: Theme.agent
    case .offline: Color(rgb: 0xa8a8ae)
    case .ready: Theme.green
    }
    return Button { navigation.open(row.id) } label: {
      Group {
        if preset == .custom {
          DeskAssetAvatar(assetName: nil, label: name, color: Theme.agent, size: 30)
        } else {
          CliSpriteIconView(preset: preset, size: 30, frameIndex: sprites.frame(for: spec, reduceMotion: reduced),
                            muted: state == .offline)
        }
      }
      .frame(width: 43, height: 43)
      .background((selected || highlighted) ? Theme.purple : Color.clear, in: RoundedRectangle(cornerRadius: 13))
      .overlay(RoundedRectangle(cornerRadius: 13).stroke(highlighted ? Theme.green : selected ? Theme.agent : .clear, lineWidth: 1.4))
      .overlay {
        if state == .running {
          RoundedRectangle(cornerRadius: 12).trim(from: 0, to: 0.22)
            .stroke(Theme.agent, style: StrokeStyle(lineWidth: 2, lineCap: .round))
            .frame(width: 41, height: 41)
        }
      }
      .overlay(alignment: .bottomTrailing) {
        Circle().fill(light).frame(width: 9, height: 9)
          .overlay(Circle().stroke(Theme.surface, lineWidth: 2)).offset(x: 3, y: 3)
      }
      .overlay(alignment: .topTrailing) {
        if count > 0 {
          Text(String(count)).font(Theme.font(9.5, .bold)).monospacedDigit().foregroundStyle(DeskColors.isDark ? Theme.bg : Color.white)
            .padding(.horizontal, 4).frame(minWidth: 15, minHeight: 15)
            .background(Theme.agent, in: Capsule()).offset(x: 5, y: -5)
        }
      }
      .overlay(alignment: .leading) {
        if selected { Capsule().fill(Theme.agent).frame(width: 3, height: 20).offset(x: -9) }
      }
      .frame(width: 56).contentShape(Rectangle())
    }
    .buttonStyle(.plain)
    .help(sessionText("macDockHelp", ["name": name]))
    .accessibilityLabel(name)
    .accessibilityIdentifier("dock." + spec)
    .accessibilityAddTraits(selected ? .isSelected : [])
    .onHover { inside in
      sprites.hoverChanged(runtimeId: spec, preset: preset, inside: inside, reduceMotion: reduced)
    }
    .contextMenu {
      Button(sessionText("setup_title")) { navigation.sheet = .setup(spec) }
      Button(sessionText("macLibrary")) { navigation.sheet = .knowledge(row.id) }
      Button(sessionText("macNotes")) { navigation.sheet = .notes(spec) }
      Divider()
      Button(sessionText("assistant_unlist")) { Task { await context.list(row, on: false) } }
    }
    .dropDestination(for: String.self) { strings, _ in
      guard strings.count == 1, let id = strings.first.flatMap(SuperAgentStore.parseDraggedEpisodeId),
            context.desk.episodes.contains(where: { $0.id == id }) else { return false }
      context.store.requestDispatch(specId: spec, episodeId: id)
      return true
    } isTargeted: { inside in
      if inside { target = row.id } else if target == row.id { target = nil }
    }
  }
}

/// The CLI icon for an assistant's program: the last word of the runtime id that names a known CLI.
func nativeProgramPreset(_ program: String?) -> CliPreset {
  let parts = (program ?? "").lowercased().split { !$0.isLetter && !$0.isNumber }
  return parts.reversed().compactMap { CliPreset(rawValue: String($0)) }.first ?? .custom
}
