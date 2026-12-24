import SwiftUI
import SupaMecAPI

@MainActor
public struct NativeMarketView: View {
  private let context: SessionContext
  @AppStorage(L10n.languageKey) private var language = "system"
  @ObservedObject private var navigation: SessionNavigation

  public init(context: SessionContext) {
    self.context = context
    navigation = context.navigation
  }

  public var body: some View { nativeMarketPage(context, .settings).id(language) }
}

/// The market: apps, scenario packs and sources to add. It has its own button on the left, beside Settings.
@MainActor
public struct NativeStoreView: View {
  private let context: SessionContext
  @AppStorage(L10n.languageKey) private var language = "system"
  @ObservedObject private var navigation: SessionNavigation

  public init(context: SessionContext) {
    self.context = context
    navigation = context.navigation
  }

  public var body: some View { nativeMarketPage(context, .market).id(language) }
}

@MainActor @ViewBuilder
private func nativeMarketPage(_ context: SessionContext, _ page: SessionDestination) -> some View {
  if let owner = context.navigation.chief?.owner {
    let scope = NativeMarketScope(context: context, owner: owner, destination: page)
    NativeMarketStage(scope: scope).id(scope.id)
  } else {
    NativeMarketFailure(message: sessionText("mac_settings_identity")) { await context.refresh() }.padding()
  }
}

@MainActor
struct NativeMarketScope {
  let context: SessionContext
  let id: SessionConnection
  /// The page this belongs to. Its requests stop counting once the owner has left it.
  let destination: SessionDestination
  var navigation: SessionNavigation { context.navigation }
  var client: CoreClient { context.client }

  init(context: SessionContext, owner: String, destination: SessionDestination = .settings) {
    self.context = context
    self.destination = destination
    id = SessionConnection(context, owner: owner)
  }

  func check(writing: Bool = false) throws {
    try id.check(context, destination: destination, writing: writing)
  }

  func failure(_ error: Error, _ key: String) -> String {
    switch error {
    case CoreError.identityChanged: return sessionText("mac_settings_identity")
    case CoreError.forbidden: return sessionText("settings_owner_only")
    default: return sessionText(key)
    }
  }

  func open(_ row: SessionRecord) {
    guard (try? check()) != nil, !navigation.failed, row.owner == id.owner,
          let current = navigation.rows.first(where: { $0.id == row.id }),
          current.owner == row.owner, current.kind == row.kind, current.packId == row.packId,
          current.specId == row.specId, current.source?.id == row.source?.id else {
      context.store.showToast(sessionText("mac_settings_sessionChanged"))
      return
    }
    navigation.open(row.id)
  }
}

@MainActor
final class NativeMarketResource<Value>: ObservableObject {
  @Published private(set) var value: Value?
  @Published private(set) var loading = false
  @Published private(set) var error: String?
  private var request = UUID()

  func load(_ scope: NativeMarketScope, _ failure: String, _ read: () async throws -> Value) async {
    let current = UUID()
    request = current
    loading = true
    error = nil
    defer { if current == request { loading = false } }
    do {
      try scope.check()
      let result = try await read()
      try scope.check()
      if current == request { value = result }
    } catch {
      guard current == request, !Task.isCancelled else { return }
      value = nil
      self.error = scope.failure(error, failure)
    }
  }

  func replace(_ value: Value) {
    request = UUID()
    self.value = value
    error = nil
    loading = false
  }
}

@MainActor
private struct NativeMarketStage: View {
  let scope: NativeMarketScope
  @ObservedObject private var navigation: SessionNavigation
  @StateObject private var market: AppMarketModel
  @StateObject private var packs = NativeMarketResource<[ScenarioPackSummary]>()
  @StateObject private var sources = NativeMarketResource<[SourceListing]>()
  @StateObject private var specs = NativeMarketResource<[AgentSpec]>()
  @State private var adding: String?
  @State private var providerNames: [String: String] = [:]
  @State private var enabling: String?
  @State private var packError: String?
  @State private var restartNotice: String?
  @State private var storeSearch = ""
  @State private var storeFilterTab: NativeUnifiedStoreHeaderAndRegistryView.FilterTab = .all

  init(scope: NativeMarketScope) {
    self.scope = scope
    navigation = scope.navigation
    _market = StateObject(wrappedValue: AppMarketModel(policy: scope.context.store.policy, scope: scope))
  }

