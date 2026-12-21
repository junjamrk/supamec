import SwiftUI
import SupaMecAPI

@MainActor
struct NativeMarketMore: View {
  let scope: NativeMarketScope
  @StateObject private var servers = NativeMarketResource<[McpServerStatus]>()
  @State private var tools = false

  private var toolSummary: String {
    guard let count = servers.value?.count else { return sessionText("settings_unknown_mcp") }
    return sessionText(count == 1 ? "settings_one_server" : "settings_tools_note", ["n": String(count)])
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 12) {
      NativeMarketRow(symbol: "wrench.and.screwdriver", title: sessionText("settings_tools"), detail: toolSummary) {
        open("tools", "settings_tools") { tools = true }
      }
      if let error = servers.error { NativeMarketFailure(message: error, retry: reloadServers) }
      NativeMarketRow(symbol: "key", title: sessionText("settings_vault"), detail: sessionText("settings_vault_note")) {
        open("vault", "settings_vault") { scope.context.store.openSettings(tab: .vault) }
      }
      NativeMarketRow(symbol: "iphone", title: sessionText("settings_remote"), detail: sessionText("settings_remote_note")) {
        open("remote", "settings_remote") { scope.context.store.openSettings(tab: .remote) }
      }
      NativeMarketRow(symbol: "paintpalette", title: sessionText("settings_appearance"),
                      detail: sessionText("settings_appearance_note")) {
        open("appearance", "settings_appearance") { scope.context.store.openSettings(tab: .general) }
      }
      NativeMarketRow(symbol: "bell.slash", title: sessionText("settings_mute"), detail: sessionText("settings_mute_note")) {
        Button(sessionText("settings_go_there")) {
          scope.context.desk.subView = .canvas
          scope.navigation.showDesk()
        }
          .accessibilityIdentifier("settings.more.mute")
      }
    }
    .task { await reloadServers() }
    .sheet(isPresented: $tools) {
      NativeMarketTools(scope: scope, servers: servers, reload: reloadServers)
    }
  }

  private func open(_ row: String, _ key: String, action: @escaping () -> Void) -> some View {
    Button(sessionText("settings_open"), action: action)
      .accessibilityLabel(sessionText("settings_open") + " · " + sessionText(key))
      .accessibilityIdentifier("settings.more." + row)
  }

  private func reloadServers() async {
    await servers.load(scope, "settings_tools_unavailable") {
      let values = try await scope.client.send(CoreAPI.listMcpServers()).servers
      guard Set(values.map(\.id)).count == values.count else { throw CoreError.badResponse }
      return values
    }
  }
}

@MainActor
private struct NativeMarketTools: View {
  typealias Transport = McpServerUpsertRequest.Transport
  let scope: NativeMarketScope
  @ObservedObject var servers: NativeMarketResource<[McpServerStatus]>
  let reload: @MainActor () async -> Void
  @Environment(\.dismiss) private var dismiss
  @State private var adding: Transport?
  @State private var serverId = ""
  @State private var command = ""
  @State private var arguments = ""
  @State private var endpoint = ""
  @State private var token = ""
  @State private var sensitivity: ApiSensitivity = .normal
  @State private var approval = true
  @State private var busy = false
  @State private var error: String?
  @State private var removing: McpServerStatus?

  var body: some View {
    NativeMarketSheet(title: title, busy: busy, close: { dismiss() }) {
      if let problem = servers.error { NativeMarketFailure(message: problem, retry: reload) }
      if servers.loading {
        ProgressView().controlSize(.small)
      } else if let adding {
        editor(adding)
      } else if let values = servers.value {
        if values.isEmpty { Text(sessionText("settings_empty_mcp")).foregroundStyle(.secondary) }
        ForEach(values, id: \.id) { server in
          NativeMarketRow(symbol: "server.rack", title: server.id, detail: detail(server),
                          meta: server.managed ? sessionText("settings_managed") : "") {
            NativeMarketPill(text: sessionText(server.connected ? "settings_connected" :
                                              server.enabled ? "settings_disconnected" : "settings_disabled"),
                             color: server.connected ? .green : .secondary)
            if !server.managed {
              Button(sessionText("settings_remove"), role: .destructive) { removing = server }
                .accessibilityLabel(sessionText("settings_remove") + " · " + server.id)
            }
          }
        }
      }
      if let error { NativeMarketFailure(message: error) }
    } footer: {
      if let adding {
        Button(sessionText("session_cancel")) { reset() }
        Button(sessionText("settings_connect_server")) { Task { await add(adding) } }
          .buttonStyle(.borderedProminent)
          .disabled(servers.value == nil || servers.loading)
      } else {
        Button(sessionText("computer_refresh")) { Task { await reload() } }.disabled(servers.loading)
        Button(sessionText("settings_add_stdio")) { reset(); adding = .stdio }.disabled(servers.value == nil || servers.loading)
        Button(sessionText("settings_add_https")) { reset(); adding = .streamableHttp }
          .disabled(servers.value == nil || servers.loading)
      }
    }
    .onDisappear { token = "" }
    .task { await reload() }
    .confirmationDialog(sessionText("settings_confirm_mcp", ["name": removing?.id ?? ""]),
                        isPresented: Binding(get: { removing != nil }, set: { if !$0 { removing = nil } }),
                        titleVisibility: .visible, presenting: removing) { server in
      Button(sessionText("settings_remove"), role: .destructive) { Task { await delete(server) } }
    }
  }

