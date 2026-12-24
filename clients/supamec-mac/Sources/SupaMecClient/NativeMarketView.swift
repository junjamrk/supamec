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

  public var body: some View {
    if let owner = navigation.chief?.owner {
      let scope = NativeMarketScope(context: context, owner: owner)
      NativeMarketStage(scope: scope)
        .id(scope.id)
        .id(language)
    } else {
      NativeMarketFailure(message: sessionText("mac_settings_identity")) {
        await context.refresh()
      }.padding()
    }
  }
}

@MainActor
struct NativeMarketScope {
  let context: SessionContext
  let id: SessionConnection
  var navigation: SessionNavigation { context.navigation }
  var client: CoreClient { context.client }

  init(context: SessionContext, owner: String) {
    self.context = context
    id = SessionConnection(context, owner: owner)
  }

  func check(writing: Bool = false) throws {
    try id.check(context, destination: .settings, writing: writing)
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
  private struct OpenedDirectoryApp: Equatable {
    let id: String
    let name: String
    let description: String
  }

  let scope: NativeMarketScope
  @ObservedObject private var navigation: SessionNavigation
  @StateObject private var market: AppMarketModel
  @StateObject private var packs = NativeMarketResource<[ScenarioPackSummary]>()
  @StateObject private var sources = NativeMarketResource<[SourceListing]>()
  @StateObject private var specs = NativeMarketResource<[AgentSpec]>()
  @State private var programs: [ListProgramsResponse.Program] = []
  @State private var providerNames: [String: String] = [:]
  @State private var enabling: String?
  @State private var packError: String?
  @State private var restartNotice: String?
  @State private var storeSearch = ""
  @State private var storeFilterTab: NativeUnifiedStoreHeaderAndRegistryView.FilterTab = .all
  @State private var openedDirectoryApp: OpenedDirectoryApp?

  init(scope: NativeMarketScope) {
    self.scope = scope
    navigation = scope.navigation
    _market = StateObject(wrappedValue: AppMarketModel(policy: scope.context.store.policy, scope: scope))
  }

  private var loading: Bool { packs.loading || sources.loading || specs.loading || market.busy || enabling != nil }

  private var builtIns: [ScenarioPackSummary] {
    let applicationIDs = Set(market.items.map(\.id))
    return (packs.value ?? []).filter { !applicationIDs.contains($0.id) }
  }

  /// The Dock is the roster (07 §16.7): the chief, then the assistants in Dock order.
  private var roster: [SessionRecord] {
    ([navigation.chief].compactMap { $0 } + navigation.assistants).filter { $0.specId?.hasPrefix("app.") == false }
  }

  private var rosterSpecs: [AgentSpec] {
    let ids = Set(roster.compactMap(\.specId))
    return (specs.value ?? []).filter { ids.contains($0.specId) }
  }

  var body: some View {
    if let app = openedDirectoryApp, navigation.settingsTab == .market, let chief = navigation.chief {
      let syntheticSession = SessionRecord(
        id: "v2app:\(app.id)",
        owner: chief.owner,
        scenario: app.id,
        kind: .app,
        title: app.name,
        subtitle: app.description.isEmpty ? nil : app.description,
        surface: "ui://\(app.id)",
        attention: .quiet,
        attentionCount: 0,
        muted: false,
        pinned: false,
        updatedAt: Int(Date().timeIntervalSince1970 * 1000),
        avatar: chief.avatar,
        packId: app.id
      )
      VStack(spacing: 0) {
        HStack(spacing: 12) {
          Button {
            openedDirectoryApp = nil
          } label: {
            Label(sessionText("macBack"), systemImage: "chevron.left")
          }
          .buttonStyle(.bordered)
          .controlSize(.small)
          Text(verbatim: app.name).font(.headline)
          NativeMarketPill(text: "v2", color: Theme.agent)
          Spacer()
        }
        .padding(.horizontal, 18)
        .padding(.vertical, 10)
        .background(.bar)
        Divider()
        NativePackageSurface(context: scope.context, session: syntheticSession, forceV2AppId: app.id)
          .frame(maxWidth: .infinity, maxHeight: .infinity)
      }
      .frame(maxWidth: .infinity, maxHeight: .infinity)
    } else {
      VStack(spacing: 0) {
        header
        Divider()
        ScrollView {
          VStack(alignment: .leading, spacing: 18) {
            counts
            if navigation.failed {
              NativeMarketFailure(message: sessionText("mac_settings_identity")) { await scope.context.refresh() }
            }
            content.disabled(navigation.failed)
          }
          .frame(maxWidth: 950, alignment: .topLeading)
          .padding(22)
          .frame(maxWidth: .infinity)
        }
        .id(navigation.settingsTab.rawValue)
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
      .onChange(of: navigation.settingsTab) { _ in
        openedDirectoryApp = nil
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
  }

  private var header: some View {
    let title = HStack(spacing: 12) {
      NativeMarketGlyph(symbol: "gearshape.fill")
      VStack(alignment: .leading, spacing: 3) {
        Text(sessionText("settings_title")).font(.title2.weight(.semibold)).accessibilityAddTraits(.isHeader)
        Text(sessionText("settings_subtitle")).font(.callout).foregroundStyle(.secondary)
          .fixedSize(horizontal: false, vertical: true)
      }
      if loading { ProgressView().controlSize(.small) }
    }
    return ViewThatFits(in: .horizontal) {
      HStack(spacing: 16) { title; Spacer(minLength: 0); tabs }
      VStack(alignment: .leading, spacing: 12) { title; tabs }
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

  private var counts: some View {
    ViewThatFits(in: .horizontal) {
      HStack(spacing: 8) { badges }.fixedSize()
      VStack(alignment: .leading, spacing: 6) { badges }
    }
  }

  @ViewBuilder private var badges: some View {
    if packs.value != nil, market.errorMessage == nil, !market.busy {
      count("pack", builtIns.filter(\.enabled).count + market.items.filter(\.installed).count)
    }
    if let directory = sources.value { count("source", directory.filter { $0.phase == .connected }.count) }
    if specs.value != nil { count("assistant", rosterSpecs.count) }
  }

  private func count(_ key: String, _ value: Int) -> some View {
    NativeMarketPill(text: sessionText("settings_count_" + key + (value == 1 ? "" : "s"), ["n": String(value)]), color: .green)
  }

  @ViewBuilder private var content: some View {
    switch navigation.settingsTab {
    case .market:
      NativeUnifiedStoreHeaderAndRegistryView(
        scope: scope,
        searchQuery: $storeSearch,
        filterTab: $storeFilterTab,
        onOpenDirectoryApp: { id, name, desc in
          openedDirectoryApp = OpenedDirectoryApp(id: id, name: name, description: desc)
        }
      ) {
        await market.refresh()
        await reloadPacks()
        await reloadSources()
        await scope.context.refresh()
      }
      if storeFilterTab != .sources {
        NativeMarketHeading(title: "settings_packs", note: "settings_packs_note")
        if let error = packs.error { NativeMarketFailure(message: error, retry: reloadPacks) }
        if let packError { NativeMarketFailure(message: packError) }
        ForEach(builtIns.filter { pack in
          if storeFilterTab == .installed && !pack.enabled { return false }
          let q = storeSearch.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
          return q.isEmpty || pack.displayName.lowercased().contains(q)
            || sessionCatalogLabel(pack.displayName).lowercased().contains(q)
            || pack.id.lowercased().contains(q)
        }, id: \.id) { pack in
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
      if storeFilterTab != .apps {
        sourceDirectory(managing: false)
      }
    case .sources:
      sourceDirectory(managing: true)
    case .assistants:
      NativeMarketPrograms(scope: scope, programs: $programs, changed: refreshRoster)
      NativeMarketHeading(title: "settings_your_assistants", note: "settings_assistants_note")
      if let error = specs.error { NativeMarketFailure(message: error, retry: reloadSpecs) }
      ForEach(roster, id: \.id) { row in
        assistant(row)
      }
      if roster.isEmpty { Text(sessionText("settings_empty_assistants")).foregroundStyle(.secondary) }
      Button { navigation.sheet = .newAssistant } label: {
        Label(sessionText("settings_new_assistant"), systemImage: "plus")
      }
      .accessibilityIdentifier("settings.newAssistant")
    case .models:
      if let error = specs.error { NativeMarketFailure(message: error, retry: reloadSpecs) }
      NativeMarketModels(scope: scope, changed: refreshRoster)
    case .eager:
      NativeMarketAutonomy(scope: scope, packs: packs.value ?? [], apps: market.items, sessions: navigation.rows)
    case .more:
      NativeMarketMore(scope: scope)
    }
  }

  private func assistant(_ row: SessionRecord) -> some View {
    let spec = specs.value?.first { $0.specId == row.specId }
    let detail = spec.map { [programName($0.runtimeId), modelName($0)].joined(separator: " · ") }
    return NativeMarketRow(symbol: row.kind == .superagent ? "sparkles" : "person.crop.circle", title: spec?.name ?? row.title,
                           badge: row.kind == .superagent ? NativeMarketPill(text: sessionText("settings_chief"), color: Theme.agent) : nil,
                           detail: detail ?? row.subtitle ?? "", meta: spec?.systemPrompt ?? "") {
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
    return sessionText("setup_program_acp", ["name": programs.first { $0.id == id }?.label ?? id])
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
