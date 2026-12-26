import Foundation
import SupaMecAPI
import SwiftUI

/// 3-Step "Add MCP Server as Source" Wizard (`F2`, `F6`, `F7`, `B6`):
/// 1. Connect local `stdio` (Seatbelt) or `streamable_http` MCP server & inspect read-only tools.
/// 2. Choose read-only tool, JSON item mapping (`id`, `status`, `ref`, `title`, `body`), surface, `trusted` & `localOnly`.
/// 3. Run real sample dry-run verification + upfront Initial Recent History Read Budget approval (`B6`), then register.
@MainActor
struct NativeMcpSourceWizardSheet: View {
  private enum WizardValidationError: Error {
    case invalidSourceId
    case invalidArgsJson
    case schemaInvalid
  }

  let scope: NativeMarketScope
  let onFinished: () -> Void

  @State private var step = 1
  @State private var sourceID = ""
  @State private var displayName = ""
  @State private var transport = "stdio"
  @State private var command = ""
  @State private var argsText = ""
  @State private var envSecretsText = ""
  @State private var endpointURL = ""
  @State private var bearerToken = ""

  @State private var discoveredTools: [String] = []
  @State private var toolName = ""
  @State private var staticArgsJSON = "{}"
  @State private var itemsArrayPath = "items"
  @State private var idField = "id"
  @State private var statusField = "status"
  @State private var refField = "url"
  @State private var titleField = "title"
  @State private var bodyField = "body"
  @State private var surface = "builtin:table"
  @State private var trusted = false
  @State private var localOnly = false

  struct HistoryBudgetMetrics: Equatable {
    let lookbackDays: Int
    let boundedItems: Int
    let estimatedTotalItems: Int
    let estimatedEventCost: Int
    let remainingHistoryBudget: Int?
    let percentOfHistoryBudget: Int?
    let exceedsBudget: Bool
  }

  @State private var sampleCount = 0
  @State private var sampleIDs: [String] = []
  @State private var deferredAuthVerification = false
  @State private var budgetPreview: HistoryBudgetMetrics?
  @State private var budgetLoadFailed = false
  @State private var historyConsent = false
  @State private var busy = false
  @State private var infoNote: String?
  @State private var errorText: String?

  private var configFingerprint: String {
    [
      sourceID, displayName, transport, command, argsText, envSecretsText, endpointURL, bearerToken,
      toolName, staticArgsJSON, itemsArrayPath, idField, statusField, refField, titleField, bodyField,
      surface, String(trusted), String(localOnly),
    ].joined(separator: "\u{1F}")
  }

  /// Only surfaces supported by `.connection` sessions in `NativeSessionDesk` (`builtin:table`, `builtin:board`, `builtin:review`).
  private static let connectionSurfaces = [
    ("builtin:table", "btable_view_table"),
    ("builtin:board", "btable_view_board"),
    ("builtin:review", "settings_pack_action_review"),
  ]

  var body: some View {
    NativeMarketSheet(title: sessionText("mcpsrc_wizard_title"), busy: busy, close: onFinished) {
      NativeMarketPill(text: sessionText("mcpsrc_step\(step)"), color: Theme.agent)

      if step == 1 {
        stepOneFields
      } else if step == 2 {
        stepTwoFields
      } else {
        stepThreeFields
      }

      if let infoNote {
        Text(verbatim: infoNote)
          .font(.caption)
          .foregroundStyle(.secondary)
      }

      if let errorText {
        NativeMarketFailure(message: errorText)
      }
    } footer: {
      if step > 1 {
        Button(sessionText("connect_back")) {
          errorText = nil
          historyConsent = false
          step -= 1
        }
        .disabled(busy)
      }
      Button(primaryButtonLabel) {
        Task { await advance() }
      }
      .buttonStyle(.borderedProminent)
      .disabled(busy || !stepValid)
      .accessibilityIdentifier("settings.mcpSource.next")
    }
    .onChange(of: configFingerprint) { _ in
      historyConsent = false
    }
    .onChange(of: budgetPreview) { _ in
      historyConsent = false
    }
  }

  private var primaryButtonLabel: String {
    sessionText(step == 1 ? "mcpsrc_inspect_tools" : step == 2 ? "mcpsrc_dry_run" : "mcpsrc_enable_btn")
  }

