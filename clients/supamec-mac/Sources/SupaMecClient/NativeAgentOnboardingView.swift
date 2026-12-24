import Foundation
import SupaMecAPI
import SwiftUI

/// 1-Step Zero-Terminal API-Key Paste & Test Card (auto-binding both `thinking` & `reading`),
/// Registry Mirror & Network Proxy settings, and Live Usage & Cost Meter (`A6–A9`).
@MainActor
struct NativeQuickApiConnectCard: View {
  let scope: NativeMarketScope
  let directory: NativeModelDirectory
  let onConnected: () -> Void

  @AppStorage("supamec.onboard.npmMirror") private var npmMirror = ""
  @AppStorage("supamec.onboard.httpsProxy") private var httpsProxy = ""

  @State private var presetID = ""
  @State private var apiKey = ""
  @State private var customURL = ""
  @State private var customWire = "chat"
  @State private var customModel = ""
  @State private var mirrorEdited = false
  @State private var proxyEdited = false
  @State private var showMirrorOptions = false
  @State private var busy = false
  @State private var elapsedSeconds = 0
  @State private var statusText: String?
  @State private var errorText: String?

  private var selectedPreset: ConnectionCatalogResponse.Preset? {
    directory.presets.first { $0.id == presetID }
  }

  private var isCustomEndpoint: Bool {
    presetID == "custom" || selectedPreset == nil ||
      (selectedPreset?.endpoints.contains { $0.baseUrl.contains("{") } ?? false)
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 12) {
      VStack(alignment: .leading, spacing: 3) {
        Text(sessionText("onboard_quick_title")).font(.headline)
        Text(sessionText("onboard_quick_note")).font(.caption).foregroundStyle(.secondary)
      }

      HStack(alignment: .top, spacing: 12) {
        VStack(alignment: .leading, spacing: 4) {
          Text(sessionText("onboard_provider")).font(.caption.weight(.semibold))
          Picker(sessionText("onboard_provider"), selection: $presetID) {
            ForEach(directory.presets, id: \.id) { preset in
              Text(verbatim: preset.name).tag(preset.id)
            }
            Text(sessionText("connect_custom")).tag("custom")
          }
          .labelsHidden()
        }
        .frame(minWidth: 180)

        VStack(alignment: .leading, spacing: 4) {
          Text(sessionText("onboard_api_key")).font(.caption.weight(.semibold))
          SecureField(sessionText("onboard_api_key_ph"), text: $apiKey)
            .textFieldStyle(.roundedBorder)
            .accessibilityIdentifier("settings.quickConnect.key")
        }
        .frame(maxWidth: .infinity)
      }

      if isCustomEndpoint {
        HStack(spacing: 12) {
          VStack(alignment: .leading, spacing: 4) {
            Text(sessionText("connect_endpoint")).font(.caption.weight(.semibold))
            TextField("https://api.example.com/v1", text: $customURL)
              .textFieldStyle(.roundedBorder)
          }
          VStack(alignment: .leading, spacing: 4) {
            Text(sessionText("connect_protocol")).font(.caption.weight(.semibold))
            Picker(sessionText("connect_protocol"), selection: $customWire) {
              Text(sessionText("connect_proto_chat")).tag("chat")
              Text(sessionText("connect_proto_responses")).tag("responses")
              Text(sessionText("connect_proto_anthropic")).tag("anthropic")
            }
            .labelsHidden()
          }
          .frame(width: 190)
        }
      }

      VStack(alignment: .leading, spacing: 4) {
        Text(sessionText("onboard_model_opt")).font(.caption.weight(.semibold))
        TextField("deepseek-chat / qwen-max / claude-sonnet-4-5", text: $customModel)
          .textFieldStyle(.roundedBorder)
      }

      DisclosureGroup(sessionText("onboard_mirror_title"), isExpanded: $showMirrorOptions) {
        HStack(spacing: 10) {
          VStack(alignment: .leading, spacing: 4) {
            Text(sessionText("onboard_npm_mirror")).font(.caption)
            TextField(sessionText("onboard_npm_mirror_ph"), text: Binding(
              get: { npmMirror },
              set: { npmMirror = $0; mirrorEdited = true }
            ))
            .textFieldStyle(.roundedBorder)
          }
          VStack(alignment: .leading, spacing: 4) {
            Text(sessionText("onboard_proxy_url")).font(.caption)
            TextField(sessionText("onboard_proxy_ph"), text: Binding(
              get: { httpsProxy },
              set: { httpsProxy = $0; proxyEdited = true }
            ))
            .textFieldStyle(.roundedBorder)
          }
        }
        .padding(.top, 6)
      }
      .font(.caption.weight(.semibold))

      if let errorText {
        NativeMarketFailure(message: errorText)
      } else if let statusText {
        Label(statusText, systemImage: "checkmark.circle.fill")
          .font(.callout)
          .foregroundStyle(.green)
      }

      HStack {
        if busy {
          ProgressView().controlSize(.small)
          Text(verbatim: elapsedSeconds > 0
               ? sessionText("onboard_installing", ["name": "Pi", "sec": String(elapsedSeconds)])
               : sessionText("onboard_connecting"))
            .font(.caption)
            .foregroundStyle(.secondary)
        }
        Spacer()
        Button(sessionText("onboard_test_connect")) {
          Task { await testAndConnect() }
        }
        .buttonStyle(.borderedProminent)
        .disabled(busy || apiKey.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ||
                  (isCustomEndpoint && customURL.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty))
        .accessibilityIdentifier("settings.quickConnect.submit")
      }
    }
    .padding(14)
    .background(Theme.surface, in: RoundedRectangle(cornerRadius: 14))
    .overlay(RoundedRectangle(cornerRadius: 14).stroke(Theme.ink, lineWidth: 1.3))
    .onAppear {
      if presetID.isEmpty {
        presetID = directory.presets.first(where: { $0.id == "deepseek" })?.id
          ?? directory.presets.first?.id ?? "custom"
      }
    }
    .task {
      await hydrateServerNetworkIfUntouched()
    }
  }

  private func hydrateServerNetworkIfUntouched() async {
    guard !mirrorEdited && !proxyEdited else { return }
    guard let routing = try? await scope.client.send(
      CoreRequest<JSONValue>(method: .get, path: ["api", "models", "connections", "routing"])
    ) else { return }
    guard !mirrorEdited && !proxyEdited else { return }
    if let serverMirror = routing["network"]?["npmRegistry"]?.stringValue {
      npmMirror = serverMirror
    }
    if let serverProxy = routing["network"]?["proxyUrl"]?.stringValue {
      httpsProxy = serverProxy
    }
  }

  private func testAndConnect() async {
    // Snapshot provider, endpoint, protocol, model, and network settings alongside secret BEFORE awaiting Pi install!
    let secret = apiKey.trimmingCharacters(in: .whitespacesAndNewlines)
    let snapIsCustom = isCustomEndpoint
    let snapCustomURL = customURL.trimmingCharacters(in: .whitespacesAndNewlines)
    let snapCustomWire = customWire
    let snapPreset = selectedPreset
    let snapModel = customModel.trimmingCharacters(in: .whitespacesAndNewlines)
    let snapMirror = npmMirror
    let snapProxy = httpsProxy
    let snapMirrorEdited = mirrorEdited
    let snapProxyEdited = proxyEdited
    apiKey = ""
    guard !secret.isEmpty, !busy else { return }

    let endpointURL: String
    let wire: String
    let providerName: String
    if snapIsCustom {
      endpointURL = snapCustomURL
      wire = snapCustomWire
      providerName = URL(string: endpointURL)?.host ?? "Custom"
    } else if let preset = snapPreset, let ep = preset.endpoints.first {
      endpointURL = ep.baseUrl
      wire = ep.wireApi.rawValue
      providerName = preset.name
    } else {
      errorText = CoreError.badResponse.localizedDescription
      return
    }

    busy = true
    errorText = nil
    statusText = nil
    elapsedSeconds = 0
    defer { busy = false; elapsedSeconds = 0 }

    do {
      try scope.check(writing: true)
      if snapMirrorEdited || snapProxyEdited || !snapMirror.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ||
          !snapProxy.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
        try await NativeModelNetworkConfig.syncIfConfigured(
          scope: scope,
          npmMirror: snapMirror,
          httpsProxy: snapProxy,
          mirrorEdited: snapMirrorEdited,
          proxyEdited: snapProxyEdited
        )
        mirrorEdited = false
        proxyEdited = false
      }

      if let pi = directory.programs.first(where: { $0.id == "pi" }),
         [.notInstalled, .adapterMissing, .tooOld].contains(pi.state) {
        try await installProgram(id: "pi")
      }

      var connectPayload: [String: JSONValue] = [
        "name": .string(providerName),
        "baseUrl": .string(endpointURL),
        "wireApi": .string(wire),
        "secret": .string(secret),
      ]
      if !snapModel.isEmpty { connectPayload["model"] = .string(snapModel) }

      let connected = try await scope.connection(
        CoreRequest<JSONValue>(method: .post, path: ["api", "models", "connections", "connect"], body: JSONValue.object(connectPayload)),
        timeout: 90
      )
      let connectedProviderId = connected["provider"]?["id"]?.stringValue ?? connected["selected"]?["id"]?.stringValue

      // Verify newly connected provider ID is bound on BOTH Chief thinking AND background reading (`A8`).
      var latest = try await scope.connection(CoreAPI.listConnections())
      var thinkingSource = latest.source(.thinking)
      if let connectedProviderId, !connectedProviderId.isEmpty {
        if thinkingSource?.kind != .provider || thinkingSource?.id != connectedProviderId {
          if let providerEntry = latest.providers.first(where: { $0.id == connectedProviderId }) {
            let modelToBind = !snapModel.isEmpty ? snapModel : (providerEntry.defaultModel ?? providerEntry.models.first ?? "")
            let target = AssignConnectionBody.Selected(kind: .provider, id: connectedProviderId, model: .string(modelToBind))
            latest = try await scope.connection(CoreAPI.assignConnection(
              AssignConnectionBody(purpose: .thinking, selected: target, subscriptionAcknowledged: true)
            ))
            thinkingSource = latest.source(.thinking)
          }
        }
      }
      guard let verifiedThinking = thinkingSource,
            verifiedThinking.kind == .provider,
            (connectedProviderId == nil || verifiedThinking.id == connectedProviderId) else {
        throw CoreError.badResponse
      }

      if latest.source(.reading) == nil {
        let bindReading = AssignConnectionBody(purpose: .reading, selected: verifiedThinking.selected, subscriptionAcknowledged: true)
        if let updated = try? await scope.connection(CoreAPI.assignConnection(bindReading)) {
          latest = updated
        }
      }

      let readingSource = latest.source(.reading)
      let boundBoth = readingSource?.kind == .provider && readingSource?.id == verifiedThinking.id
      statusText = sessionText(boundBoth ? "onboard_connected_both" : "onboard_connected_thinking_only")
      onConnected()
    } catch {
      errorText = scope.failure(error, "connect_failed")
    }
  }

  private func installProgram(id: String) async throws {
    let timer = Task { @MainActor in
      while !Task.isCancelled {
        try? await Task.sleep(for: .seconds(1))
        if !Task.isCancelled { elapsedSeconds += 1 }
      }
    }
    defer { timer.cancel() }

    _ = try await scope.connection(
      CoreRequest<JSONValue>(method: .post, path: ["api", "runtimes", "programs", "install"], body: JSONValue.object(["id": .string(id)])),
      timeout: 300
    )
  }
}

