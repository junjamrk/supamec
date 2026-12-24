import AppKit
import SupaMecAPI
import SwiftUI

/// The agents on this Mac, one tile each, and the one button that makes the chosen agent think for Mec. The first
/// run and Settings show the same tiles.
@MainActor
struct NativeAgentTiles: View {
  let scope: NativeMarketScope
  @ObservedObject var agents: NativeAgentConnection
  let changed: () async -> Void
  @StateObject private var action = NativeConnectionAction()
  @State private var picked: String?
  @State private var showingMore = false
  @State private var showingNetwork = false

  private var choice: NativeAgentProgram? {
    agents.found.first { $0.id == picked } ?? agents.found.first(where: \.usable) ?? agents.found.first
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 12) {
      Text(sessionText(agents.found.isEmpty ? "agent_none_found" : "agent_found_here"))
        .font(Theme.font(12, .semibold)).foregroundStyle(.secondary)
      if !agents.found.isEmpty {
        LazyVGrid(columns: [GridItem(.adaptive(minimum: 170, maximum: 260), spacing: 10)], alignment: .leading, spacing: 10) {
          ForEach(agents.found, id: \.id) { tile($0) }
        }
      }
      if let choice { nextStep(choice) }
      // A failed install says why in its own row.
      if let error = action.error, !(agents.found + agents.others).contains(where: { $0.prepareFailure.map { sessionText($0.rawValue) } == error }) {
        NativeMarketFailure(message: error)
      }
      if let choice, choice.usable { start(choice) }
      if !agents.others.isEmpty { more }
    }
    .disabled(action.busy)
    .onDisappear { action.cancel() }
  }

  private func tile(_ program: NativeAgentProgram) -> some View {
    let selected = choice?.id == program.id
    return Button { picked = program.id } label: {
      HStack(spacing: 10) {
        CliSpriteIconView(preset: nativeProgramPreset(program.id), size: 28).frame(width: 32, height: 32)
        VStack(alignment: .leading, spacing: 3) {
          Text(verbatim: program.label).font(Theme.font(13.5, .bold)).lineLimit(1)
          HStack(spacing: 5) {
            if program.state == .adapterMissing && program.prepareFailure == nil {
              ProgressView().controlSize(.mini)
            } else {
              Circle().fill(program.conditionColor).frame(width: 6, height: 6)
            }
            Text(verbatim: program.condition).font(Theme.font(11.5)).foregroundStyle(.secondary)
          }
        }
        Spacer(minLength: 0)
      }
      .padding(.horizontal, 12).padding(.vertical, 10).contentShape(Rectangle())
      .background(selected ? Theme.agent.opacity(0.09) : Theme.surface, in: RoundedRectangle(cornerRadius: 13))
      .overlay(RoundedRectangle(cornerRadius: 13).stroke(selected ? Theme.agent : Theme.line, lineWidth: selected ? 1.3 : 1))
    }
    .buttonStyle(.plain)
    .accessibilityIdentifier("agent.tile." + program.id)
    .accessibilityLabel(program.label + " · " + program.condition)
    .accessibilityAddTraits(selected ? .isSelected : [])
  }

  /// What the owner has to do first, if anything. Most agents need nothing.
  @ViewBuilder private func nextStep(_ program: NativeAgentProgram) -> some View {
    if program.state == .signedOut || program.state == .tooOld, let command = program.action?.command {
      let signIn = program.state == .signedOut
      HStack(spacing: 10) {
        Text(sessionText(signIn ? "agent_sign_in_note" : "agent_update_note", ["name": program.label]))
          .font(Theme.font(12.5)).fixedSize(horizontal: false, vertical: true)
        Spacer(minLength: 8)
        Button(sessionText(signIn ? "agent_sign_in" : "agent_update")) {
          if !nativeRunInTerminal(command) { copy(command) }
        }
        .buttonStyle(.bordered).help(command)
        .accessibilityIdentifier("agent.terminal." + program.id)
      }
    } else if let failure = program.prepareFailure {
      NativeMarketFailure(message: sessionText(failure.rawValue))
      HStack(spacing: 12) {
        Button(sessionText("tree_retry")) { install(program) }
          .buttonStyle(.bordered).accessibilityIdentifier("agent.retry." + program.id)
        Button(sessionText("agent_network")) { showingNetwork.toggle() }
          .buttonStyle(.plain).foregroundStyle(Theme.agent).accessibilityIdentifier("agent.network")
      }
      if showingNetwork { NativeNetworkFields(scope: scope) }
    }
  }

  private func start(_ program: NativeAgentProgram) -> some View {
    HStack(spacing: 10) {
      if agents.thinking?.kind == .program, agents.thinking?.id == program.id {
        Label(sessionText("agent_in_use"), systemImage: "checkmark").font(Theme.font(12.5, .semibold)).foregroundStyle(Theme.green)
      } else {
        Button(sessionText("agent_start_with", ["name": program.label])) { use(program) }
          .buttonStyle(.borderedProminent).controlSize(.large).tint(Theme.agent)
          .accessibilityIdentifier("agent.start")
      }
      if action.busy {
        ProgressView().controlSize(.small)
        Text(sessionText(program.state == .adapterMissing ? "agent_preparing" : "agent_connecting"))
          .font(Theme.font(12)).foregroundStyle(.secondary)
      }
    }
  }

  private var more: some View {
    VStack(alignment: .leading, spacing: 8) {
      Button(sessionText(showingMore ? "agent_less" : "agent_more")) { showingMore.toggle() }
        .buttonStyle(.plain).foregroundStyle(Theme.agent).font(Theme.font(12)).accessibilityIdentifier("agent.more")
      if showingMore || agents.found.isEmpty {
        ForEach(agents.others, id: \.id) { program in
          HStack(spacing: 10) {
            CliSpriteIconView(preset: nativeProgramPreset(program.id), size: 18, muted: true).frame(width: 22, height: 22)
            Text(verbatim: program.label).font(Theme.font(12.5, .semibold))
            if let failure = program.prepareFailure {
              Text(sessionText(failure.rawValue)).font(Theme.font(11.5)).foregroundStyle(DeskColors.warning).lineLimit(2)
            }
            Spacer(minLength: 8)
            if program.preparing == true {
              ProgressView().controlSize(.mini)
              Text(sessionText("agent_installing")).font(Theme.font(11.5)).foregroundStyle(.secondary)
            } else if program.installable == true {
              Button(sessionText("settings_install")) { install(program) }
                .buttonStyle(.bordered).controlSize(.small).accessibilityIdentifier("agent.install." + program.id)
                .accessibilityLabel(sessionText("settings_install") + " · " + program.label)
            } else if let url = URL(string: program.homepage) {
              Link(sessionText("agent_website"), destination: url).font(Theme.font(12))
            }
          }
          .frame(minHeight: 26)
        }
      }
    }
  }

  private func use(_ program: NativeAgentProgram) {
    action.run(scope) {
      let body = AssignConnectionBody(purpose: .thinking, selected: .init(kind: .program, id: program.id, model: .string("")))
      // The answer waits for a bridge that is still downloading.
      agents.accept(try await scope.connection(CoreAPI.assignConnection(body), timeout: 320))
      await agents.refresh(scope.client)
      await changed()
    }
  }

  private func install(_ program: NativeAgentProgram) {
    guard let id = ProvisionProgramBody.Id(wire: program.id) else { return }
    action.run(scope) {
      agents.accept(try await scope.connection(CoreAPI.provisionProgram(.init(id: id)), timeout: 320).programs)
      picked = program.id
      await changed()
    }
  }

  private func copy(_ command: String) {
    NSPasteboard.general.clearContents()
    if NSPasteboard.general.setString(command, forType: .string) {
      scope.context.store.showToast(sessionText("connect_copied"))
    }
  }
}