  private var selling: Bool { scope.destination == .market }
  private var loading: Bool { packs.loading || sources.loading || specs.loading || market.busy || enabling != nil }

  private var builtIns: [ScenarioPackSummary] {
    let applicationIDs = Set(market.items.map(\.id))
    return (packs.value ?? []).filter { !applicationIDs.contains($0.id) }
  }

  /// The chief, then the assistants the owner added. The others are offered below them.
  private var roster: [SessionRecord] {
    ([navigation.chief].compactMap { $0 } + navigation.railAssistants).filter { $0.specId?.hasPrefix("app.") == false }
  }

  var body: some View {
    VStack(spacing: 0) {
      header
      Divider()
      ScrollView {
        VStack(alignment: .leading, spacing: 18) {
          if navigation.failed {
            NativeMarketFailure(message: sessionText("mac_settings_identity")) { await scope.context.refresh() }
          }
          content.disabled(navigation.failed)
        }
        .frame(maxWidth: 950, alignment: .topLeading)
        .padding(22)
        .frame(maxWidth: .infinity)
      }
      .id(selling ? "market" : navigation.settingsTab.rawValue)
    }
    .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
    .background(Color(nsColor: .windowBackgroundColor))
    .foregroundStyle(.primary)
    .buttonStyle(.bordered)
    .textFieldStyle(.roundedBorder)
    .task {
      async let loadApps: Void = market.refresh()
      async let loadPacks: Void = reloadPacks()
      async let loadSources: Void = reloadSources()
      async let loadSpecs: Void = reloadSpecs()
      _ = await (loadApps, loadPacks, loadSources, loadSpecs)
    }
    .onChange(of: navigation.sheet) { sheet in
      if sheet == nil { Task { await reloadSpecs() } }
    }
    .alert(Text(verbatim: restartNotice ?? ""), isPresented: Binding(get: { restartNotice != nil }, set: { if !$0 { restartNotice = nil } })) {
      Button(sessionText("settings_close")) { restartNotice = nil }
    } message: {
      Text(sessionText("package_restart"))
    }
  }

  private var header: some View {
    let title = HStack(spacing: 12) {
      NativeMarketGlyph(symbol: selling ? "square.grid.2x2.fill" : "gearshape.fill")
      Text(sessionText(selling ? "settings_market" : "settings_title")).font(.title2.weight(.semibold))
        .accessibilityAddTraits(.isHeader)
      if loading { ProgressView().controlSize(.small) }
    }
    return ViewThatFits(in: .horizontal) {
      HStack(spacing: 16) { title; Spacer(minLength: 0); if !selling { tabs } }
      VStack(alignment: .leading, spacing: 12) { title; if !selling { tabs } }
    }
    .padding(.horizontal, 22)
    .padding(.vertical, 16)
    .background(.bar)
  }

  private var tabs: some View {
    HStack(spacing: 2) {
      ForEach(SessionSettingsTab.allCases, id: \.self) { tab in
        let active = navigation.settingsTab == tab
        Button { navigation.settingsTab = tab } label: {
          Text(sessionText("settings_" + tab.rawValue))
            .font(.callout.weight(active ? .semibold : .regular))
            .foregroundStyle(active ? Color.primary : Color.secondary)
            .padding(.horizontal, 12).frame(height: 26)
            .background(active ? Color(nsColor: .controlBackgroundColor) : .clear, in: Capsule())
            .contentShape(Capsule())
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier("settings.tab." + tab.rawValue)
        .accessibilityAddTraits(active ? .isSelected : [])
      }
    }
    .padding(3)
    .background(Color.secondary.opacity(0.12), in: Capsule())
    .fixedSize()
    .accessibilityElement(children: .contain)
    .accessibilityIdentifier("settings.tabs")
  }

  @ViewBuilder private var content: some View {
    if selling { store } else { settings }
  }

  private var shownPacks: [ScenarioPackSummary] {
    guard storeFilterTab == .all || storeFilterTab == .installed else { return [] }
    let q = storeSearch.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    return builtIns.filter { pack in
      if storeFilterTab == .installed && !pack.enabled { return false }
      return q.isEmpty || pack.displayName.lowercased().contains(q)
        || sessionCatalogLabel(pack.displayName).lowercased().contains(q)
        || pack.id.lowercased().contains(q)
    }
  }

  /// A search that matches no source says nothing about the catalog of sources, so its empty state would mislead.
  private var searchFindsNoSource: Bool {
    guard let items = sources.value, !storeSearch.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return false }
    return filterMarketSources(items).isEmpty
  }

