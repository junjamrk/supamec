import Foundation
import SupaMecAPI
import SwiftUI

@MainActor
struct NativeAutomationScope {
  let context: SessionContext
  let owner: String
  let chiefID: String

  var isCurrent: Bool {
    let chief = context.navigation.chief
    return chief?.id == chiefID && chief?.owner == owner
  }

  var sessions: [SessionRecord] { isCurrent ? context.navigation.rows : [] }

  func session(_ id: String) -> SessionRecord? {
    context.navigation.rows.first { $0.owner == owner && $0.id == id }
  }

  func check() throws {
    try Task.checkCancellation()
    guard isCurrent else { throw CoreError.identityChanged }
  }

  func checkVersion(of routine: Routine) async throws {
    try check()
    guard routine.owner == owner else { throw CoreError.identityChanged }
    let current: Routine
    do {
      current = try await context.client.send(CoreAPI.getRoutine(routineId: routine.routineId)).routine
    } catch CoreError.missing {
      throw NativeAutomationError("auto_unavailable")
    }
    try check()
    guard current.owner == owner, current.routineId == routine.routineId else { throw CoreError.identityChanged }
    guard current.agentSpecId == routine.agentSpecId, current.title == routine.title,
          current.kind == routine.kind, current.state == routine.state, current.plan == routine.plan,
          current.match == routine.match, current.scheduleExpr == routine.scheduleExpr else {
      throw NativeAutomationError("mac_automation_changed")
    }
  }

  static let didChange = Notification.Name("SupaMec.NativeAutomation.didChange")

  func invalidate() {
    guard isCurrent else { return }
    NotificationCenter.default.post(name: Self.didChange, object: context.client)
  }
}

@MainActor
struct NativeAutomationHost<Content: View>: View {
  let context: SessionContext
  @ObservedObject private var navigation: SessionNavigation
  private let content: (NativeAutomationScope) -> Content

  init(context: SessionContext, @ViewBuilder content: @escaping (NativeAutomationScope) -> Content) {
    self.context = context
    navigation = context.navigation
    self.content = content
  }

  private struct Identity: Hashable {
    let client: ObjectIdentifier
    let owner: String
    let chief: String
  }

  var body: some View {
    if let chief = navigation.chief, !chief.owner.isEmpty {
      content(NativeAutomationScope(context: context, owner: chief.owner, chiefID: chief.id))
        .id(Identity(client: ObjectIdentifier(context.client), owner: chief.owner, chief: chief.id))
    } else {
      NativeAutomationFailure(message: sessionText("tree_unavailable")) {
        Task { await context.refresh() }
      }
    }
  }
}

struct NativeAutomationError: Error {
  let key: String

  init(_ key: String) { self.key = key }

  static func message(_ error: Error, fallback: String) -> String {
    if let failure = error as? Self { return sessionText(failure.key) }
    switch error as? CoreError {
    case .forbidden: return sessionText("mac_automation_permission")
    case .missingToken, .invalidOrigin: return sessionText("auto_local_only")
    case .identityChanged: return sessionText("mac_automation_identity")
    case .server(_, let reason, let code):
      if code == "previous_round_active" { return sessionText("mac_automation_alreadyRunning") }
      if reason == "Invalid schedule or time zone" { return sessionText("auto_schedule_required") }
      if reason == "Routine changed during request" { return sessionText("mac_automation_changed") }
      return sessionText("mac_automation_refused", ["reason": reason])
    default: return sessionText(fallback)
    }
  }
}

@MainActor
struct NativeAutomationRead<Value, Content: View>: View {
  let scope: NativeAutomationScope
  let failureKey: String
  var live = true
  let load: @MainActor () async throws -> Value
  @ViewBuilder let content: (Value) -> Content

  @Environment(\.scenePhase) private var phase
  @State private var version = UUID()
  @State private var value: Value?
  @State private var failure: String?

  var body: some View {
    VStack(alignment: .leading, spacing: 10) {
      if let value {
        content(value)
      } else if let failure {
        NativeAutomationFailure(message: failure) {
          self.failure = nil
          version = UUID()
        }
      } else {
        ProgressView(sessionText("mac_automation_loading"))
          .controlSize(.small)
          .frame(maxWidth: .infinity)
          .padding(.vertical, 8)
      }
    }
    .onReceive(NotificationCenter.default.publisher(for: NativeAutomationScope.didChange)) { note in
      if live, note.object as? CoreClient === scope.context.client { version = UUID() }
    }
    .onChange(of: phase) { if live && $0 == .active { version = UUID() } }
    .task(id: version) { [version] in
      repeat {
        do {
          try scope.check()
          let updated = try await load()
          try scope.check()
          guard self.version == version else { return }
          value = updated
          failure = nil
        } catch {
          guard !Task.isCancelled, self.version == version, scope.isCurrent else { return }
          value = nil
          failure = NativeAutomationError.message(error, fallback: failureKey)
        }
        guard live, phase == .active else { return }
        do { try await Task.sleep(for: .seconds(45)) } catch { return }
      } while !Task.isCancelled && phase == .active
    }
  }
}

@MainActor
struct NativeAutomationFailure: View {
  let message: String
  let retry: () -> Void

  var body: some View {
    HStack(alignment: .firstTextBaseline, spacing: 10) {
      Label(message, systemImage: "exclamationmark.triangle")
        .fixedSize(horizontal: false, vertical: true)
      Spacer(minLength: 0)
      Button(sessionText("tree_retry"), action: retry)
    }
    .font(.callout)
    .padding(10)
    .background(.orange.opacity(0.1), in: RoundedRectangle(cornerRadius: 10))
  }
}

@MainActor
struct NativeAutomationRefresh: View {
  let scope: NativeAutomationScope

  var body: some View {
    Button(action: scope.invalidate) {
      Label(sessionText("computer_refresh"), systemImage: "arrow.clockwise")
    }
    .labelStyle(.iconOnly)
    .buttonStyle(.borderless)
    .help(sessionText("computer_refresh"))
  }
}

@MainActor
extension View {
  func nativeAutomationCard() -> some View {
    padding(14)
      .frame(maxWidth: .infinity, alignment: .leading)
      .background(Color(nsColor: .controlBackgroundColor).opacity(0.8), in: RoundedRectangle(cornerRadius: 13))
      .overlay(RoundedRectangle(cornerRadius: 13).strokeBorder(.quaternary))
  }
}

func nativeAutomationStamp(_ milliseconds: Int, zone: TimeZone = .current) -> String {
  let date = Date(timeIntervalSince1970: Double(milliseconds) / 1000)
  var style = Date.FormatStyle(date: .abbreviated, time: .shortened)
  style.locale = Locale(identifier: L10n.isEnglish ? "en_US" : "zh_CN")
  style.timeZone = zone
  return date.formatted(style)
}

/// Month, day and 24-hour time, as the web stamps a briefing (automation-results.js stamp): "12月16日 13:30", "Dec 16, 13:30".
func nativeShortStamp(_ milliseconds: Int) -> String {
  let formatter = DateFormatter()
  formatter.locale = Locale(identifier: L10n.isEnglish ? "en_US" : "zh_CN")
  formatter.setLocalizedDateFormatFromTemplate("MMMdHHmm")
  return formatter.string(from: Date(timeIntervalSince1970: Double(milliseconds) / 1000))
}

func nativeAutomationCopy(_ value: String, builtin: String?, body: Bool = false) -> String {
  guard let builtin else { return value }
  let key = (body ? "auto_body_" : "auto_name_") + builtin
  guard SessionAssets.shared?.messages["en"]?[key] == value else { return value }
  return sessionText(key)
}
