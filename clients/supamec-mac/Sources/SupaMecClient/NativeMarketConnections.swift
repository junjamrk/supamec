import SwiftUI
import SupaMecAPI

extension NativeMarketScope {
  /// Revalidate both sides of every await, including between provider save and assignment.
  func connection<Response: Decodable & Sendable>(
    _ request: CoreRequest<Response>, timeout: TimeInterval = 45
  ) async throws -> Response {
    try check(writing: true)
    let result = try await client.send(request, timeout: timeout, serverMessages: true)
    try check(writing: true)
    return result
  }
}

/// A pane or sheet owns one finite operation. Leaving it invalidates the request.
@MainActor
final class NativeConnectionAction: ObservableObject {
  @Published private(set) var busy = false
  @Published private(set) var error: String?
  private var task: Task<Void, Never>?

  func run(_ scope: NativeMarketScope, failure: String = "connect_failed",
           _ work: @escaping @MainActor () async throws -> Void) {
    guard !busy else { return }
    busy = true
    error = nil
    task = Task {
      defer {
        if !Task.isCancelled {
          busy = false
          task = nil
        }
      }
      do {
        try scope.check(writing: true)
        try await work()
      } catch {
        guard !Task.isCancelled, (try? scope.check()) != nil else { return }
        self.error = Self.message(error, scope: scope, failure: failure)
      }
    }
  }

  func cancel() {
    task?.cancel()
    task = nil
    busy = false
    error = nil
  }

  // Never expose server text, submitted values or transport diagnostics.
  private static func message(_ error: Error, scope: NativeMarketScope, failure: String) -> String {
    if failure == "reading_save_error" {
      switch error as? CoreError {
      case .server(409, _, _), .badStatus(409), .server(_, _, "settings_changed"): return sessionText("connect_changed")
      case .server(_, _, "invalid_share"): return sessionText("reading_share_hint")
      default: return scope.failure(error, failure)
      }
    }
    guard failure == "connect_failed", case CoreError.server(_, _, let code?) = error else {
      return scope.failure(error, failure)
    }
    let keys = [
      "provider_changed": "connect_changed", "provider_url": "connect_invalid_url",
      "credential_unavailable": "connect_keychain_error", "key_rejected": "connect_key_invalid",
      "model_in_use": "connect_model_in_use", "sensitive_local_only": "connect_sensitivity",
      "subscription_notice": "connect_subscription", "same_source": "connect_same",
      "program_unavailable": "connect_program_missing", "program_cannot_chief": "connect_cannot_chief",
    ]
    if code.hasPrefix("install_") { return sessionText(code) }
    return sessionText(keys[code] ?? failure)
  }
}

extension ListProgramsResponse.Program {
  var canLaunch: Bool { state == .ready || state == .unknown }
  var canBeChief: Bool { canLaunch && canChief != false }
}

@MainActor
struct NativeMarketPrograms: View {
  private static let tier1Order = ["claude-code", "codex", "antigravity", "pi"]
  private static let directInstallableIDs: Set<String> = Set(tier1Order)

  struct RegistryAgent: Identifiable, Hashable {
    let id: String
    let name: String
    let description: String
    let installed: Bool
  }

  let scope: NativeMarketScope
  @Binding var programs: [ListProgramsResponse.Program]
  let changed: () async -> Void
  @AppStorage("supamec.onboard.npmMirror") private var npmMirror = ""
  @AppStorage("supamec.onboard.httpsProxy") private var httpsProxy = ""
  @StateObject private var action = NativeConnectionAction()
  @State private var loaded = false
  @State private var connectionState: AssignConnectionResponse?
  @State private var registryAgents: [RegistryAgent] = []
  @State private var installingID: String?
  @State private var elapsedSeconds = 0
  @State private var showMirrorSettings = false