  @ViewBuilder private var store: some View {
    NativeUnifiedStoreHeaderAndRegistryView(
      scope: scope,
      searchQuery: $storeSearch,
      filterTab: $storeFilterTab
    ) {
      await market.refresh()
      await reloadPacks()
      await reloadSources()
      await scope.context.refresh()
    }
    .task(id: navigation.marketOnSources) {
      guard navigation.marketOnSources else { return }
      storeFilterTab = .sources
      navigation.marketOnSources = false
    }
    if storeFilterTab != .sources {
      if !shownPacks.isEmpty { NativeMarketHeading(title: "settings_packs", note: "settings_packs_note") }
      if let error = packs.error { NativeMarketFailure(message: error, retry: reloadPacks) }
      if let packError { NativeMarketFailure(message: packError) }
      ForEach(shownPacks, id: \.id) { pack in
        NativeMarketRow(symbol: "puzzlepiece.extension", title: sessionCatalogLabel(pack.displayName),
                        badge: nativeMarketTrust(pack.trust.rawValue),
                        detail: sessionCatalogLabel(pack.description ?? ""), meta: pack.version.isEmpty ? "" : "v" + pack.version) {
          if pack.enabled {
            NativeMarketPill(text: sessionText("settings_installed"), color: .green)
          } else {
            Button(sessionText("settings_install")) { Task { await enable(pack) } }
              .buttonStyle(.borderedProminent)
              .disabled(enabling != nil)
              .accessibilityLabel(sessionText("settings_install") + " · " + sessionCatalogLabel(pack.displayName))
              .accessibilityIdentifier("settings.pack.install." + pack.id)
          }
        }
      }
      MarketAppCards(market: market, scope: scope, sessions: navigation.rows, hasOtherRows: !builtIns.isEmpty,
                     changed: reloadPacks)
    }
    if storeFilterTab != .apps, !searchFindsNoSource {
      sourceDirectory(managing: false)
    }
  }

  @ViewBuilder private var settings: some View {
    switch navigation.settingsTab {
    case .sources:
      sourceDirectory(managing: true)
    case .assistants:
      NativeMarketHeading(title: "settings_your_assistants")
      if let error = specs.error { NativeMarketFailure(message: error, retry: reloadSpecs) }
      ForEach(roster, id: \.id) { row in
        assistant(row)
      }
      if roster.isEmpty { Text(sessionText("settings_empty_assistants")).foregroundStyle(.secondary) }
      if !navigation.offeredAssistants.isEmpty {
        NativeMarketHeading(title: "assistant_offered", note: "assistant_offered_note")
        ForEach(navigation.offeredAssistants, id: \.id) { row in
          NativeOfferedAssistant(context: scope.context, row: row, adding: $adding)
        }
      }
      Button { navigation.sheet = .customAssistant } label: {
        Label(sessionText("settings_new_assistant"), systemImage: "plus")
      }
      .accessibilityIdentifier("settings.newAssistant")
    case .models:
      if let error = specs.error { NativeMarketFailure(message: error, retry: reloadSpecs) }
      NativeMarketModels(scope: scope, agents: navigation.agents, changed: refreshRoster)
    case .eager:
      NativeMarketAutonomy(scope: scope, packs: packs.value ?? [], apps: market.items, sessions: navigation.rows)
    case .more:
      NativeMarketMore(scope: scope)
    }
  }

  private func assistant(_ row: SessionRecord) -> some View {
    let spec = specs.value?.first { $0.specId == row.specId }
    let detail = spec.map { [programName($0.runtimeId), modelName($0)].joined(separator: " · ") }
    return NativeMarketRow(symbol: row.kind == .superagent ? "sparkles" : "person.crop.circle", title: sessionCatalogLabel(spec?.name ?? row.title),
                           badge: row.kind == .superagent ? NativeMarketPill(text: sessionText("settings_chief"), color: Theme.agent) : nil,
                           detail: detail ?? row.subtitle ?? "") {
      if let specID = row.specId {
        Button(sessionText("settings_setup")) { navigation.sheet = .setup(specID) }
          .accessibilityIdentifier("settings.assistant.setup." + specID)
      }
    }
  }