  private var title: String {
    guard let adding else { return sessionText("settings_tools") }
    return sessionText(adding == .stdio ? "settings_add_stdio" : "settings_add_https")
  }

  private func detail(_ server: McpServerStatus) -> String {
    var labels = [server.transport.rawValue, sessionText("settings_tool_count", ["n": String(server.toolCount)]),
                  nativeMarketSensitivity(server.sensitivityCeiling)]
    if server.hasBearerToken == true || server.vaultSecretRef != nil || server.envSecretRefs?.isEmpty == false {
      labels.append(sessionText("settings_credentials_set"))
    }
    if server.requiresApproval { labels.append(sessionText("mac_settings_requiresApproval")) }
    if let command = server.command { labels.append(command) }
    if let host = server.url.flatMap(URL.init(string:))?.host { labels.append(host) }
    return labels.joined(separator: " · ")
  }

  @ViewBuilder private func editor(_ kind: Transport) -> some View {
    TextField(sessionText("settings_server_id"), text: $serverId).disableAutocorrection(true)
    if kind == .stdio {
      TextField(sessionText("settings_command"), text: $command).disableAutocorrection(true)
      TextField(sessionText("settings_arguments"), text: $arguments, axis: .vertical)
        .lineLimit(3...6).disableAutocorrection(true)
      Text(sessionText("settings_stdio_note")).font(.callout).foregroundStyle(.secondary)
    } else {
      TextField(sessionText("settings_endpoint"), text: $endpoint).disableAutocorrection(true)
      SecureField(sessionText("mac_settings_bearer"), text: $token)
      Text(sessionText("settings_https_note")).font(.callout).foregroundStyle(.secondary)
    }
    Picker(sessionText("mac_settings_sensitivity"), selection: $sensitivity) {
      ForEach(ApiSensitivity.wireValues.map(\.0), id: \.self) { option in
        Text(nativeMarketSensitivity(option)).tag(option)
      }
    }
    Toggle(sessionText("mac_settings_requiresApproval"), isOn: $approval)
  }

  private func reset() {
    adding = nil
    serverId = ""
    command = ""
    arguments = ""
    endpoint = ""
    token = ""
    sensitivity = .normal
    approval = true
    error = nil
  }

  private func add(_ kind: Transport) async {
    guard !busy, let current = servers.value, adding == kind else { return }
    let id = serverId.trimmingCharacters(in: .whitespacesAndNewlines)
    let reserved = ["__proto__", "constructor", "toString", "valueOf", "toLocaleString", "hasOwnProperty",
                    "isPrototypeOf", "propertyIsEnumerable", "__defineGetter__", "__defineSetter__", "__lookupGetter__", "__lookupSetter__"]
    guard id.wholeMatch(of: #/[a-zA-Z0-9_-]{1,120}/#) != nil && !reserved.contains(id) else {
      error = sessionText("settings_bad_server_id")
      return
    }
    guard !current.contains(where: { $0.id == id }) else {
      error = sessionText("settings_duplicate_server")
      return
    }
    var body = McpServerUpsertRequest(id: id, transport: kind, sensitivityCeiling: sensitivity,
                                      requiresApproval: approval, connect: true)
    if kind == .stdio {
      let path = command.trimmingCharacters(in: .whitespacesAndNewlines)
      guard !path.isEmpty else { error = sessionText("settings_command_required"); return }
      body.command = path
      body.args = arguments.split(whereSeparator: \.isNewline).map(String.init)
    } else {
      guard let url = URLComponents(string: endpoint.trimmingCharacters(in: .whitespacesAndNewlines)),
            url.scheme?.lowercased() == "https", url.host?.isEmpty == false,
            url.user == nil, url.password == nil, url.query == nil, url.fragment == nil,
            let absolute = url.url?.absoluteString else { error = sessionText("settings_https_note"); return }
      body.url = absolute
      if !token.isEmpty { body.bearerToken = token }
    }
    token = ""
    await change {
      let latest = try await scope.client.send(CoreAPI.listMcpServers())
      try scope.check(writing: true)
      guard !latest.servers.contains(where: { $0.id == id }) else { throw CoreError.badStatus(409) }
      let result = try await scope.client.send(CoreAPI.upsertMcpServer(body), timeout: 60)
      switch result.server {
      case .stdio(let server) where server.id == id && kind == .stdio: break
      case .streamableHttp(let server) where server.id == id && kind == .streamableHttp: break
      default: throw CoreError.badResponse
      }
    }
  }

  private func delete(_ server: McpServerStatus) async {
    guard !busy, !server.managed else { return }
    await change {
      let latest = try await scope.client.send(CoreAPI.listMcpServers())
      try scope.check(writing: true)
      guard latest.servers.contains(server) else { throw CoreError.identityChanged }
      let result = try await scope.client.send(CoreAPI.deleteMcpServer(serverId: server.id))
      guard result.deleted && result.id == server.id else { throw CoreError.badResponse }
    }
  }

  private func change(_ perform: () async throws -> Void) async {
    busy = true
    error = nil
    defer { busy = false }
    do {
      try scope.check(writing: true)
      try await perform()
      try scope.check()
      reset()
    } catch CoreError.badStatus(409) where adding != nil {
      error = sessionText("settings_duplicate_server")
    } catch {
      self.error = scope.failure(error, "settings_server_failed")
    }
    await reload()
  }
}