enum NativeModelNetworkConfig {
  @MainActor
  static func syncIfConfigured(
    scope: NativeMarketScope,
    npmMirror: String,
    httpsProxy: String,
    mirrorEdited: Bool = false,
    proxyEdited: Bool = false
  ) async throws {
    let mirror = npmMirror.trimmingCharacters(in: .whitespacesAndNewlines)
    let proxy = httpsProxy.trimmingCharacters(in: .whitespacesAndNewlines)
    guard mirrorEdited || proxyEdited || !mirror.isEmpty || !proxy.isEmpty else { return }

    // Never swallow /routing read errors or overwrite untouched fields to null after a failed read!
    let routing = try await scope.client.send(
      CoreRequest<JSONValue>(method: .get, path: ["api", "models", "connections", "routing"])
    )
    let existingNet = routing["network"]

    let resolvedRegistry: JSONValue
    if mirrorEdited {
      resolvedRegistry = mirror.isEmpty ? .null : .string(mirror)
    } else if !mirror.isEmpty {
      resolvedRegistry = .string(mirror)
    } else {
      resolvedRegistry = existingNet?["npmRegistry"] ?? .null
    }

    let resolvedProxy: JSONValue
    if proxyEdited {
      resolvedProxy = proxy.isEmpty ? .null : .string(proxy)
    } else if !proxy.isEmpty {
      resolvedProxy = .string(proxy)
    } else {
      resolvedProxy = existingNet?["proxyUrl"] ?? .null
    }

    let netBody: JSONValue = .object([
      "npmRegistry": resolvedRegistry,
      "proxyUrl": resolvedProxy,
    ])
    _ = try await scope.connection(
      CoreRequest<JSONValue>(method: .put, path: ["api", "models", "connections", "network"], body: netBody)
    )
  }
}

