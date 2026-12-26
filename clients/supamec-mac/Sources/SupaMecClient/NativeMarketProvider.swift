import SwiftUI
import SupaMecAPI

/// Only non-sensitive provider settings live in this draft. A credential belongs
/// to a single sheet and endpoint, and is never part of the saved view state.
private struct ProviderDraft {
  enum Step: Int { case address = 1, protocolAndKey, model }
  enum Decision: String { case automatic, chat, openai, systemone }

  var step = Step.address
  var preset = ""
  var endpoint = 0
  var baseURL: String
  var name: String
  var wire: AddConnectionBody.WireApi?
  var decision: Decision
  var clearKey = false
  var quotaFallback: String?
  var model: String
  var discovered: [String]
  var thinking = false
  var reading = false

  init(provider: AddConnectionResponse?, server: ScanLocalServicesResponse.Service?) {
    baseURL = provider?.baseUrl ?? server?.baseUrl ?? ""
    name = provider?.name ?? server?.name ?? ""
    wire = (provider?.wireApi.rawValue ?? server?.wireApi.rawValue).map { .init(rawValue: $0) }
    decision = provider?.decision.flatMap { Decision(rawValue: $0.rawValue) } ?? .automatic
    model = provider?.defaultModel ?? ""
    quotaFallback = provider?.quotaFallback
    discovered = provider?.models ?? []
  }

  mutating func changeAddress(_ address: String, format: String?) {
    baseURL = address
    wire = format.map { .init(rawValue: $0) }
    decision = .automatic
    clearKey = false
    model = ""
    discovered = []
  }

  mutating func suggest(_ result: InspectConnectionResponse) {
    if decision == .automatic, let value = result.decision {
      decision = Decision(rawValue: value.rawValue) ?? .automatic
    }
  }

  var explicitDecision: String? {
    switch decision {
    case .automatic, .chat: return nil
    case .openai, .systemone: return decision.rawValue
    }
  }
}

@MainActor
struct NativeMarketProviderSheet: View {
  let scope: NativeMarketScope
  let directory: NativeModelDirectory
  let provider: AddConnectionResponse?
  let committed: () -> Void
  let finish: (Bool) -> Void
  @StateObject private var action = NativeConnectionAction()
  @State private var draft: ProviderDraft
  @State private var secret = ""
  @State private var saved: AddConnectionResponse?

  init(scope: NativeMarketScope, directory: NativeModelDirectory, provider: AddConnectionResponse?,
       server: ScanLocalServicesResponse.Service?, committed: @escaping () -> Void, finish: @escaping (Bool) -> Void) {
    self.scope = scope
    self.directory = directory
    self.provider = provider
    self.committed = committed
    self.finish = finish
    _draft = State(initialValue: ProviderDraft(provider: provider, server: server))
  }

  private var preset: ConnectionCatalogResponse.Preset? { directory.presets.first { $0.id == draft.preset } }
  private var sameAddress: Bool { provider?.baseUrl == draft.baseURL }
  private var canKeepKey: Bool { sameAddress && provider?.keyStored == true }
  private var enteredKey: String? {
    let text = secret.trimmingCharacters(in: .whitespacesAndNewlines)
    return text.isEmpty || draft.clearKey ? nil : text
  }
  private var canConnect: Bool {
    let name = draft.name.trimmingCharacters(in: .whitespacesAndNewlines)
    return (1...80).contains(name.utf16.count) && secret.utf16.count <= 4096
  }

  var body: some View {
    NativeMarketSheet(title: sessionText("connect_step" + String(draft.step.rawValue)), busy: action.busy, close: {
      secret = ""
      finish(false)
    }) {
      switch draft.step {
      case .address: addressFields
      case .protocolAndKey: connectionFields
      case .model: modelFields
      }
      if let error = action.error { NativeMarketFailure(message: error) }
    } footer: {
      if draft.step != .address && saved == nil {
        Button(sessionText("connect_back")) {
          secret = ""
          action.cancel()
          draft.step = draft.step == .model ? .protocolAndKey : .address
        }
        .accessibilityIdentifier("settings.provider.back")
      }
      switch draft.step {
      case .address:
        Button(sessionText("connect_next")) { inspectAddress() }
          .buttonStyle(.borderedProminent)
          .disabled(!(1...2048).contains(draft.baseURL.trimmingCharacters(in: .whitespacesAndNewlines).utf16.count))
          .accessibilityIdentifier("settings.provider.next")
      case .protocolAndKey:
        Button(sessionText("connect_manual")) { chooseModels(manual: true) }
          .disabled(!canConnect)
          .accessibilityIdentifier("settings.provider.manual")
        Button(sessionText("connect_models")) { chooseModels(manual: false) }
          .buttonStyle(.borderedProminent)
          .disabled(!canConnect)
          .accessibilityIdentifier("settings.provider.models")
      case .model:
        Button(sessionText("settings_save")) { save() }
          .buttonStyle(.borderedProminent)
          .disabled(!(1...240).contains(draft.model.trimmingCharacters(in: .whitespacesAndNewlines).utf16.count))
          .accessibilityIdentifier("settings.provider.save")
      }
    }
    .onDisappear {
      secret = ""
      action.cancel()
    }
  }

