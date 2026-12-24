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
  let changed: () async -> Void
  @StateObject private var action = NativeConnectionAction()
  @State private var directory: NativeModelDirectory?
  @State private var sheet: Sheet?
  @State private var removal: AddConnectionResponse?
  @State private var receipt: String?
  @State private var dirty = false
  @State private var readingVersion = 0

  var body: some View {
    VStack(alignment: .leading, spacing: 14) {
      if let receipt {
        Label(receipt, systemImage: "checkmark.circle.fill").foregroundStyle(.green)
          .accessibilityIdentifier("settings.model.result")
      }
      if let error = action.error { NativeMarketFailure(message: error) }
      if action.busy { ProgressView(sessionText("connect_loading")).controlSize(.small) }
      if let directory {
        NativeQuickApiConnectCard(scope: scope, directory: directory) {
          scan()
        }
        NativeLiveUsageMeterSection(scope: scope)
      }
      if directory != nil || action.error != nil {
        NativeMarketReading(scope: scope, programs: directory?.programs ?? [])
          .id(readingVersion)
      }
      if let directory {
        NativeMarketHeading(title: "connect_roles")
        ForEach([NativeModelPurpose.thinking, .reading, .shadow], id: \.self) { purpose in
          role(purpose, directory)
        }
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
      }
      if !action.busy {
        Button(sessionText("connect_rescan")) { scan() }
          .accessibilityIdentifier("settings.model.scan")
      }
    }
    .disabled(action.busy)
    .onAppear { if directory == nil { scan() } }
    .onDisappear { action.cancel() }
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
      readingVersion += 1
      await changed()
    }
  }

  private func refresh() {
    receipt = nil
    action.run(scope, failure: "connect_refresh_failed") {
      directory?.state = try await scope.connection(CoreAPI.listConnections())
      readingVersion += 1
      await changed()
    }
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
      directory?.state = try await scope.connection(request)
      readingVersion += 1
      receipt = sessionText("connect_removed")
      await changed()
    }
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
