import SwiftUI
import SupaMecAPI

typealias NativeModelPurpose = AssignConnectionBody.Purpose

/// The generated response has distinct union types for the three purposes.
/// Normalize them here so comparisons always include kind, id and model.
struct NativeModelSource: Hashable {
  let kind: AssignConnectionBody.Selected.Kind
  let id: String
  var model: String

  var selected: AssignConnectionBody.Selected { .init(kind: kind, id: id, model: .string(model)) }
  var option: Self { kind == .program ? Self(kind: kind, id: id, model: "") : self }

  func uses(_ provider: AddConnectionResponse?) -> Bool {
    kind == .provider && id == provider?.id
  }
}

extension AssignConnectionResponse {
  func source(_ purpose: NativeModelPurpose) -> NativeModelSource? {
    switch purpose {
    case .thinking:
      guard let thinking else { return nil }
      switch thinking.model {
      case .string(let name), .string_(let name):
        return .init(kind: .init(rawValue: thinking.kind.rawValue), id: thinking.id, model: name)
      }
    case .reading:
      guard let reading else { return nil }
      switch reading.model {
      case .string(let name), .string_(let name):
        return .init(kind: .init(rawValue: reading.kind.rawValue), id: reading.id, model: name)
      }
    case .shadow:
      guard let shadow else { return nil }
      switch shadow.model {
      case .string(let name), .string_(let name):
        return .init(kind: .init(rawValue: shadow.kind.rawValue), id: shadow.id, model: name)
      }
    case .undocumented: return nil
    }
  }
}

struct NativeModelDirectory {
  let programs: [ListProgramsResponse.Program]
  let presets: [ConnectionCatalogResponse.Preset]
  let services: [ScanLocalServicesResponse.Service]
  var state: AssignConnectionResponse

  func label(_ source: NativeModelSource) -> String {
    let name = source.kind == .program
      ? programs.first { $0.id == source.id }?.label
      : state.providers.first { $0.id == source.id }?.name
    return [name ?? source.id, source.model].filter { !$0.isEmpty }.joined(separator: " · ")
  }

  func choices(for purpose: NativeModelPurpose) -> [NativeModelSource] {
    let providers = state.providers.flatMap { provider in
      provider.models.map { NativeModelSource(kind: .provider, id: provider.id, model: $0) }
    }
    return providers + programs.filter { purpose == .thinking ? $0.canBeChief : $0.canRead }
      .map { NativeModelSource(kind: .program, id: $0.id, model: "") }
  }
}

@MainActor
struct NativeMarketModels: View {
  private enum Sheet: Hashable, Identifiable {
    case assign(NativeModelPurpose)
    case add
    case edit(AddConnectionResponse)
    case local(ScanLocalServicesResponse.Service)
    var id: Self { self }
  }

  let scope: NativeMarketScope
  @ObservedObject var agents: NativeAgentConnection
  let changed: () async -> Void
  @StateObject private var action = NativeConnectionAction()
  @StateObject private var reading = NativeConnectionAction()
  @State private var directory: NativeModelDirectory?
  @State private var sheet: Sheet?
  @State private var removal: AddConnectionResponse?
  @State private var receipt: String?
  @State private var dirty = false
  @State private var readingVersion = 0
  @State private var switching = false
  @State private var addingKey = false
  @State private var advanced = false

  var body: some View {
    VStack(alignment: .leading, spacing: 14) {
      summary
      if switching || agents.status == .missing {
        NativeAgentTiles(scope: scope, agents: agents, changed: settled).nativeMarketCard()
      }
      NativeUsageLine(scope: scope).id(readingVersion)
      DisclosureGroup(sessionText("agent_key_title"), isExpanded: $addingKey) {
        NativeAgentKeyForm(scope: scope, agents: agents, changed: settled).padding(.top, 10)
      }
      .accessibilityIdentifier("settings.key")
      .nativeMarketCard()
      DisclosureGroup(sessionText("agent_advanced"), isExpanded: $advanced) {
        VStack(alignment: .leading, spacing: 14) { details }.padding(.top, 10)
          .onAppear { if directory == nil { scan() } }
      }
      .accessibilityIdentifier("settings.advanced")
    }
    .onDisappear {
      action.cancel()
      reading.cancel()
    }
    .sheet(item: $sheet, onDismiss: {
      if dirty {
        dirty = false
        refresh()
      }
    }) { item in
      if let directory {
        switch item {
        case .assign(let purpose):
          NativeMarketAssignment(scope: scope, directory: directory, purpose: purpose, finish: finish)
        case .add:
          providerSheet(directory)
        case .edit(let provider):
          providerSheet(directory, provider: provider)
        case .local(let server):
          providerSheet(directory, server: server)
        }
      }
    }
    .confirmationDialog(sessionText("connect_confirm", ["name": removal?.name ?? ""]),
                        isPresented: Binding(get: { removal != nil }, set: { if !$0 { removal = nil } }),
                        titleVisibility: .visible, presenting: removal) { provider in
      Button(sessionText("connect_remove"), role: .destructive) { remove(provider) }
        .accessibilityIdentifier("settings.model.confirmRemove")
      Button(sessionText("brain_cancel"), role: .cancel) { removal = nil }
    }
  }