private extension ProvisionProgramBody.Id {
  init?(wire: String) {
    self.init(rawValue: wire)
    if undocumentedValue != nil { return nil }
  }
}

/// Whether the chosen subscription may also work while the owner is away. Core refuses until they say yes.
@MainActor
struct NativeReadingQuestion: View {
  let scope: NativeMarketScope
  @ObservedObject var agents: NativeAgentConnection
  let changed: () async -> Void
  @StateObject private var action = NativeConnectionAction()

  var body: some View {
    VStack(alignment: .leading, spacing: 12) {
      Label(sessionText("agent_connected", ["name": agents.thinkingProgram?.label ?? ""]), systemImage: "checkmark.circle.fill")
        .font(Theme.font(12.5, .semibold)).foregroundStyle(Theme.green)
      Text(sessionText("agent_reading_ask")).font(Theme.font(16, .bold)).accessibilityAddTraits(.isHeader)
      Text(sessionText("agent_reading_note", ["name": agents.thinkingProgram?.label ?? ""]))
        .font(Theme.font(13)).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
      if let error = action.error { NativeMarketFailure(message: error) }
      HStack(spacing: 10) {
        Button(sessionText("agent_reading_yes")) { answer(true) }
          .buttonStyle(.borderedProminent).controlSize(.large).tint(Theme.agent)
          .accessibilityIdentifier("agent.reading.allow")
        Button(sessionText("agent_reading_later")) { answer(false) }
          .buttonStyle(.bordered).controlSize(.large)
          .accessibilityIdentifier("agent.reading.later")
        if action.busy { ProgressView().controlSize(.small) }
      }
    }
    .disabled(action.busy)
    .onDisappear { action.cancel() }
  }