  /// An ACP agent is named by its program when Core has one for it (`acp:opencode` → OpenCode).
  private func programName(_ runtimeId: String) -> String {
    if runtimeId.hasPrefix("provider:") {
      return providerNames[String(runtimeId.dropFirst(9))] ?? sessionText("settings_provider")
    }
    if runtimeId == "internal" { return sessionText("setup_program_internal") }
    guard runtimeId.hasPrefix("acp:"), runtimeId.count > 4 else { return runtimeId }
    let id = String(runtimeId.dropFirst(4))
    return sessionText("setup_program_acp", ["name": navigation.agents.programs.first { $0.id == id }?.label ?? id])
  }

  /// The spec's model is one the owner bound; without one the program decides, and the built-in loop uses the main model.
  private func modelName(_ spec: AgentSpec) -> String {
    if !spec.model.isEmpty { return sessionText("setup_model_bound", ["model": spec.model]) }
    return sessionText(spec.runtimeId == "internal" ? "setup_main_model" : "setup_default_model")
  }

  private func filterMarketSources(_ items: [SourceListing]) -> [SourceListing] {
    let q = storeSearch.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    return items.filter { item in
      if storeFilterTab == .installed && item.phase != .connected { return false }
      guard !q.isEmpty else { return true }
      let platLabel = sessionText("source_platform_" + item.platform).lowercased()
      return item.name.lowercased().contains(q)
        || item.id.lowercased().contains(q)
        || item.platform.lowercased().contains(q)
        || item.connectorId.lowercased().contains(q)
        || platLabel.contains(q)
    }
  }

  @ViewBuilder private func sourceDirectory(managing: Bool) -> some View {
    NativeMarketHeading(title: managing ? "settings_accounts" : "settings_sources",
                        note: managing ? "settings_accounts_note" : "settings_sources_note")
    if let error = sources.error {
      NativeMarketFailure(message: error, retry: reloadSources)
    } else if let items = sources.value {
      let displayed = managing ? items : filterMarketSources(items)
      NativeMarketSources(
        scope: scope,
        items: displayed,
        sessions: navigation.rows,
        managing: managing,
        searchQuery: managing ? "" : storeSearch,
        installedOnly: !managing && storeFilterTab == .installed,
        reload: reloadSources
      )
      .disabled(sources.loading)
    } else {
      ProgressView(sessionText("source_sources_loading")).controlSize(.small)
    }
  }

  private func enable(_ pack: ScenarioPackSummary) async {
    guard enabling == nil else { return }
    enabling = pack.id
    packError = nil
    defer { enabling = nil }
    do {
      try scope.check(writing: true)
      let change = try await scope.client.send(CoreAPI.enablePack(packId: pack.id))
      try scope.check()
      guard change.ok, change.id == pack.id else { throw CoreError.badResponse }
      if change.restartRequired == true {
        restartNotice = sessionText("settings_install") + " · " + sessionCatalogLabel(pack.displayName)
      }
      await scope.context.refresh()
    } catch {
      packError = scope.failure(error, "mac_settings_extensionFailed")
    }
    await reloadPacks()
  }

  private func reloadPacks() async {
    await packs.load(scope, "mac_settings_packsFailed") {
      let response = try await scope.client.send(CoreAPI.listPacks())
      var seen = Set<String>()
      return (response.items + response.available).filter {
        seen.insert($0.id).inserted && ($0.enabled || $0.id != "voice")
      }
    }
  }

  private func reloadSources() async {
    await sources.load(scope, "source_sources_failed") {
      try await NativeMarketSources.directory(scope)
    }
  }

  private func reloadSpecs() async {
    await specs.load(scope, "mac_settings_assistantsFailed") {
      let list = try await scope.client.send(CoreAPI.listHarnessSpecs()).specs
      guard list.allSatisfy({ $0.owner == scope.id.owner }),
            Set(list.map(\.specId)).count == list.count else { throw CoreError.identityChanged }
      if list.contains(where: { $0.runtimeId.hasPrefix("provider:") }) {
        let catalog = try? await scope.client.send(CoreAPI.listModelProviders())
        try scope.check()
        providerNames = catalog?.providers.reduce(into: [:]) { $0[$1.id] = $1.name } ?? [:]
      } else {
        providerNames = [:]
      }
      return list.filter { $0.enabled == true || $0.specId == navigation.chief?.specId }
    }
  }

  private func refreshRoster() async {
    guard (try? scope.check()) != nil else { return }
    async let dock: Void = scope.context.refresh()
    async let models: Void = navigation.refreshPrograms(scope.client)
    async let settings: Void = reloadSpecs()
    _ = await (dock, models, settings)
  }
}