  @ViewBuilder private var addressFields: some View {
    Picker(sessionText("connect_preset"), selection: Binding(get: { draft.preset }, set: { id in
      draft.preset = id
      chooseEndpoint(0)
    })) {
      Text(sessionText("connect_custom")).tag("")
      ForEach(directory.presets, id: \.id) { item in Text(verbatim: item.name).tag(item.id) }
    }
    .accessibilityIdentifier("settings.provider.preset")
    if let endpoints = preset?.endpoints, endpoints.count > 1 {
      Picker(sessionText("connect_protocol"), selection: Binding(get: { draft.endpoint }, set: { chooseEndpoint($0) })) {
        ForEach(endpoints.indices, id: \.self) { index in
          let endpoint = endpoints[index]
          Text(verbatim: endpoint.wireApi.rawValue + " · " + endpoint.baseUrl).tag(index)
        }
      }
      .accessibilityIdentifier("settings.provider.endpoint")
    }
    LabeledContent(sessionText("connect_endpoint")) {
      TextField("https://…", text: Binding(get: { draft.baseURL }, set: { address in
        guard address != draft.baseURL else { return }
        secret = ""
        draft.changeAddress(address, format: preset == nil ? nil : draft.wire?.rawValue)
      }))
      .accessibilityIdentifier("settings.provider.url")
    }
    if provider != nil { note(sessionText("connect_url_changed")) }
  }

  @ViewBuilder private var connectionFields: some View {
    note(draft.baseURL)
    LabeledContent(sessionText("connect_named")) {
      TextField(sessionText("connect_named"), text: $draft.name)
        .accessibilityIdentifier("settings.provider.name")
    }
    Picker(sessionText("connect_protocol"), selection: Binding(get: { draft.wire ?? .chat }, set: {
      secret = ""
      draft.wire = $0
    })) {
      Text(verbatim: "Chat Completions").tag(AddConnectionBody.WireApi.chat)
      Text(verbatim: "Responses").tag(AddConnectionBody.WireApi.responses)
      Text(verbatim: "Anthropic Messages").tag(AddConnectionBody.WireApi.anthropic)
    }
    .accessibilityIdentifier("settings.provider.wire")
    Picker(sessionText("connect_decision"), selection: Binding(get: { draft.decision }, set: {
      secret = ""
      draft.decision = $0
    })) {
      Text(sessionText("connect_auto")).tag(ProviderDraft.Decision.automatic)
      Text(sessionText("connect_chat")).tag(ProviderDraft.Decision.chat)
      Text(sessionText("connect_native")).tag(ProviderDraft.Decision.openai)
      Text(verbatim: "System One").tag(ProviderDraft.Decision.systemone)
    }
    .accessibilityIdentifier("settings.provider.decision")
    LabeledContent(sessionText("connect_key")) {
      SecureField(sessionText("connect_key"), text: $secret)
        .disabled(draft.clearKey)
        .accessibilityIdentifier("settings.providerKey")
    }
    note(sessionText("connect_secret_note"))
    if canKeepKey {
      note(sessionText("connect_secret_keep"))
      Toggle(sessionText("settings_remove_key"), isOn: Binding(get: { draft.clearKey }, set: {
        secret = ""
        draft.clearKey = $0
      }))
      .accessibilityIdentifier("settings.provider.clear")
    }
    note(sessionText("connect_no_fee"))
  }

  @ViewBuilder private var modelFields: some View {
    note(draft.name + " · " + draft.baseURL)
    LabeledContent(sessionText("setup_model")) {
      TextField(sessionText("setup_model"), text: $draft.model)
        .accessibilityIdentifier("settings.provider.model")
      if !draft.discovered.isEmpty {
        Menu {
          ForEach(draft.discovered, id: \.self) { id in
            Button { draft.model = id } label: { Text(verbatim: id) }
          }
        } label: {
          Image(systemName: "chevron.down")
        }
        .menuStyle(.borderlessButton)
        .menuIndicator(.hidden)
        .fixedSize()
        .accessibilityLabel(sessionText("connect_models"))
        .accessibilityIdentifier("settings.provider.menu")
      }
    }
    .disabled(saved != nil)
    if draft.discovered.isEmpty { note(sessionText("connect_no_models")) }
    Toggle(sessionText("connect_use_thinking"), isOn: $draft.thinking)
      .accessibilityIdentifier("settings.provider.thinking")
    Toggle(sessionText("connect_use_reading"), isOn: $draft.reading)
      .accessibilityIdentifier("settings.provider.reading")
    if draft.reading {
      note(sessionText("connect_trust")).accessibilityIdentifier("settings.provider.trust")
    }
    let others = directory.state.providers.filter { $0.id != provider?.id }
    if !others.isEmpty {
      Picker(sessionText("connect_quota_fallback"), selection: $draft.quotaFallback) {
        Text(sessionText("connect_quota_none")).tag(String?.none)
        ForEach(others, id: \.id) { Text(verbatim: $0.name).tag(String?.some($0.id)) }
      }
      .disabled(saved != nil)
      .accessibilityIdentifier("settings.provider.fallback")
    }
  }