  private var stepValid: Bool {
    if step == 1 {
      let baseOK = !sourceID.trimmingCharacters(in: .whitespaces).isEmpty &&
        !displayName.trimmingCharacters(in: .whitespaces).isEmpty
      if transport == "stdio" {
        return baseOK && !command.trimmingCharacters(in: .whitespaces).isEmpty
      }
      return baseOK && !endpointURL.trimmingCharacters(in: .whitespaces).isEmpty
    }
    if step == 2 {
      return !toolName.trimmingCharacters(in: .whitespaces).isEmpty &&
        !idField.trimmingCharacters(in: .whitespaces).isEmpty &&
        !statusField.trimmingCharacters(in: .whitespaces).isEmpty &&
        !refField.trimmingCharacters(in: .whitespaces).isEmpty
    }
    // Step 3 allows explicit approval OR explicit decline (`decision: "declined"`).
    return true
  }

  @ViewBuilder private var stepOneFields: some View {
    HStack(spacing: 12) {
      VStack(alignment: .leading, spacing: 4) {
        Text(sessionText("mcpsrc_id_label")).font(.caption.weight(.semibold))
        TextField("mcp.linear", text: $sourceID)
      }
      VStack(alignment: .leading, spacing: 4) {
        Text(sessionText("mcpsrc_name_label")).font(.caption.weight(.semibold))
        TextField("Linear Issues", text: $displayName)
      }
    }
    Picker(sessionText("mcpsrc_transport"), selection: $transport) {
      Text(sessionText("mcpsrc_stdio")).tag("stdio")
      Text(sessionText("mcpsrc_http")).tag("streamable_http")
    }
    if transport == "stdio" {
      VStack(alignment: .leading, spacing: 4) {
        Text(sessionText("mcpsrc_cmd_label")).font(.caption.weight(.semibold))
        TextField("npx", text: $command)
      }
      VStack(alignment: .leading, spacing: 4) {
        Text(sessionText("mcpsrc_args_label")).font(.caption.weight(.semibold))
        TextField("-y\n@modelcontextprotocol/server-github", text: $argsText, axis: .vertical).lineLimit(2...4)
      }
      VStack(alignment: .leading, spacing: 4) {
        Text(sessionText("mcpsrc_env_secret")).font(.caption.weight(.semibold))
        TextField("LINEAR_API_KEY=...", text: $envSecretsText, axis: .vertical).lineLimit(2...3)
      }
    } else {
      VStack(alignment: .leading, spacing: 4) {
        Text(sessionText("mcpsrc_url_label")).font(.caption.weight(.semibold))
        TextField("https://mcp.example.com/mcp", text: $endpointURL)
      }
      VStack(alignment: .leading, spacing: 4) {
        Text(sessionText("mcpsrc_bearer_secret")).font(.caption.weight(.semibold))
        SecureField("…", text: $bearerToken)
      }
    }
  }

  @ViewBuilder private var stepTwoFields: some View {
    if !discoveredTools.isEmpty {
      Picker(sessionText("mcpsrc_tool_label"), selection: $toolName) {
        ForEach(discoveredTools, id: \.self) { name in Text(verbatim: name).tag(name) }
      }
    } else {
      VStack(alignment: .leading, spacing: 4) {
        Text(sessionText("mcpsrc_tool_label")).font(.caption.weight(.semibold))
        TextField("list_issues", text: $toolName)
      }
    }
    HStack(spacing: 10) {
      VStack(alignment: .leading, spacing: 4) {
        Text(sessionText("mcpsrc_tool_args")).font(.caption.weight(.semibold))
        TextField("{}", text: $staticArgsJSON)
      }
      VStack(alignment: .leading, spacing: 4) {
        Text(sessionText("mcpsrc_items_path")).font(.caption.weight(.semibold))
        TextField("items", text: $itemsArrayPath)
      }
    }
    HStack(spacing: 8) {
      VStack(alignment: .leading, spacing: 4) {
        Text(sessionText("mcpsrc_map_id")).font(.caption.weight(.semibold))
        TextField("id", text: $idField)
      }
      VStack(alignment: .leading, spacing: 4) {
        Text(sessionText("mcpsrc_map_status")).font(.caption.weight(.semibold))
        TextField("status", text: $statusField)
      }
      VStack(alignment: .leading, spacing: 4) {
        Text(sessionText("mcpsrc_map_ref")).font(.caption.weight(.semibold))
        TextField("url", text: $refField)
      }
    }
    HStack(spacing: 8) {
      VStack(alignment: .leading, spacing: 4) {
        Text(sessionText("mcpsrc_map_title")).font(.caption.weight(.semibold))
        TextField("title", text: $titleField)
      }
      VStack(alignment: .leading, spacing: 4) {
        Text(sessionText("mcpsrc_map_body")).font(.caption.weight(.semibold))
        TextField("body", text: $bodyField)
      }
    }
    Picker(sessionText("mcpsrc_surface_label"), selection: $surface) {
      ForEach(Self.connectionSurfaces, id: \.0) { item in
        Text(verbatim: "\(sessionText(item.1)) (\(item.0))").tag(item.0)
      }
    }
    Toggle(sessionText("source_trust_toggle"), isOn: $trusted)
    Text(sessionText("source_trust_note")).font(.caption).foregroundStyle(.secondary)
    Toggle(sessionText("source_local_only_toggle"), isOn: $localOnly)
    Text(sessionText("source_local_only_note")).font(.caption).foregroundStyle(.secondary)
  }