  /// One line that says what is true: who thinks for Mec, and whether it also reads in the background.
  private var summary: some View {
    let assistant = scope.context.store.memory.profile.assistantName
    let line: String
    switch agents.status {
    case .unknown: line = sessionText("connect_loading")
    case .missing: line = sessionText("agent_line_missing")
    case let .connected(name): line = sessionText("agent_summary", ["mec": assistant, "name": name])
    case let .broken(name, state):
      line = sessionText(state == .signedOut ? "agent_line_signed_out" : "agent_line_broken", ["name": name])
    }
    let connected = agents.status != .unknown && agents.status != .missing
    return VStack(alignment: .leading, spacing: 12) {
      HStack(spacing: 12) {
        if let program = agents.thinkingProgram {
          CliSpriteIconView(preset: nativeProgramPreset(program.id), size: 30).frame(width: 34, height: 34)
        } else {
          NativeMarketGlyph(symbol: "sparkles")
        }
        Text(verbatim: line).font(.headline).accessibilityIdentifier("settings.agent.summary")
        Spacer(minLength: 8)
        if connected {
          Button(sessionText(switching ? "agent_less" : "setup_change")) { switching.toggle() }
            .accessibilityIdentifier("settings.agent.change")
        }
      }
      if connected {
        Divider()
        Toggle(isOn: Binding(get: { agents.readingOn }, set: setReading)) {
          VStack(alignment: .leading, spacing: 3) {
            Text(sessionText(agents.readingOn ? "agent_reading_on" : "agent_reading_off"))
            Text(sessionText("agent_reading_short")).font(.callout).foregroundStyle(.secondary)
          }
          .frame(maxWidth: .infinity, alignment: .leading)
        }
        .toggleStyle(.switch).disabled(reading.busy)
        .accessibilityIdentifier("settings.agent.reading")
      }
      if let error = reading.error { NativeMarketFailure(message: error) }
    }
    .nativeMarketCard()
  }

  private func setReading(_ on: Bool) {
    reading.run(scope) {
      try await agents.setReading(on, scope: scope)
      await settled()
    }
  }

  /// The simple controls and the advanced ones show the same choices, so a change in one refreshes the other.
  private func settled() async {
    switching = false
    if directory != nil, let state = agents.state { directory?.state = state }
    readingVersion += 1
    await changed()
  }

  @ViewBuilder private var details: some View {
    if let receipt {
      Label(receipt, systemImage: "checkmark.circle.fill").foregroundStyle(.green)
        .accessibilityIdentifier("settings.model.result")
    }
    if let error = action.error { NativeMarketFailure(message: error) }
    if action.busy { ProgressView(sessionText("connect_loading")).controlSize(.small) }
    if let directory {
      Group {
        NativeMarketHeading(title: "connect_roles")
        ForEach([NativeModelPurpose.thinking, .reading, .shadow], id: \.self) { purpose in
          role(purpose, directory)
        }
        NativeMarketReading(scope: scope, programs: directory.programs).id(readingVersion)
        NativeMarketHeading(title: "settings_providers")
        if directory.state.providers.isEmpty {
          Text(sessionText("settings_empty_providers")).foregroundStyle(.secondary)
        }
        ForEach(directory.state.providers, id: \.id) { provider in providerRow(provider) }
        Button { sheet = .add } label: {
          Label(sessionText("settings_add_provider"), systemImage: "plus")
        }
        .accessibilityIdentifier("settings.model.add")
        NativeMarketHeading(title: "connect_servers")
        if directory.services.isEmpty {
          Text(sessionText("connect_servers_empty")).foregroundStyle(.secondary)
        }
        ForEach(directory.services, id: \.baseUrl) { service in
          NativeMarketRow(symbol: "desktopcomputer", title: service.name, detail: service.baseUrl) {
            Button(sessionText("settings_add_provider")) { sheet = .local(service) }
              .accessibilityIdentifier("settings.model.local." + service.name)
          }
        }
        NativeMarketMoreAgents(scope: scope, agents: agents, changed: changed)
        NativeMarketHeading(title: "agent_network")
        NativeNetworkFields(scope: scope)
      }
      .disabled(action.busy)
    }
    if !action.busy {
      Button(sessionText("connect_rescan")) { scan() }
        .accessibilityIdentifier("settings.model.scan")
    }
  }

