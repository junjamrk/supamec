import SupaMecAPI
import SwiftUI

/// An API key: the service, the key, and which of the owner's agents carries it. Core tries the key once, installs the
/// agent if it is missing, and stores the key in the keychain.
@MainActor
struct NativeAgentKeyForm: View {
  private struct Carrier: Hashable {
    let agent: String
    let baseUrl: String
    let wireApi: String
  }
  private struct Address: Hashable { let url: String, wire: String }

  private static let custom = "custom"
  /// One click for the services most owners have a key for. The menu holds the rest.
  private static let common = ["deepseek", "moonshot-kimi-cn", "zhipu-glm-cn", "aliyun-bailian", "anthropic", "openai"]

  let scope: NativeMarketScope
  @ObservedObject var agents: NativeAgentConnection
  let changed: () async -> Void
  @StateObject private var action = NativeConnectionAction()
  @State private var presets: [ConnectionCatalogResponse.Preset] = []
  @State private var service = ""
  @State private var key = ""
  @State private var url = ""
  @State private var wire = "chat"
  @State private var customCarriers: [Carrier] = []
  @State private var picked: String?

  private var preset: ConnectionCatalogResponse.Preset? { presets.first { $0.id == service } }
  /// A service whose address has a blank in it is typed in like a custom one.
  private var typed: Bool { service == Self.custom || preset?.endpoints.contains { $0.baseUrl.contains("{") } == true }
  private var carriers: [Carrier] {
    if typed { return customCarriers }
    return (preset?.carriers ?? []).map { .init(agent: $0.agent.rawValue, baseUrl: $0.baseUrl, wireApi: $0.wireApi.rawValue) }
  }
  /// An agent that is already on this Mac comes first; with none, the one that speaks the service's own format.
  private var carrier: Carrier? {
    carriers.first { $0.agent == picked }
      ?? carriers.first { item in agents.programs.contains { $0.id == item.agent && $0.state != .notInstalled } }
      ?? carriers.first
  }
  private var secret: String { key.trimmingCharacters(in: .whitespacesAndNewlines) }

  private func name(_ agent: String) -> String { agents.programs.first { $0.id == agent }?.label ?? agent }

  var body: some View {
    VStack(alignment: .leading, spacing: 12) {
      DeskFlowLayout(spacing: 7, lineSpacing: 7) {
        ForEach(Self.common.compactMap { id in presets.first { $0.id == id } }, id: \.id) { quick($0) }
      }
      HStack(spacing: 10) {
        Picker(sessionText("onboard_provider"), selection: $service) {
          Text(sessionText("agent_key_service")).tag("")
          ForEach(presets, id: \.id) { Text(verbatim: $0.name).tag($0.id) }
          Text(sessionText("connect_custom")).tag(Self.custom)
        }
        .labelsHidden().buttonStyle(.bordered).frame(width: 210).accessibilityIdentifier("agent.key.service")
        SecureField(sessionText("agent_key_paste"), text: $key)
          .textFieldStyle(.roundedBorder).onSubmit(connect)
          .accessibilityIdentifier("agent.key.secret")
      }
      if typed {
        HStack(spacing: 10) {
          TextField(sessionText("connect_endpoint"), text: $url, prompt: Text(verbatim: "https://api.example.com/v1"))
            .textFieldStyle(.roundedBorder).accessibilityIdentifier("agent.key.url")
          Picker(sessionText("connect_protocol"), selection: $wire) {
            Text(sessionText("agent_wire_chat")).tag("chat")
            Text(sessionText("agent_wire_responses")).tag("responses")
            Text(sessionText("agent_wire_anthropic")).tag("anthropic")
          }
          .labelsHidden().buttonStyle(.bordered).frame(width: 170).accessibilityIdentifier("agent.key.format")
        }
      }
      if let carrier { carrying(carrier) }
      if let error = action.error { NativeMarketFailure(message: error) }
      HStack(spacing: 10) {
        Button(sessionText("agent_key_connect"), action: connect)
          .buttonStyle(.borderedProminent).tint(Theme.agent)
          .disabled(secret.isEmpty || carrier == nil)
          .accessibilityIdentifier("agent.key.connect")
        if action.busy {
          ProgressView().controlSize(.small)
          Text(sessionText("agent_key_trying")).font(Theme.font(12)).foregroundStyle(.secondary)
        }
      }
      Text(sessionText("agent_key_note")).font(Theme.font(11.5)).foregroundStyle(.secondary)
        .fixedSize(horizontal: false, vertical: true)
    }
    .disabled(action.busy)
    .task {
      guard presets.isEmpty, let catalog = try? await scope.client.send(CoreAPI.connectionCatalog()) else { return }
      presets = catalog.presets
    }
    .task(id: typed ? Address(url: url, wire: wire) : nil) { await inspectAddress() }
    .onChange(of: service) { _ in picked = nil }
    .onDisappear { action.cancel() }
  }

