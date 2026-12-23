import SwiftUI
import SupaMecAPI

extension NativeMarketScope {
  /// Revalidate both sides of every await, including between provider save and assignment.
  func connection<Response: Decodable & Sendable>(_ request: CoreRequest<Response>) async throws -> Response {
    try check(writing: true)
    let result = try await client.send(request, timeout: 45, serverMessages: true)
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
      "program_unavailable": "connect_program_missing",
    ]
    return sessionText(keys[code] ?? failure)
  }
}

extension ListProgramsResponse.Program {
  var canLaunch: Bool { state == .ready || state == .unknown }
}

@MainActor
struct NativeMarketPrograms: View {
  let scope: NativeMarketScope
  @Binding var programs: [ListProgramsResponse.Program]
  let changed: () async -> Void
  @StateObject private var action = NativeConnectionAction()
  @State private var loaded = false

  private var installed: [ListProgramsResponse.Program] {
    programs.filter { $0.state != .notInstalled || ($0.edited && $0.specId != nil) }
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 14) {
      NativeMarketHeading(title: "connect_programs")
      if let error = action.error { NativeMarketFailure(message: error) }
      if loaded {
        ForEach(installed, id: \.id) { program in row(program) }
        if installed.isEmpty { Text(sessionText("connect_none")).foregroundStyle(.secondary) }
      }
      if action.busy {
        ProgressView(sessionText("connect_scanning")).controlSize(.small)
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
    let detail = [program.version, program.canRead ? sessionText("connect_can_read") : nil,
                  !program.canLaunch && program.edited ? sessionText("connect_unavailable") : nil]
      .compactMap { $0 }.joined(separator: " · ")
    let status = program.state.undocumentedValue == nil ? "connect_" + program.state.rawValue : "connect_unavailable"
    return NativeMarketRow(symbol: "terminal", title: program.label,
                           badge: NativeMarketPill(text: sessionText(status), color: program.state == .ready ? .green : .orange),
                           detail: detail, meta: program.action?.command ?? "") {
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

  private func update(_ visibility: SetProgramVisibilityBody? = nil) {
    action.run(scope, failure: "connect_refresh_failed") {
      let request = visibility.map(CoreAPI.setProgramVisibility) ?? CoreAPI.refreshPrograms()
      let items = try await scope.connection(request).programs
      guard Set(items.map(\.id)).count == items.count else { throw CoreError.badResponse }
      programs = items
      loaded = true
      await changed()
    }
  }
}