  private func providerSheet(_ directory: NativeModelDirectory, provider: AddConnectionResponse? = nil,
                             server: ScanLocalServicesResponse.Service? = nil) -> some View {
    NativeMarketProviderSheet(scope: scope, directory: directory, provider: provider, server: server,
                              committed: { dirty = true }, finish: finish)
  }

  private func finish(_ saved: Bool) {
    if saved { dirty = true }
    sheet = nil
  }

  private func role(_ purpose: NativeModelPurpose, _ directory: NativeModelDirectory) -> some View {
    let source = directory.state.source(purpose)
    let symbol = purpose == .thinking ? "sparkles" : purpose == .reading ? "book" : "checklist"
    return NativeMarketRow(symbol: symbol, title: sessionText("connect_" + purpose.rawValue),
                           detail: source.map(directory.label) ?? sessionText("connect_empty"),
                           meta: purpose == .shadow ? sessionText("connect_shadow_hint") : "") {
      Button(sessionText(source == nil ? "connect_assignment" : "setup_change")) { sheet = .assign(purpose) }
        .accessibilityIdentifier("settings.model.use." + purpose.rawValue)
    }
  }

  private func providerRow(_ provider: AddConnectionResponse) -> some View {
    let detail = [provider.defaultModel, sessionText(provider.keyStored ? "settings_stored" : "connect_no_key")]
      .compactMap { $0 }.joined(separator: " · ")
    let decision = provider.decision.map { $0 == .systemone ? "System One" : sessionText("connect_native") }
    let location = [provider.baseUrl, decision].compactMap { $0 }.joined(separator: " · ")
    return NativeMarketRow(symbol: provider.local ? "desktopcomputer" : "cloud", title: provider.name,
                           badge: NativeMarketPill(text: sessionText(provider.local ? "connect_local" : "connect_remote"), color: .green),
                           detail: detail, meta: location) {
      Button(sessionText("settings_manage")) { sheet = .edit(provider) }
        .accessibilityIdentifier("settings.model.manage." + provider.id)
      Button(sessionText("connect_paid")) { paidTest(provider) }
        .accessibilityIdentifier("settings.model.test." + provider.id)
      Button(sessionText("connect_remove"), role: .destructive) { removal = provider }
        .accessibilityIdentifier("settings.model.remove." + provider.id)
    }
  }

  /// Only entering this pane and the explicit rescan action run local probes.
  private func scan() {
    receipt = nil
    action.run(scope, failure: "connect_refresh_failed") {
      let programs = try await scope.connection(CoreAPI.refreshPrograms()).programs
      async let catalog = scope.connection(CoreAPI.connectionCatalog())
      async let local = scope.connection(CoreAPI.scanLocalServices())
      async let connections = scope.connection(CoreAPI.listConnections())
      let (presets, services, state) = try await (catalog.presets, local.services, connections)
      try scope.check()
      guard Set(programs.map(\.id)).count == programs.count,
            Set(presets.map(\.id)).count == presets.count,
            Set(services.map(\.baseUrl)).count == services.count,
            Set(state.providers.map(\.id)).count == state.providers.count else { throw CoreError.badResponse }
      directory = NativeModelDirectory(programs: programs, presets: presets, services: services, state: state)
      agents.accept(programs)
      agents.accept(state)
      readingVersion += 1
      await changed()
    }
  }

  private func refresh() {
    receipt = nil
    action.run(scope, failure: "connect_refresh_failed") {
      try await update(CoreAPI.listConnections())
      readingVersion += 1
      await changed()
    }
  }

  private func update(_ request: CoreRequest<AssignConnectionResponse>) async throws {
    let state = try await scope.connection(request)
    directory?.state = state
    agents.accept(state)
  }

  private func paidTest(_ provider: AddConnectionResponse) {
    receipt = nil
    action.run(scope, failure: "connect_test_failed") {
      guard let model = provider.defaultModel ?? provider.models.first else { throw CoreError.badResponse }
      let request = CoreAPI.testConnection(.init(id: provider.id, revision: provider.revision, model: model))
      defer { readingVersion += 1 }
      guard try await scope.connection(request).ok else { throw CoreError.badResponse }
      receipt = provider.name + " · " + sessionText("connect_paid_ok")
      await changed()
    }
  }

  private func remove(_ provider: AddConnectionResponse) {
    receipt = nil
    action.run(scope) {
      let request = CoreAPI.removeConnection(id: provider.id, revision: provider.revision)
      try await update(request)
      readingVersion += 1
      receipt = sessionText("connect_removed")
      await changed()
    }
  }
}

/// Today's use in one line. The receipts behind it hold the detail.
@MainActor
private struct NativeUsageLine: View {
  let scope: NativeMarketScope
  @State private var report: GetReadingReceiptsResponse?
  @State private var showing = false