  private var orderedPrograms: [ListProgramsResponse.Program] {
    let byId = Dictionary(uniqueKeysWithValues: programs.map { ($0.id, $0) })
    let tier1 = Self.tier1Order.compactMap { byId[$0] }
    let others = programs.filter { !Self.tier1Order.contains($0.id) }
    return tier1 + others
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 14) {
      NativeMarketHeading(title: "onboard_tier1_title", note: "onboard_tier1_note")
      if let error = action.error { NativeMarketFailure(message: error) }
      if loaded {
        ForEach(orderedPrograms, id: \.id) { program in row(program) }
        if orderedPrograms.isEmpty { Text(sessionText("connect_none")).foregroundStyle(.secondary) }
        let existingIDs = Set(programs.map(\.id))
        let extraRegistry = registryAgents.filter { !existingIDs.contains($0.id) }
        if !extraRegistry.isEmpty {
          NativeMarketHeading(title: "onboard_acp_registry")
          ForEach(extraRegistry) { agent in
            NativeMarketRow(
              symbol: "puzzlepiece.extension",
              title: agent.name,
              badge: NativeMarketPill(text: "ACP", color: agent.installed ? .green : .secondary),
              detail: agent.description,
              meta: agent.id
            ) {
              if !agent.installed {
                Button(sessionText("onboard_install_btn", ["name": agent.name])) {
                  installRegistryAgent(agent)
                }
                .buttonStyle(.bordered)
                .accessibilityIdentifier("settings.program.installRegistry." + agent.id)
              }
            }
          }
        }
      }
      DisclosureGroup(sessionText("onboard_mirror_title"), isExpanded: $showMirrorSettings) {
        HStack(spacing: 10) {
          TextField(sessionText("onboard_npm_mirror_ph"), text: $npmMirror)
          TextField(sessionText("onboard_proxy_ph"), text: $httpsProxy)
        }
        .padding(.top, 6)
      }
      .font(.caption.weight(.semibold))
      Text(sessionText("onboard_sub_priority_note")).font(.caption).foregroundStyle(.secondary)
      if action.busy {
        if let installingID {
          let label = programs.first(where: { $0.id == installingID })?.label ?? installingID
          ProgressView(sessionText("onboard_installing", ["name": label, "sec": String(max(1, elapsedSeconds))]))
            .controlSize(.small)
        } else {
          ProgressView(sessionText("connect_scanning")).controlSize(.small)
        }
      } else {
        Button(sessionText("connect_rescan")) { update() }
          .accessibilityIdentifier("settings.program.scan")
      }
    }
    .disabled(action.busy)
    .onAppear { if !loaded { update() } }
    .onDisappear { action.cancel() }
  }

  private func row(_ program: ListProgramsResponse.Program) -> some View {
    let activeThinking = connectionState?.source(.thinking)
    let activeReading = connectionState?.source(.reading)
    let isChief = activeThinking?.kind == .program && activeThinking?.id == program.id
    let isReadingSub = (activeReading?.kind == .program && activeReading?.id == program.id) ||
      (connectionState?.subscriptions.contains(program.id) == true)
    let needsInstall = [.notInstalled, .adapterMissing, .tooOld].contains(program.state)
    let canDirectInstall = Self.directInstallableIDs.contains(program.id)

    let detail = [
      program.version,
      program.canRead ? sessionText("connect_can_read") : nil,
      isReadingSub && program.id != "pi" ? sessionText("onboard_sub_unattended") : nil,
      !program.canLaunch && program.edited ? sessionText("connect_unavailable") : nil,
    ].compactMap { $0 }.joined(separator: " · ")
    let status = program.state.undocumentedValue == nil ? "connect_" + program.state.rawValue : "connect_unavailable"
    let pillColor: Color = program.state == .ready ? .green : program.state == .notInstalled ? .secondary : .orange
    return NativeMarketRow(symbol: "terminal", title: program.label,
                           badge: NativeMarketPill(text: sessionText(status), color: pillColor),
                           detail: detail, meta: program.action?.command ?? "") {
      if needsInstall && canDirectInstall {
        let label = program.state == .adapterMissing
          ? sessionText("onboard_install_adapter")
          : sessionText("onboard_install_btn", ["name": program.label])
        Button(label) { installProgram(program) }
          .buttonStyle(.borderedProminent)
          .accessibilityIdentifier("settings.program.install." + program.id)
      } else if program.state == .ready {
        if isChief {
          NativeMarketPill(text: sessionText("onboard_in_use"), color: Theme.agent)
        } else if program.canBeChief {
          Button(sessionText("onboard_use_chief")) { assignProgram(program, purpose: .thinking, enabled: true) }
            .accessibilityIdentifier("settings.program.useChief." + program.id)
        }
      } else if program.state == .signedOut {
        Text(sessionText("onboard_login_in_app", ["name": program.label]))
          .font(.caption)
          .foregroundStyle(.secondary)
      }

      if program.canRead && program.state == .ready && program.id != "pi" {
        Toggle("", isOn: Binding(
          get: { isReadingSub },
          set: { next in assignProgram(program, purpose: .reading, enabled: next) }
        ))
        .labelsHidden()
        .toggleStyle(.switch)
        .help(sessionText("onboard_sub_unattended"))
        .accessibilityIdentifier("settings.program.subReading." + program.id)
      }

      if let command = program.action?.command {
        Button(sessionText("connect_copy")) {
          guard (try? scope.check()) != nil else { return }
          let pasteboard = NSPasteboard.general
          pasteboard.clearContents()
          if pasteboard.setString(command, forType: .string) {
            scope.context.store.showToast(sessionText("connect_copied"))
          }
        }
        .accessibilityIdentifier("settings.program.copy." + program.id)
      }
      if program.specId != nil && (program.edited || program.canLaunch) {
        Button(sessionText(program.hidden ? "settings_show_in_dock" : "connect_hide")) {
          update(.init(id: program.id, hidden: !program.hidden))
        }
        .accessibilityIdentifier("settings.program.visibility." + program.id)
      }
    }
  }

  private func installProgram(_ program: ListProgramsResponse.Program) {
    guard Self.directInstallableIDs.contains(program.id) else { return }
    installingID = program.id
    elapsedSeconds = 0
    action.run(scope, failure: "connect_failed") {
      let timer = Task { @MainActor in
        while !Task.isCancelled {
          try? await Task.sleep(for: .seconds(1))
          if !Task.isCancelled { elapsedSeconds += 1 }
        }
      }
      defer {
        timer.cancel()
        installingID = nil
        elapsedSeconds = 0
      }
      try await NativeModelNetworkConfig.syncIfConfigured(
        scope: scope,
        npmMirror: npmMirror,
        httpsProxy: httpsProxy
      )

      let res = try await scope.connection(
        CoreRequest<ListProgramsResponse>(method: .post, path: ["api", "runtimes", "programs", "install"], body: JSONValue.object(["id": .string(program.id)])),
        timeout: 300
      )
      programs = res.programs
      connectionState = try? await scope.connection(CoreAPI.listConnections())
      loaded = true
      await changed()
    }
  }

  private func installRegistryAgent(_ agent: RegistryAgent) {
    installingID = agent.id
    elapsedSeconds = 0
    action.run(scope, failure: "connect_failed") {
      let timer = Task { @MainActor in
        while !Task.isCancelled {
          try? await Task.sleep(for: .seconds(1))
          if !Task.isCancelled { elapsedSeconds += 1 }
        }
      }
      defer {
        timer.cancel()
        installingID = nil
        elapsedSeconds = 0
      }
      var payload: [String: JSONValue] = ["id": .string(agent.id)]
      let mirror = npmMirror.trimmingCharacters(in: .whitespacesAndNewlines)
      let proxy = httpsProxy.trimmingCharacters(in: .whitespacesAndNewlines)
      if !mirror.isEmpty { payload["registry"] = .string(mirror) }
      if !proxy.isEmpty { payload["proxyUrl"] = .string(proxy) }
      // `POST /api/models/connections/registry` returns raw `ProgramStatus[]` without `hidden`/`edited`;
      // decode as `JSONValue` and then refresh via `CoreAPI.refreshPrograms()`.
      _ = try await scope.connection(
        CoreRequest<JSONValue>(method: .post, path: ["api", "models", "connections", "registry"], body: JSONValue.object(payload)),
        timeout: 300
      )
      let refreshed = try await scope.connection(CoreAPI.refreshPrograms())
      programs = refreshed.programs
      connectionState = try? await scope.connection(CoreAPI.listConnections())
      await refreshRegistryCatalog()
      loaded = true
      await changed()
    }
  }

  private func assignProgram(_ program: ListProgramsResponse.Program, purpose: NativeModelPurpose, enabled: Bool) {
    action.run(scope, failure: "connect_failed") {
      if purpose == .reading {
        _ = try await scope.connection(CoreRequest<JSONValue>(
          method: .put,
          path: ["api", "models", "connections", "subscriptions"],
          body: JSONValue.object([
            "programId": .string(program.id),
            "enabled": .bool(enabled),
            "acknowledged": .bool(true),
          ])
        ))
        let latest = try await scope.connection(CoreAPI.listConnections())
        let activeReading = latest.source(.reading)
        if enabled {
          let body = AssignConnectionBody(
            purpose: .reading,
            selected: .init(kind: .program, id: program.id, model: .string("")),
            subscriptionAcknowledged: true
          )
          connectionState = try await scope.connection(CoreAPI.assignConnection(body))
        } else if activeReading?.kind == .program && activeReading?.id == program.id {
          // Only clear `/uses` when THIS subscription was the active reading source — never clobber an API-key reading provider!
          let body = AssignConnectionBody(purpose: .reading, selected: nil, subscriptionAcknowledged: true)
          connectionState = try await scope.connection(CoreAPI.assignConnection(body))
        } else {
          connectionState = latest
        }
      } else {
        let selected: AssignConnectionBody.Selected? = enabled
          ? .init(kind: .program, id: program.id, model: .string(""))
          : nil
        let body = AssignConnectionBody(purpose: purpose, selected: selected, subscriptionAcknowledged: true)
        connectionState = try await scope.connection(CoreAPI.assignConnection(body))
      }
      await changed()
    }
  }

  private func refreshRegistryCatalog() async {
    guard let reg = try? await scope.client.send(CoreRequest<JSONValue>(method: .get, path: ["api", "models", "connections", "registry"])) else {
      return
    }
    if case .array(let arr) = reg["agents"] ?? reg["items"] {
      registryAgents = arr.compactMap { raw in
        guard let id = raw["id"]?.stringValue else { return nil }
        let isInstalled: Bool = { if case .bool(true) = raw["installed"] { return true }; return false }()
        return RegistryAgent(
          id: id,
          name: raw["name"]?.stringValue ?? raw["label"]?.stringValue ?? id,
          description: raw["description"]?.stringValue ?? id,
          installed: isInstalled
        )
      }
    }
  }

  private func update(_ visibility: SetProgramVisibilityBody? = nil) {
    action.run(scope, failure: "connect_refresh_failed") {
      let request = visibility.map(CoreAPI.setProgramVisibility) ?? CoreAPI.refreshPrograms()
      async let itemsTask = scope.connection(request)
      async let connTask = try? scope.connection(CoreAPI.listConnections())
      let items = try await itemsTask.programs
      connectionState = await connTask
      await refreshRegistryCatalog()
      guard Set(items.map(\.id)).count == items.count else { throw CoreError.badResponse }
      programs = items
      loaded = true
      await changed()
    }
  }
}
