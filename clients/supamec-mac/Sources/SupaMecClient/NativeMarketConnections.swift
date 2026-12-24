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

/// Agents from the public list that this Mac does not have yet. Core installs them into its own folder.
@MainActor
struct NativeMarketMoreAgents: View {
  private struct Catalog: Decodable, Sendable {
    struct Agent: Decodable, Sendable, Identifiable { let id: String, name: String, description: String?, installed: Bool? }
    let agents: [Agent]
  }

  let scope: NativeMarketScope
  @ObservedObject var agents: NativeAgentConnection
  let changed: () async -> Void
  @StateObject private var action = NativeConnectionAction()
  @State private var catalog: [Catalog.Agent] = []

  private var offered: [Catalog.Agent] {
    let known = Set(agents.programs.map(\.id))
    return catalog.filter { !known.contains($0.id) && $0.installed != true }
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 14) {
      if !offered.isEmpty { NativeMarketHeading(title: "agent_more_heading") }
      if let error = action.error { NativeMarketFailure(message: error) }
      ForEach(offered) { agent in
        NativeMarketRow(symbol: "puzzlepiece.extension", title: agent.name, detail: agent.description ?? "") {
          Button(sessionText("settings_install")) { install(agent) }
            .accessibilityLabel(sessionText("settings_install") + " · " + agent.name)
            .accessibilityIdentifier("settings.program.installRegistry." + agent.id)
        }
      }
      if action.busy { ProgressView(sessionText("agent_installing")).controlSize(.small) }
    }
    .disabled(action.busy)
    .task {
      let request = CoreRequest<Catalog>(method: .get, path: ["api", "models", "connections", "registry"])
      if let reply = try? await scope.client.send(request) { catalog = reply.agents }
    }
    .onDisappear { action.cancel() }
  }

  private func install(_ agent: Catalog.Agent) {
    action.run(scope) {
      let body = JSONValue.object(["id": .string(agent.id)])
      _ = try await scope.connection(
        CoreRequest<JSONValue>(method: .post, path: ["api", "models", "connections", "registry"], body: body), timeout: 320)
      await agents.refresh(scope.client)
      await changed()
    }
  }
}