  private var line: String {
    guard let totals = report?.totals else { return sessionText("onboard_usage_failed") }
    let usage = nativeUsageText(input: Double(totals.input), output: Double(totals.output), cached: Double(totals.cached)) {
      $0.formatted(.number.notation(.compactName).locale(NativeReadingText.locale))
    }
    guard totals.calls > 0 else { return sessionText("agent_usage_none") }
    guard let cost = totals.costUsd, cost > 0 else { return sessionText("agent_usage", ["usage": usage]) }
    return sessionText("agent_usage_cost", ["usage": usage, "cost": String(format: "%.2f", cost)])
  }

  var body: some View {
    HStack(spacing: 10) {
      Text(verbatim: line).font(.callout).foregroundStyle(.secondary).accessibilityIdentifier("settings.usage")
      Button(sessionText("reading_open")) { showing = true }.buttonStyle(.plain).foregroundStyle(Theme.agent)
        .disabled(report == nil).accessibilityIdentifier("settings.usage.receipts")
    }
    .padding(.horizontal, 4)
    .task { report = try? await scope.client.send(CoreAPI.getReadingReceipts(days: "1")) }
    .sheet(isPresented: $showing) { NativeReadingReceipts(scope: scope, today: $report, close: { showing = false }) }
  }
}

@MainActor
private struct NativeMarketAssignment: View {
  let scope: NativeMarketScope
  let directory: NativeModelDirectory
  let purpose: NativeModelPurpose
  let finish: (Bool) -> Void
  private let choices: [NativeModelSource]
  @StateObject private var action = NativeConnectionAction()
  @State private var selected: NativeModelSource?
  @State private var programModel: String
  @State private var accepted = false

  init(scope: NativeMarketScope, directory: NativeModelDirectory, purpose: NativeModelPurpose,
       finish: @escaping (Bool) -> Void) {
    self.scope = scope
    self.directory = directory
    self.purpose = purpose
    self.finish = finish
    let choices = directory.choices(for: purpose)
    self.choices = choices
    let current = directory.state.source(purpose)
    _selected = State(initialValue: current.flatMap { choices.contains($0.option) ? $0.option : nil })
    _programModel = State(initialValue: current?.kind == .program ? current?.model ?? "" : "")
  }

  private var noChoice: Bool { choices.isEmpty && directory.state.source(purpose) == nil }
  private var notice: Bool {
    guard let selected, selected.kind == .program, purpose != .thinking else { return false }
    return !directory.state.subscriptions.contains(selected.id)
  }

  var body: some View {
    NativeMarketSheet(title: sessionText("connect_" + purpose.rawValue), busy: action.busy, close: { finish(false) }) {
      if noChoice {
        Text(sessionText("connect_no_choice")).foregroundStyle(.secondary)
      } else {
        Picker(sessionText("connect_assignment"), selection: $selected) {
          Text(sessionText("connect_clear")).tag(NativeModelSource?.none)
          ForEach(choices, id: \.self) { item in
            Text(verbatim: directory.label(item)).tag(Optional(item))
          }
        }
        .accessibilityIdentifier("settings.assignment.choice")
        .onChange(of: selected) { choice in
          accepted = false
          let current = directory.state.source(purpose)
          programModel = choice == current?.option ? current?.model ?? "" : ""
        }
        if selected?.kind == .program {
          LabeledContent(sessionText("setup_model")) {
            TextField(sessionText("connect_default"), text: $programModel)
              .accessibilityIdentifier("settings.assignment.model")
          }
        }
        if selected != nil && purpose != .thinking {
          Text(sessionText("connect_trust")).font(.callout).foregroundStyle(.secondary)
            .accessibilityIdentifier("settings.assignment.trust")
        }
        if notice {
          Text(sessionText("connect_subscription")).font(.callout).foregroundStyle(.secondary)
            .accessibilityIdentifier("settings.assignment.notice")
          Toggle(sessionText("connect_allow"), isOn: $accepted)
            .accessibilityIdentifier("settings.assignment.accept")
        }
        if let error = action.error { NativeMarketFailure(message: error) }
      }
    } footer: {
      if !noChoice {
        Button(sessionText("settings_save")) { save() }
          .buttonStyle(.borderedProminent)
          .disabled((notice && !accepted) || (selected?.kind == .program && programModel.utf16.count > 240))
          .accessibilityIdentifier("settings.assignment.save")
      }
    }
    .onDisappear { action.cancel() }
  }

  private func save() {
    guard !notice || accepted else { return }
    var choice = selected
    if choice?.kind == .program { choice?.model = programModel.trimmingCharacters(in: .whitespacesAndNewlines) }
    let body = AssignConnectionBody(purpose: purpose, selected: choice?.selected, subscriptionAcknowledged: notice ? accepted : nil)
    action.run(scope) {
      _ = try await scope.connection(CoreAPI.assignConnection(body))
      finish(true)
    }
  }
}