  private func quick(_ preset: ConnectionCatalogResponse.Preset) -> some View {
    let selected = service == preset.id
    return Button { service = preset.id } label: {
      Text(verbatim: preset.name).font(Theme.font(12, .semibold))
        .foregroundStyle(selected ? Theme.agent : Theme.ink)
        .padding(.horizontal, 11).frame(height: 28)
        .background(selected ? Theme.purple : Theme.ink.opacity(0.06), in: Capsule()).contentShape(Capsule())
    }
    .buttonStyle(.plain)
    .accessibilityAddTraits(selected ? .isSelected : [])
    .accessibilityIdentifier("agent.key.service." + preset.id)
  }

  private func carrying(_ carrier: Carrier) -> some View {
    HStack(spacing: 8) {
      CliSpriteIconView(preset: nativeProgramPreset(carrier.agent), size: 16).frame(width: 18, height: 18)
      Text(sessionText("agent_key_carrier", ["name": name(carrier.agent)])).font(Theme.font(12.5))
        .accessibilityIdentifier("agent.key.carrier." + carrier.agent)
      if carriers.count > 1 {
        Menu(sessionText("setup_change")) {
          ForEach(carriers, id: \.self) { item in Button(name(item.agent)) { picked = item.agent } }
        }
        .menuStyle(.borderlessButton).fixedSize().font(Theme.font(12.5))
        .accessibilityIdentifier("agent.key.changeCarrier")
      }
    }
  }

  /// Core knows which agents can speak to an address. It answers from the address alone and contacts nobody.
  private func inspectAddress() async {
    customCarriers = []
    let address = url.trimmingCharacters(in: .whitespacesAndNewlines)
    guard typed, !address.isEmpty else { return }
    do { try await Task.sleep(for: .milliseconds(300)) } catch { return }
    let body = InspectConnectionBody(baseUrl: address, wireApi: .init(rawValue: wire), inferOnly: true)
    guard let reply = try? await scope.client.send(CoreAPI.inspectConnection(body)), !Task.isCancelled else { return }
    customCarriers = (reply.carriers ?? []).map {
      .init(agent: $0.agent.rawValue, baseUrl: $0.baseUrl, wireApi: $0.wireApi.rawValue)
    }
  }

  private func connect() {
    guard let carrier, !secret.isEmpty else { return }
    let title = preset?.name ?? URL(string: carrier.baseUrl)?.host ?? carrier.baseUrl
    let body = ConnectWithKeyBody(name: title, baseUrl: carrier.baseUrl, wireApi: .init(rawValue: carrier.wireApi),
                                  secret: secret, agent: .init(rawValue: carrier.agent))
    action.run(scope) {
      _ = try await scope.connection(CoreAPI.connectWithKey(body), timeout: 640)
      key = ""
      await agents.refresh(scope.client)
      await changed()
    }
  }
}