@MainActor
struct NativeLiveUsageMeterSection: View {
  let scope: NativeMarketScope
  @State private var tokensToday = 0
  @State private var costUsd = "0.0000"
  @State private var eventsUsed = 0
  @State private var eventsLimitLabel = sessionText("onboard_no_ceiling")
  @State private var usageError: String?

  var body: some View {
    VStack(alignment: .leading, spacing: 8) {
      NativeMarketHeading(title: "onboard_usage_meter")
      if let usageError {
        NativeMarketFailure(message: usageError)
      } else {
        NativeMarketRow(
          symbol: "chart.bar.xaxis",
          title: sessionText("onboard_usage_meter"),
          badge: NativeMarketPill(text: sessionText("onboard_live_badge"), color: .green),
          detail: sessionText("onboard_usage_summary", [
            "tokens": String(tokensToday),
            "cost": costUsd,
            "used": String(eventsUsed),
            "limit": eventsLimitLabel,
          ]),
          meta: sessionText("onboard_sub_priority_note")
        ) { EmptyView() }
      }
    }
    .task { await load() }
  }

  static func extractReadingQuota(from limits: GetReadingLimitsResponse) -> (used: Int, limitLabel: String) {
    let poolFiltered: [GetReadingLimitsResponse.CurrentItem] = {
      if let activePool = limits.pool, !activePool.isEmpty {
        let matched = limits.current.filter { $0.pool == activePool }
        if !matched.isEmpty { return matched }
      }
      return limits.current
    }()
    let activeItem = poolFiltered.first(where: { $0.lane == .live }) ?? poolFiltered.first
    if let item = activeItem {
      let used = max(0, Int(item.used.rounded()))
      let ceilingVal: Double? = {
        if let c = item.ceiling, c > 0 { return c }
        switch item.unit {
        case .calls:
          if let est = limits.settings.estimatedCalls, est > 0 { return Double(est) }
        case .tokens:
          if let tok = limits.settings.dailyTokens, tok > 0 { return Double(tok) }
        default:
          break
        }
        return nil
      }()
      let label = ceilingVal.map { String(Int($0)) } ?? sessionText("onboard_no_ceiling")
      return (used, label)
    }
    if let fallbackCeiling = limits.settings.estimatedCalls ?? limits.settings.dailyTokens, fallbackCeiling > 0 {
      return (0, String(fallbackCeiling))
    }
    return (0, sessionText("onboard_no_ceiling"))
  }

  private func load() async {
    let usage: JSONValue
    do {
      usage = try await scope.client.send(CoreRequest<JSONValue>(method: .get, path: ["api", "models", "usage"]))
    } catch {
      usageError = sessionText("onboard_usage_failed")
      return
    }

    let totals = usage["totals"]
    var sumTokens = 0
    if case .number(let inp) = totals?["input"] { sumTokens += Int(inp) }
    if case .number(let out) = totals?["output"] { sumTokens += Int(out) }
    if sumTokens == 0, case .number(let legacy) = usage["totalTokens"] {
      sumTokens = Int(legacy)
    }
    tokensToday = max(0, sumTokens)

    if case .number(let c) = totals?["costUsd"] ?? usage["costUsd"] {
      costUsd = String(format: "%.4f", c)
    } else {
      costUsd = "0.0000"
    }

    do {
      let limits = try await scope.client.send(CoreAPI.getReadingLimits())
      let extracted = Self.extractReadingQuota(from: limits)
      eventsUsed = extracted.used
      eventsLimitLabel = extracted.limitLabel
      usageError = nil
    } catch {
      usageError = sessionText("onboard_usage_failed")
    }
  }
}