  @ViewBuilder private var stepThreeFields: some View {
    VStack(alignment: .leading, spacing: 6) {
      if deferredAuthVerification {
        Text(sessionText("mcpsrc_auth_defer_note"))
          .font(.callout.weight(.semibold))
          .foregroundStyle(Theme.agent)
      } else {
        Text(sessionText("mcpsrc_dry_run_ok", ["n": String(sampleCount)])).font(.headline).foregroundStyle(.green)
        if !sampleIDs.isEmpty {
          Text(verbatim: sampleIDs.prefix(5).joined(separator: ", "))
            .font(.system(.caption, design: .monospaced))
            .foregroundStyle(.secondary)
        }
      }
    }
    .nativeMarketCard()

    VStack(alignment: .leading, spacing: 8) {
      Text(sessionText("source_history_budget_title")).font(.headline)
      if let budget = budgetPreview, !budgetLoadFailed {
        let canApproveHistory = !budget.exceedsBudget
        Text(sessionText("source_history_budget_desc", [
          "days": String(budget.lookbackDays),
          "items": String(budget.boundedItems),
          "cost": String(budget.estimatedEventCost),
        ]))
        .font(.callout)
        .foregroundStyle(.secondary)
        let metricParts: [String] = [
          "total=\(budget.estimatedTotalItems)",
          budget.percentOfHistoryBudget.map { "\($0)% of budget" },
          budget.remainingHistoryBudget.map { "remaining=\($0)" },
          budget.exceedsBudget ? "exceedsBudget=true" : nil,
        ].compactMap { $0 }
        Text(verbatim: metricParts.joined(separator: " · "))
          .font(.system(.caption, design: .monospaced))
          .foregroundStyle(budget.exceedsBudget ? .orange : .secondary)
        Toggle(sessionText("source_history_budget_ack"), isOn: $historyConsent)
          .disabled(!canApproveHistory)
          .accessibilityIdentifier("settings.mcpSource.historyConsent")
      } else {
        NativeMarketFailure(message: sessionText("source_budget_unavailable"))
        Toggle(sessionText("source_history_budget_ack"), isOn: .constant(false))
          .disabled(true)
          .accessibilityIdentifier("settings.mcpSource.historyConsent")
      }
      if !historyConsent {
        Text(sessionText("source_history_decline_opt"))
          .font(.caption)
          .foregroundStyle(.secondary)
      }
    }
    .nativeMarketCard()
  }

  private var normalizedSourceID: String {
    let raw = sourceID.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    return raw.contains(".") ? raw : "mcp." + raw
  }