  private func note(_ text: String) -> some View {
    Text(verbatim: text).font(.callout).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
  }

  private func chooseEndpoint(_ index: Int) {
    secret = ""
    let endpoints = preset?.endpoints ?? []
    let item = endpoints.indices.contains(index) ? endpoints[index] : nil
    draft.endpoint = index
    draft.name = preset?.name ?? ""
    draft.changeAddress(item?.baseUrl ?? "", format: item?.wireApi.rawValue)
  }

  private func inspectAddress() {
    secret = ""
    action.run(scope) {
      let url = draft.baseURL.trimmingCharacters(in: .whitespacesAndNewlines)
      let result = try await scope.connection(CoreAPI.inspectConnection(.init(baseUrl: url, inferOnly: true)))
      draft.baseURL = result.baseUrl
      if draft.name.isEmpty { draft.name = URL(string: result.baseUrl)?.host ?? "" }
      if draft.wire == nil { draft.wire = .init(rawValue: result.wireApi.rawValue) }
      draft.suggest(result)
      draft.step = .protocolAndKey
    }
  }

  private func chooseModels(manual: Bool) {
    draft.name = draft.name.trimmingCharacters(in: .whitespacesAndNewlines)
    action.run(scope) {
      if !manual {
        let previous = canKeepKey && !draft.clearKey ? provider : nil
        let input = InspectConnectionBody(baseUrl: draft.baseURL, wireApi: draft.wire.map { .init(rawValue: $0.rawValue) },
                                          secret: enteredKey, id: previous?.id, revision: previous?.revision)
        let result = try await scope.connection(CoreAPI.inspectConnection(input))
        guard result.baseUrl == draft.baseURL else { throw CoreError.badResponse }
        draft.discovered = result.models
        draft.suggest(result)
        if !draft.discovered.contains(draft.model) { draft.model = draft.discovered.first ?? "" }
      }
      draft.thinking = shouldUse(.thinking)
      draft.reading = shouldUse(.reading)
      draft.step = .model
    }
  }

  private func shouldUse(_ purpose: NativeModelPurpose) -> Bool {
    let current = directory.state.source(purpose)
    if provider == nil { return current == nil }
    return sameAddress && current?.uses(provider) == true
  }

  private func saveProvider() async throws -> AddConnectionResponse {
    let wire = draft.wire ?? .chat
    let previous = sameAddress ? provider?.models ?? [] : []
    var seen = Set<String>()
    let models = ([draft.model] + draft.discovered + previous).filter { seen.insert($0).inserted }
    if let provider {
      let input = ReplaceConnectionBody(
        name: draft.name, baseUrl: draft.baseURL, wireApi: .init(rawValue: wire.rawValue),
        decision: draft.explicitDecision.map { .init(rawValue: $0) }, models: models, defaultModel: draft.model,
        costPerMillionInputTokens: provider.costPerMillionInputTokens,
        costPerMillionOutputTokens: provider.costPerMillionOutputTokens, quotaFallback: draft.quotaFallback,
        secret: enteredKey, revision: provider.revision, clearSecret: canKeepKey && draft.clearKey)
      return try await scope.connection(CoreAPI.replaceConnection(id: provider.id, input))
    }
    let input = AddConnectionBody(
      name: draft.name, baseUrl: draft.baseURL, wireApi: wire,
      decision: draft.explicitDecision.map { .init(rawValue: $0) }, models: models, defaultModel: draft.model,
      quotaFallback: draft.quotaFallback, secret: enteredKey)
    return try await scope.connection(CoreAPI.addConnection(input))
  }

  private func save() {
    action.run(scope) {
      if saved == nil {
        draft.model = draft.model.trimmingCharacters(in: .whitespacesAndNewlines)
        let result = try await saveProvider()
        secret = ""
        saved = result
        committed()
      }
      // A partial failure leaves the provider saved. Retry only outstanding
      // assignments, and never recreate the provider or resend its credential.
      guard let saved else { throw CoreError.badResponse }
      var state = try await scope.connection(CoreAPI.listConnections())
      guard state.providers.contains(where: { $0.id == saved.id && $0.revision == saved.revision }) else {
        throw CoreError.server(status: 409, message: "", code: "provider_changed")
      }
      for purpose in [NativeModelPurpose.thinking, .reading] {
        let current = state.source(purpose)
        let assigned = current?.uses(saved) == true
        let enabled = purpose == .thinking ? draft.thinking : draft.reading
        if enabled {
          if assigned && (current?.model == draft.model || current?.model != provider?.defaultModel) { continue }
        } else if !assigned {
          continue
        }
        let target = AssignConnectionBody.Selected(kind: .provider, id: saved.id, model: .string(draft.model))
        let input = AssignConnectionBody(purpose: purpose, selected: enabled ? target : nil)
        state = try await scope.connection(CoreAPI.assignConnection(input))
      }
      finish(true)
    }
  }
}