  private func answer(_ yes: Bool) {
    action.run(scope) {
      try await agents.setReading(yes, scope: scope)
      await changed()
    }
  }
}

extension NativeAgentConnection {
  /// Yes lets the agent that thinks also read in the background. No is remembered, so nothing turns it on later.
  func setReading(_ on: Bool, scope: NativeMarketScope) async throws {
    let selected = on ? thinking?.selected : nil
    let body = AssignConnectionBody(purpose: .reading, selected: selected, subscriptionAcknowledged: on ? true : nil)
    accept(try await scope.connection(CoreAPI.assignConnection(body)))
  }
}

/// Mirror and proxy for downloads. Core follows the proxy macOS uses, so these matter only when that is not enough.
@MainActor
struct NativeNetworkFields: View {
  private struct Routing: Decodable, Sendable {
    struct Network: Decodable, Sendable { let proxyUrl: String?, npmRegistry: String? }
    let network: Network
  }

  let scope: NativeMarketScope
  @StateObject private var action = NativeConnectionAction()
  @State private var mirror = ""
  @State private var proxy = ""
  @State private var loaded = false
  @State private var saved = false

  var body: some View {
    VStack(alignment: .leading, spacing: 8) {
      Text(sessionText("agent_network_note")).font(.caption).foregroundStyle(.secondary)
        .fixedSize(horizontal: false, vertical: true)
      HStack(spacing: 10) {
        TextField(sessionText("onboard_npm_mirror"), text: $mirror, prompt: Text(verbatim: sessionText("onboard_npm_mirror_ph")))
          .accessibilityLabel(sessionText("onboard_npm_mirror")).accessibilityIdentifier("agent.network.mirror")
        TextField(sessionText("onboard_proxy_url"), text: $proxy, prompt: Text(verbatim: sessionText("onboard_proxy_ph")))
          .accessibilityLabel(sessionText("onboard_proxy_url")).accessibilityIdentifier("agent.network.proxy")
        Button(sessionText("settings_save")) { save() }
          .buttonStyle(.bordered).disabled(!loaded).accessibilityIdentifier("agent.network.save")
      }
      .textFieldStyle(.roundedBorder)
      if let error = action.error { NativeMarketFailure(message: error) }
      if saved { Label(sessionText("agent_saved"), systemImage: "checkmark").font(.caption).foregroundStyle(Theme.green) }
    }
    .disabled(action.busy)
    .task {
      let request = CoreRequest<Routing>(method: .get, path: ["api", "models", "connections", "routing"])
      guard !loaded, let network = try? await scope.client.send(request).network else { return }
      mirror = network.npmRegistry ?? ""
      proxy = network.proxyUrl ?? ""
      loaded = true
    }
    .onDisappear { action.cancel() }
  }

  private func save() {
    saved = false
    let field = { (text: String) -> JSONValue in
      let value = text.trimmingCharacters(in: .whitespacesAndNewlines)
      return value.isEmpty ? .null : .string(value)
    }
    let body = JSONValue.object(["npmRegistry": field(mirror), "proxyUrl": field(proxy)])
    action.run(scope, failure: "agent_network_failed") {
      _ = try await scope.connection(CoreRequest<JSONValue>(method: .put, path: ["api", "models", "connections", "network"], body: body))
      saved = true
    }
  }
}