  private static func isValidSourceID(_ sid: String) -> Bool {
    guard sid.count >= 2, sid.count <= 64 else { return false }
    return sid.range(of: #"^[a-z][a-z0-9._-]{1,63}$"#, options: .regularExpression) != nil
  }

  private func parseRawSecrets() -> [String: String] {
    var rawSecrets: [String: String] = [:]
    if transport == "stdio" {
      for line in envSecretsText.split(whereSeparator: \.isNewline) {
        let parts = line.split(separator: "=", maxSplits: 1)
        if parts.count == 2 {
          let k = String(parts[0]).trimmingCharacters(in: .whitespaces)
          let v = String(parts[1]).trimmingCharacters(in: .whitespaces)
          if !k.isEmpty, !v.isEmpty { rawSecrets[k] = v }
        }
      }
    } else {
      let tok = bearerToken.trimmingCharacters(in: .whitespacesAndNewlines)
      if !tok.isEmpty { rawSecrets["bearerToken"] = tok }
    }
    return rawSecrets
  }

  private func parseStaticArguments() throws -> JSONValue {
    let trimmed = staticArgsJSON.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else { return .object([:]) }
    guard let decoded = try? CoreJSON.decode(JSONValue.self, from: Data(trimmed.utf8)),
          case .object = decoded else {
      throw WizardValidationError.invalidArgsJson
    }
    return decoded
  }

  private func buildSpecs(includeVaultKeys: Bool) throws -> (
    endpoint: JSONValue,
    allowedDomains: [JSONValue],
    declaration: JSONValue,
    mapping: JSONValue,
    secrets: [String: JSONValue],
    hasSecrets: Bool
  ) {
    let sid = normalizedSourceID
    guard Self.isValidSourceID(sid) else { throw WizardValidationError.invalidSourceId }
    let parsedArgs = try parseStaticArguments()
    let serverID = sid.replacingOccurrences(of: ".", with: "-")
    let rawSecrets = parseRawSecrets()

    var scopedSecrets: [String: JSONValue] = [:]
    for (k, v) in rawSecrets {
      scopedSecrets["source/\(sid)/\(k)"] = .string(v)
    }

    var allowedDomains: [JSONValue] = []
    if transport != "stdio", let host = URL(string: endpointURL.trimmingCharacters(in: .whitespaces))?.host {
      allowedDomains.append(.string(host))
    }

    let endpoint: JSONValue
    if transport == "stdio" {
      let argList = argsText.split(whereSeparator: \.isNewline)
        .map { JSONValue.string($0.trimmingCharacters(in: .whitespaces)) }
      var epObj: [String: JSONValue] = [
        "kind": .string("stdio"),
        "command": .string(command.trimmingCharacters(in: .whitespaces)),
        "args": .array(argList),
      ]
      if includeVaultKeys && !rawSecrets.isEmpty {
        epObj["secretEnvVaultKeys"] = .object(rawSecrets.keys.reduce(into: [:]) { $0[$1] = .string("source/\(sid)/\($1)") })
      }
      endpoint = .object(epObj)
    } else {
      var epObj: [String: JSONValue] = [
        "kind": .string("streamable_http"),
        "url": .string(endpointURL.trimmingCharacters(in: .whitespaces)),
      ]
      if includeVaultKeys && !rawSecrets.isEmpty {
        epObj["secretHeaderVaultKeys"] = .object(["Authorization": .string("source/\(sid)/bearerToken")])
      }
      endpoint = .object(epObj)
    }

    let idPath = idField.trimmingCharacters(in: .whitespaces).isEmpty ? "id" : idField.trimmingCharacters(in: .whitespaces)
    let stPath = statusField.trimmingCharacters(in: .whitespaces).isEmpty ? "status" : statusField.trimmingCharacters(in: .whitespaces)
    let rfPath = refField.trimmingCharacters(in: .whitespaces).isEmpty ? "url" : refField.trimmingCharacters(in: .whitespaces)
    let tiPath = titleField.trimmingCharacters(in: .whitespaces).isEmpty ? "title" : titleField.trimmingCharacters(in: .whitespaces)
    let bdPath = bodyField.trimmingCharacters(in: .whitespaces).isEmpty ? "body" : bodyField.trimmingCharacters(in: .whitespaces)

    let configFields: [JSONValue] = rawSecrets.keys.sorted().map { k in
      .object([
        "key": .string(k),
        "label": .string(k),
        "kind": .string("secret"),
        "required": .bool(false),
        "secret": .bool(true),
      ])
    }

    var declMap: [String: JSONValue] = [
      "id": .string(sid),
      "platform": .string("mcp"),
      "name": .string(displayName.trimmingCharacters(in: .whitespaces)),
      "version": .string("1.0.0"),
      "origin": .string("mcp"),
      "transport": .string("mcp_readonly_tool"),
      "configFields": .array(configFields),
      "itemSchema": .object([
        "idField": .string(idPath),
        "statusField": .string(stPath),
        "refField": .string(rfPath),
        "titleField": .string(tiPath),
        "bodyField": .string(bdPath),
      ]),
      "risk": .object([
        "level": .string("low"),
        "readOnly": .bool(true),
        "allowedDomains": .array(allowedDomains),
        "identityMode": .string(rawSecrets.isEmpty ? "owner" : "api_key"),
        "note": .string("Read-only MCP tool polling source"),
      ]),
      "trusted": .bool(trusted),
      "localOnly": .bool(localOnly),
      "sessionProjection": .object([
        "unit": .string("per-connection"),
        "surface": .string(surface),
        "supportsOutboundReply": .bool(false),
        "supportedActions": .array([]),
      ]),
    ]
    if let budget = budgetPreview, !budgetLoadFailed, budget.lookbackDays >= 1, budget.boundedItems >= 1 {
      declMap["initialHistoryBudget"] = .object([
        "maxLookbackDays": .number(Double(budget.lookbackDays)),
        "maxItems": .number(Double(budget.boundedItems)),
        "estimatedEventQuotaCost": .number(Double(max(0, budget.estimatedEventCost))),
        "requiresExplicitOwnerConsent": .bool(true),
      ])
    }
    let declaration: JSONValue = .object(declMap)

    let mapping: JSONValue = .object([
      "sourceId": .string(sid),
      "serverId": .string(serverID),
      "endpoint": endpoint,
      "toolName": .string(toolName.trimmingCharacters(in: .whitespaces)),
      "readOnlyToolVerified": .bool(true),
      "staticArguments": parsedArgs,
      "itemsArrayPath": .string(itemsArrayPath.trimmingCharacters(in: .whitespaces).isEmpty ? "items" : itemsArrayPath.trimmingCharacters(in: .whitespaces)),
      "itemMapping": .object([
        "id": .object(["path": .string(idPath)]),
        "status": .object([
          "path": .string(stPath),
          "defaultStatus": .string("new"),
        ]),
        "ref": .object(["path": .string(rfPath)]),
        "title": .object(["path": .string(tiPath)]),
        "body": .object(["path": .string(bdPath)]),
      ]),
    ])

    return (endpoint, allowedDomains, declaration, mapping, scopedSecrets, !rawSecrets.isEmpty)
  }

  private func loadHistoryBudgetPreview(sourceId: String, estimatedItems: Int) async {
    historyConsent = false
    let query = [
      URLQueryItem(name: "estimatedItems", value: String(max(1, estimatedItems))),
      URLQueryItem(name: "lookbackDays", value: "14"),
    ]
    guard let preview = try? await scope.client.send(CoreRequest<JSONValue>(
      method: .get, path: ["api", "sources", sourceId, "history-budget"], query: query
    )),
    case .number(let rawDays) = preview["lookbackDays"], rawDays.isFinite,
    case .number(let rawItems) = preview["boundedItems"] ?? preview["estimatedTotalItems"], rawItems.isFinite,
    case .number(let rawCost) = preview["estimatedEventCost"], rawCost.isFinite else {
      budgetPreview = nil
      budgetLoadFailed = true
      return
    }
    let total: Int = {
      if case .number(let n) = preview["estimatedTotalItems"], n.isFinite { return Int(n) }
      return Int(rawItems)
    }()
    let rem: Int? = {
      if case .number(let n) = preview["remainingHistoryBudget"], n.isFinite { return Int(n) }
      return nil
    }()
    let pct: Int? = {
      if case .number(let n) = preview["percentOfHistoryBudget"], n.isFinite { return Int(n) }
      return nil
    }()
    let exceeds: Bool = {
      if case .bool(true) = preview["exceedsBudget"] { return true }
      return false
    }()
    budgetPreview = HistoryBudgetMetrics(
      lookbackDays: Int(rawDays),
      boundedItems: Int(rawItems),
      estimatedTotalItems: total,
      estimatedEventCost: Int(rawCost),
      remainingHistoryBudget: rem,
      percentOfHistoryBudget: pct,
      exceedsBudget: exceeds
    )
    budgetLoadFailed = false
  }

  private func advance() async {
    guard !busy else { return }
    busy = true
    errorText = nil
    infoNote = nil
    defer { busy = false }
    do {
      try scope.check(writing: true)
      if step == 1 {
        let sid = normalizedSourceID
        guard Self.isValidSourceID(sid) else { throw WizardValidationError.invalidSourceId }
        sourceID = sid
        // Never attach `secret*VaultKeys` before Step 3 `register` has written secrets to `SecretVault`.
        let probeSpecs = try buildSpecs(includeVaultKeys: false)
        var discoverBody: [String: JSONValue] = ["sourceId": .string(sid), "endpoint": probeSpecs.endpoint]
        if !probeSpecs.allowedDomains.isEmpty { discoverBody["allowedDomains"] = .array(probeSpecs.allowedDomains) }
        do {
          let res = try await scope.client.send(CoreRequest<JSONValue>(
            method: .post, path: ["api", "sources", "mcp", "discover"], body: JSONValue.object(discoverBody)
          ), timeout: 45)
          if case .array(let arr) = res["tools"] {
            discoveredTools = arr.compactMap { $0.stringValue ?? $0["name"]?.stringValue }
          }
          if toolName.isEmpty {
            toolName = discoveredTools.first ?? ""
          }
        } catch {
          if probeSpecs.hasSecrets {
            discoveredTools = []
            infoNote = sessionText("mcpsrc_auth_defer_note")
          } else {
            throw error
          }
        }
        step = 2
      } else if step == 2 {
        let sid = normalizedSourceID
        let probeSpecs = try buildSpecs(includeVaultKeys: false)
        deferredAuthVerification = false
        if probeSpecs.hasSecrets {
          // Secrets are not in `SecretVault` until Step 3 `register`; defer live authenticated dry-run to `register`.
          deferredAuthVerification = true
          sampleCount = 0
          sampleIDs = []
        } else {
          var dryBody: [String: JSONValue] = ["mapping": probeSpecs.mapping]
          if !probeSpecs.allowedDomains.isEmpty { dryBody["allowedDomains"] = .array(probeSpecs.allowedDomains) }
          let rawVerify = try await scope.client.send(CoreRequest<JSONValue>(
            method: .post, path: ["api", "sources", "mcp", "dry-run"], body: JSONValue.object(dryBody)
          ), timeout: 45)
          let verify = rawVerify["verification"] ?? rawVerify
          if case .bool(false) = verify["schemaValid"] {
            throw WizardValidationError.schemaInvalid
          }
          if case .number(let n) = verify["sampleItemCount"] { sampleCount = Int(n) } else { sampleCount = 0 }
          if case .array(let ids) = verify["sampleItemIds"] { sampleIDs = ids.compactMap(\.stringValue) }
        }
        await loadHistoryBudgetPreview(sourceId: sid, estimatedItems: sampleCount > 0 ? sampleCount : 100)
        step = 3
      } else {
        let sid = normalizedSourceID
        let finalSpecs = try buildSpecs(includeVaultKeys: true)
        var regBody: [String: JSONValue] = [
          "declaration": finalSpecs.declaration,
          "mapping": finalSpecs.mapping,
        ]
        if !finalSpecs.secrets.isEmpty { regBody["secrets"] = .object(finalSpecs.secrets) }
        _ = try await scope.client.send(CoreRequest<JSONValue>(
          method: .post, path: ["api", "sources", "mcp", "register"], body: JSONValue.object(regBody)
        ), timeout: 60)
        if trusted || localOnly {
          _ = try await scope.client.send(CoreRequest<JSONValue>(
            method: .patch,
            path: ["api", "sources", sid, "policy"],
            body: JSONValue.object(["trusted": .bool(trusted), "localOnly": .bool(localOnly)])
          ))
        }
        let approvedHistory = historyConsent && !budgetLoadFailed && budgetPreview != nil && budgetPreview?.exceedsBudget == false
        var consentPayload: [String: JSONValue] = [
          "decision": .string(approvedHistory ? "approved" : "declined"),
        ]
        if approvedHistory, let budget = budgetPreview {
          consentPayload["maxLookbackDays"] = .number(Double(budget.lookbackDays))
          consentPayload["maxItems"] = .number(Double(budget.boundedItems))
        }
        _ = try await scope.client.send(CoreRequest<JSONValue>(
          method: .post,
          path: ["api", "sources", sid, "history-consent"],
          body: JSONValue.object(consentPayload)
        ))
        bearerToken = ""
        envSecretsText = ""
        await scope.context.refresh()
        onFinished()
      }
    } catch WizardValidationError.invalidSourceId {
      errorText = sessionText("mcpsrc_invalid_id")
    } catch WizardValidationError.invalidArgsJson {
      errorText = sessionText("mcpsrc_invalid_args_json")
    } catch WizardValidationError.schemaInvalid {
      errorText = sessionText("mcpsrc_schema_invalid")
    } catch {
      errorText = scope.failure(error, "source_submit_failed")
    }
  }
}
