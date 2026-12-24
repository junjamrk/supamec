import AppKit
import SupaMecAPI
import SwiftUI

typealias NativeAgentProgram = ListProgramsResponse.Program

/// What Mec thinks with, and the agents found on this Mac. The Mec card, the first-run card and Settings read this
/// one copy, so they cannot disagree about whether anything is connected.
@MainActor
final class NativeAgentConnection: ObservableObject {
  /// `unknown` until Core has answered once, so no screen claims either way before that.
  enum Status: Equatable {
    case unknown
    case missing
    case connected(name: String)
    /// Chosen, but it cannot answer now.
    case broken(name: String, NativeAgentProgram.State?)
  }

  @Published private(set) var programs: [NativeAgentProgram] = []
  @Published private(set) var state: AssignConnectionResponse?
  private var request = UUID()

  private static let usual = ["claude-code", "codex", "antigravity", "pi"]

  private var ordered: [NativeAgentProgram] {
    let rank = Dictionary(uniqueKeysWithValues: Self.usual.enumerated().map { ($1, $0) })
    return programs.enumerated().sorted { a, b in
      let left = rank[a.element.id] ?? Int.max, right = rank[b.element.id] ?? Int.max
      return left == right ? a.offset < b.offset : left < right
    }.map(\.element)
  }
  /// Agents on this Mac that can be Mec.
  var found: [NativeAgentProgram] { ordered.filter { $0.state != .notInstalled && $0.canChief != false } }
  var others: [NativeAgentProgram] { ordered.filter { $0.state == .notInstalled && $0.canChief != false } }
  /// Agents that can run now. When this changes, what was known about their assistants is out of date.
  var ready: [String] { Self.ready(programs) }
  static func ready(_ programs: [NativeAgentProgram]) -> [String] { programs.filter(\.canLaunch).map(\.id).sorted() }
  var preparing: Bool { programs.contains { $0.preparing == true } }

  var thinking: NativeModelSource? { state?.source(.thinking) }
  var thinkingProgram: NativeAgentProgram? {
    guard let thinking, thinking.kind == .program else { return nil }
    return programs.first { $0.id == thinking.id }
  }

  var status: Status {
    guard let state else { return .unknown }
    guard let thinking else { return .missing }
    if thinking.kind == .provider {
      let provider = state.providers.first { $0.id == thinking.id }
      let name = provider?.name ?? thinking.id
      return provider.map { $0.keyStored || $0.local } == true ? .connected(name: name) : .broken(name: name, nil)
    }
    let name = thinkingProgram?.label ?? thinking.id
    if let program = thinkingProgram, !program.usable { return .broken(name: name, program.state) }
    return .connected(name: name)
  }

  /// Unknown counts as yes, like every other readiness check before the first answer.
  var hasKey: Bool { state.map { !$0.providers.isEmpty || thinking?.kind == .provider } ?? true }

  var readingOn: Bool { state?.source(.reading) != nil }
  /// The second and last question of the first run. A saved key already covers reading.
  var asksAboutReading: Bool {
    state?.readingAnswered == false && thinkingProgram?.canRead == true && thinkingProgram?.id != "pi"
  }

  func clear() {
    request = UUID()
    programs = []
    state = nil
  }

  /// An answer to something the owner did. A poll that started earlier must not put the old state back.
  func accept(_ programs: [NativeAgentProgram]) {
    request = UUID()
    if self.programs != programs { self.programs = programs }
  }
  func accept(_ state: AssignConnectionResponse) {
    request = UUID()
    if self.state != state { self.state = state }
  }

  /// `scan` looks at the Mac again, which the owner needs after signing in or installing something elsewhere.
  func refresh(_ client: CoreClient, scan: Bool = false) async {
    let stamp = UUID()
    request = stamp
    async let list = try? client.send(scan ? CoreAPI.refreshPrograms() : CoreAPI.listPrograms(), timeout: 45)
    async let connections = try? client.send(CoreAPI.listConnections())
    let (found, current) = await (list, connections)
    guard request == stamp, !Task.isCancelled else { return }
    if let found { accept(found.programs) }
    if let current { accept(current) }
  }

  /// Fast while a download runs, and a new look at the Mac when the owner comes back to the app.
  func follow(_ client: CoreClient) async {
    await refresh(client)
    async let returns: Void = rescanOnReturn(client)
    while !Task.isCancelled {
      do { try await Task.sleep(for: .seconds(preparing ? 1 : 10)) } catch { break }
      await refresh(client)
    }
    await returns
  }

  private func rescanOnReturn(_ client: CoreClient) async {
    for await _ in NotificationCenter.default.notifications(named: NSApplication.didBecomeActiveNotification) {
      if Task.isCancelled { return }
      guard status != .unknown, thinkingProgram?.usable != true else { continue }
      await refresh(client, scan: true)
    }
  }
}

extension NativeAgentProgram {
  /// Can be chosen now. An agent whose bridge is on its way counts, because choosing it waits for the bridge.
  var usable: Bool { canBeChief || (state == .adapterMissing && prepareFailure == nil && canChief != false) }

  /// The agent's condition in the owner's words.
  var condition: String {
    switch state {
    case .signedOut: return sessionText("agent_signed_out")
    case .tooOld: return sessionText("agent_too_old")
    case .notInstalled: return sessionText(preparing == true ? "agent_installing" : "agent_not_installed")
    case .adapterMissing: return sessionText(prepareFailure == nil ? "agent_preparing" : "agent_not_ready")
    case .ready: return sessionText("agent_signed_in")
    default: return sessionText("agent_found")
    }
  }

  var conditionColor: Color {
    switch state {
    case .ready: return Theme.green
    case .signedOut, .tooOld: return DeskColors.warning
    case .adapterMissing: return prepareFailure == nil ? Theme.agent : DeskColors.warning
    default: return Theme.muted
    }
  }
}

/// Opens Terminal with one command. A command file needs no automation permission, unlike scripting Terminal.
@MainActor
func nativeRunInTerminal(_ command: String) -> Bool {
  let file = FileManager.default.temporaryDirectory.appendingPathComponent("supamec-\(UUID().uuidString).command")
  let script = "#!/bin/zsh -il\nrm -f \"$0\"\nclear\n\(command)\n"
  do {
    try script.write(to: file, atomically: true, encoding: .utf8)
    try FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: file.path)
  } catch { return false }
  return NSWorkspace.shared.open(file)
}
