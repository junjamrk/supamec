import AppKit
import Foundation
import SupaMecAPI
import SwiftUI

extension SourceListing {
  @MainActor var catalogKey: String? {
    switch id {
    case "slack.user": return "slack"
    case "telegram.user": return "telegram"
    case "github.user": return "github"
    case "feishu.cli": return "feishu_cli"
    case "feishu.larkagentx": return "feishu_larkagentx"
    case "dingtalk.dws": return "dingtalk"
    case "wechat.reader": return "wechat_reader"
    case "wechat.pad": return "wechat_pad"
    case "wechat.desktop": return "wechat_desktop"
    case "wecom.reader": return "wecom_reader"
    case "wecom.desktop": return "wecom_desktop"
    default: return nil
    }
  }

  @MainActor var displayName: String { catalogKey.map { sessionText("source_" + $0) } ?? name }
  @MainActor var platformName: String? {
    ["feishu", "slack", "telegram", "github", "dingtalk", "wechat", "wecom"].contains(platform)
      ? sessionText("source_platform_" + platform) : nil
  }
  @MainActor var warning: String { catalogKey.map { sessionText("source_risk_" + $0) } ?? risk.note }
  @MainActor var riskLevel: Risk.Level {
    if id == "wechat.pad" || id == "feishu.larkagentx" { return .high }
    if id == "telegram.user", risk.level == .low { return .medium }
    return risk.level
  }
  @MainActor var riskLabel: String { sessionText("source_risk_" + riskLevel.rawValue) }
  @MainActor var readsMessages: Bool { capabilities.history || capabilities.realtime }
}

struct NativeMarketSourceIntent: Identifiable {
  let source: SourceListing
  let disconnect: Bool
  let initialStep: ConnectorSetupResult.InputRequired?
  /// The answer already given in the sign-in sheet this setup continues from.
  let readHistory: Bool

  init(source: SourceListing, disconnect: Bool, initialStep: ConnectorSetupResult.InputRequired? = nil,
       readHistory: Bool = false) {
    self.source = source
    self.disconnect = disconnect
    self.initialStep = initialStep
    self.readHistory = readHistory
  }

  var id: String {
    source.id + (disconnect ? ".disconnect" : ".install") + (initialStep.map { ".\($0.step)" } ?? "")
  }
}

struct NativeOAuthConsentTarget: Identifiable {
  let sourceId: String
  let displayName: String
  let warning: String
  let readsMessages: Bool
  let asksHistory: Bool
  var id: String { sourceId }
}

struct NativeSourceHistoryBudgetSummary: Equatable {
  let lookbackDays: Int
  let boundedItems: Int
  let estimatedEventCost: Int

  static func fetch(using client: CoreClient, sourceId: String, estimatedItems: Int? = nil) async -> NativeSourceHistoryBudgetSummary? {
    var query: [URLQueryItem] = [URLQueryItem(name: "lookbackDays", value: "14")]
    if let estimatedItems {
      query.append(URLQueryItem(name: "estimatedItems", value: String(max(1, estimatedItems))))
    }
    guard let preview = try? await client.send(
      CoreRequest<JSONValue>(method: .get, path: ["api", "sources", sourceId, "history-budget"], query: query)
    ) else {
      return nil
    }
    guard case .number(let rawDays) = preview["lookbackDays"], rawDays.isFinite,
          case .number(let rawItems) = preview["boundedItems"] ?? preview["estimatedTotalItems"], rawItems.isFinite,
          case .number(let rawCost) = preview["estimatedEventCost"], rawCost.isFinite else {
      return nil
    }
    return NativeSourceHistoryBudgetSummary(
      lookbackDays: Int(rawDays),
      boundedItems: Int(rawItems),
      estimatedEventCost: Int(rawCost)
    )
  }
}

extension NativeSourceHistoryBudgetSummary {
  /// Core records the answer on the connected source, so this is sent after connecting. Reading starts on approval.
  static func answer(using client: CoreClient, sourceId: String, budget: Self?, approved: Bool) async throws {
    var body: [String: JSONValue] = ["decision": .string(approved ? "approved" : "declined")]
    if approved, let budget {
      body["maxLookbackDays"] = .number(Double(budget.lookbackDays))
      body["maxItems"] = .number(Double(budget.boundedItems))
    }
    _ = try await client.send(CoreRequest<JSONValue>(
      method: .post, path: ["api", "sources", sourceId, "history-consent"], body: JSONValue.object(body)
    ))
  }
}

/// What reading recent history covers, and the one question about it.
struct NativeSourceHistoryQuestion: View {
  let sourceId: String
  let budget: NativeSourceHistoryBudgetSummary?
  let loaded: Bool
  @Binding var approved: Bool

  var body: some View {
    VStack(alignment: .leading, spacing: 6) {
      Text(sessionText("source_history_budget_title")).font(.subheadline.bold())
      if let budget {
        Text(sessionText("source_history_budget_desc", [
          "days": String(budget.lookbackDays),
          "items": String(budget.boundedItems),
          "cost": String(budget.estimatedEventCost),
        ]))
        .font(.caption).foregroundStyle(.secondary)
        Toggle(sessionText("source_history_budget_ack"), isOn: $approved)
          .accessibilityIdentifier("settings.sourceHistory." + sourceId)
      } else if loaded {
        NativeMarketFailure(message: sessionText("source_budget_unavailable"))
      }
    }
  }
}

enum NativeSourceOAuthPKCE {
  enum Outcome {
    case connected
    case inputRequired(ConnectorSetupResult.InputRequired?)
    case failed(String?)
  }

  static let maxConsecutivePollErrors = 3

  @MainActor
  static func start(
    scope: NativeMarketScope,
    sourceId: String,
    payload: [String: JSONValue],
    onOutcome: @escaping @MainActor (Outcome) async -> Void
  ) -> Task<Void, Never> {
    Task { @MainActor in
      do {
        try scope.check(writing: true)
        let res = try await scope.client.send(CoreRequest<JSONValue>(
          method: .post, path: ["api", "sources", sourceId, "oauth", "start"], body: JSONValue.object(payload)
        ), serverMessages: true)
        guard let rawURL = res["authorizationUrl"]?.stringValue,
              let authURL = URL(string: rawURL),
              authURL.scheme?.lowercased() == "https" || CoreClient.loopbackOrigin(authURL) != nil else {
          throw CoreError.badResponse
        }
        NSWorkspace.shared.open(authURL)
        var consecutiveErrors = 0
        for _ in 0..<120 {
          try await Task.sleep(for: .milliseconds(1500))
          try Task.checkCancellation()
          let st: JSONValue
          do {
            st = try await scope.client.send(CoreRequest<JSONValue>(
              method: .get, path: ["api", "sources", sourceId, "oauth", "status"]
            ))
            consecutiveErrors = 0
          } catch is CancellationError {
            return
          } catch {
            consecutiveErrors += 1
            if consecutiveErrors >= maxConsecutivePollErrors {
              await onOutcome(.failed(error.localizedDescription))
              return
            }
            continue
          }
          switch st["status"]?.stringValue ?? "idle" {
          case "connected":
            await onOutcome(.connected)
            return
          case "input_required":
            let continuation = try? st["continuation"]?.decode(as: ConnectorSetupResult.InputRequired.self)
            await onOutcome(.inputRequired(continuation))
            return
          case "failed":
            await onOutcome(.failed(st["error"]?.stringValue))
            return
          default:
            break
          }
        }
        await onOutcome(.failed(nil))
      } catch is CancellationError {
        return
      } catch {
        await onOutcome(.failed(error.localizedDescription))
      }
    }
  }
}

@MainActor
struct NativeSourceOAuthConsentSheet: View {
  let scope: NativeMarketScope
  let target: NativeOAuthConsentTarget
  let onConnected: () async -> Void
  let onInputRequired: (ConnectorSetupResult.InputRequired?, _ readHistory: Bool) async -> Void
  let onClose: () -> Void

  @State private var consentChecked = false
  @State private var clientId = ""
  @State private var appToken = ""
  @State private var budgetPreview: NativeSourceHistoryBudgetSummary?
  @State private var budgetLoaded = false
  @State private var readHistory = false
  @State private var waiting = false
  @State private var errorMessage: String?
  @State private var oauthTask: Task<Void, Never>?

  var body: some View {
    NativeMarketSheet(
      title: "\(sessionText("source_oauth_btn")) · \(target.displayName)",
      busy: waiting,
      close: {
        oauthTask?.cancel()
        onClose()
      }
    ) {
      if !target.warning.isEmpty {
        Text(verbatim: target.warning).font(.callout).foregroundStyle(.secondary)
      }
      if target.asksHistory {
        NativeSourceHistoryQuestion(sourceId: target.sourceId, budget: budgetPreview, loaded: budgetLoaded, approved: $readHistory)
      }
      DisclosureGroup("OAuth Client Options") {
        VStack(alignment: .leading, spacing: 8) {
          TextField("Client ID (optional)", text: $clientId).textFieldStyle(.roundedBorder)
          SecureField("App Token (optional)", text: $appToken).textFieldStyle(.roundedBorder)
        }
        .padding(.top, 6)
      }
      .font(.caption.weight(.semibold))

      Toggle(sessionText("source_oauth_consent_ack"), isOn: $consentChecked)
        .accessibilityIdentifier("settings.oauthConsent." + target.sourceId)

      if waiting {
        HStack(spacing: 8) {
          ProgressView().controlSize(.small)
          Text(sessionText("source_oauth_waiting")).font(.caption).foregroundStyle(.secondary)
        }
      }
      if let errorMessage {
        NativeMarketFailure(message: errorMessage)
      }
    } footer: {
      Button(sessionText("source_oauth_btn")) {
        beginOAuth()
      }
      .buttonStyle(.borderedProminent)
      .disabled(!consentChecked || waiting)
      .accessibilityIdentifier("settings.oauthStart." + target.sourceId)
    }
    .task {
      if target.asksHistory {
        budgetPreview = await NativeSourceHistoryBudgetSummary.fetch(using: scope.client, sourceId: target.sourceId)
        budgetLoaded = true
      }
    }
    .onDisappear {
      oauthTask?.cancel()
      oauthTask = nil
    }
  }

  private func beginOAuth() {
    guard consentChecked, !waiting else { return }
    oauthTask?.cancel()
    errorMessage = nil
    waiting = true
    var payload: [String: JSONValue] = [:]
    let cleanCid = clientId.trimmingCharacters(in: .whitespacesAndNewlines)
    let cleanApp = appToken.trimmingCharacters(in: .whitespacesAndNewlines)
    if !cleanCid.isEmpty { payload["clientId"] = .string(cleanCid) }
    if !cleanApp.isEmpty { payload["appToken"] = .string(cleanApp) }

    oauthTask = NativeSourceOAuthPKCE.start(
      scope: scope,
      sourceId: target.sourceId,
      payload: payload
    ) { outcome in
      waiting = false
      switch outcome {
      case .connected:
        if target.asksHistory {
          do {
            try await NativeSourceHistoryBudgetSummary.answer(
              using: scope.client, sourceId: target.sourceId, budget: budgetPreview, approved: readHistory)
          } catch {
            errorMessage = scope.failure(error, "source_submit_failed")
            return
          }
        }
        await onConnected()
      case .inputRequired(let continuation):
        await onInputRequired(continuation, readHistory)
      case .failed(let detail):
        errorMessage = detail ?? sessionText("source_oauth_failed")
      }
    }
  }
}

@MainActor
struct NativeMarketSourceSheet: View {
  typealias Step = ConnectorSetupResult.InputRequired
  let scope: NativeMarketScope
  let intent: NativeMarketSourceIntent
  let forecast: String
  let hasOAuth2: Bool
  /// Asked at the first connection only. Core remembers the answer until the source is disconnected.
  let asksHistory: Bool
  let finished: () -> Void

  @State private var step: Step?
  @State private var awaitingInput: SourceListing?
  @State private var values: [String: String] = [:]
  @State private var acknowledged = false
  @State private var oauthConsentChecked = false
  @State private var retryingInput = false
  @State private var busy = false
  @State private var oauthWaiting = false
  @State private var oauthTask: Task<Void, Never>?
  @State private var budgetPreview: NativeSourceHistoryBudgetSummary?
  @State private var budgetLoaded = false
  @State private var readHistory = false
  @State private var error: String?
  @State private var changed = false
  @State private var started = false

  private var source: SourceListing { intent.source }
  private var needsConsent: Bool { !intent.disconnect && source.riskLevel != .low && step == nil }
  private var showsHistory: Bool { !intent.disconnect && asksHistory }
  private var submitLabel: String {
    if intent.disconnect { return sessionText("source_confirm_erase") }
    if step != nil { return sessionText("source_continue") }
    return sessionText(needsConsent || showsHistory ? "settings_install" : "tree_retry")
  }

  var body: some View {
    let title = sessionText(intent.disconnect ? "settings_disconnect" : "settings_install") + " · " + source.displayName
    NativeMarketSheet(title: title, busy: busy, close: finished) {
      if !intent.disconnect, source.readsMessages {
        VStack(alignment: .leading, spacing: 5) {
          Text(verbatim: forecast).font(.callout)
            .accessibilityIdentifier("settings.sourceEstimate." + source.id)
          Text(sessionText("intake_estimate_hint")).font(.caption).foregroundStyle(.secondary)
        }
        .fixedSize(horizontal: false, vertical: true)
      }
      if intent.disconnect {
        Text(verbatim: source.account.map(\.label).flatMap { $0.isEmpty ? nil : $0 } ?? source.displayName).font(.headline)
        NativeMarketFailure(message: sessionText("source_erase"))
      } else if let step {
        if let copy = hint(step) { Text(verbatim: copy).foregroundStyle(.secondary) }
        if let artifact = step.artifact { artifactView(artifact) }
        if hasOAuth2 {
          VStack(alignment: .leading, spacing: 6) {
            Toggle(sessionText("source_oauth_consent_ack"), isOn: $oauthConsentChecked)
              .font(.caption)
              .accessibilityIdentifier("settings.sourceSheet.oauthConsent")
            HStack {
              Button(sessionText("source_oauth_btn")) {
                runSheetOAuth()
              }
              .buttonStyle(.bordered)
              .disabled(!oauthConsentChecked || oauthWaiting || busy)
              if oauthWaiting {
                ProgressView().controlSize(.small)
                Text(sessionText("source_oauth_waiting")).font(.caption).foregroundStyle(.secondary)
              }
            }
          }
        }
        ForEach(step.fields, id: \.name) { field in
          let label = fieldLabel(field)
          VStack(alignment: .leading, spacing: 5) {
            Text(verbatim: label).fontWeight(.medium)
            Group {
              if let options = field.options, let first = options.first {
                Picker(label, selection: Binding(get: { values[field.name] ?? first.value }, set: { values[field.name] = $0 })) {
                  ForEach(options, id: \.value) { Text(verbatim: $0.label).tag($0.value) }
                }
                .labelsHidden()
              } else if field.secret {
                SecureField(label, text: binding(field.name), prompt: Text(verbatim: field.placeholder ?? ""))
              } else {
                TextField(label, text: binding(field.name), prompt: Text(verbatim: field.placeholder ?? ""))
                  .disableAutocorrection(true)
              }
            }
            .accessibilityLabel(label)
            .accessibilityIdentifier("settings.sourceField." + field.name)
          }
        }
      } else if needsConsent {
        Text(verbatim: source.riskLabel).font(.headline)
        Text(verbatim: source.warning)
        Toggle(sessionText("source_ack"), isOn: $acknowledged)
          .accessibilityIdentifier("settings.sourceConsent")
      }
      if showsHistory {
        NativeSourceHistoryQuestion(sourceId: source.id, budget: budgetPreview, loaded: budgetLoaded, approved: $readHistory)
      }
    } footer: {
      if let error { NativeMarketFailure(message: error) }
      if busy {
        Text(sessionText(intent.disconnect ? "source_disconnecting" : "source_connecting")).foregroundStyle(.secondary)
      }
      Button(submitLabel, role: intent.disconnect ? .destructive : nil) {
        Task { await submit() }
      }
      .buttonStyle(.borderedProminent)
      .disabled(changed || (needsConsent && !acknowledged))
      .accessibilityIdentifier("settings.sourceSubmit")
    }
    .task {
      if let initialStep = intent.initialStep, step == nil {
        step = initialStep
        awaitingInput = source
        oauthConsentChecked = true
        started = true
        readHistory = intent.readHistory
      }
      if showsHistory {
        budgetPreview = await NativeSourceHistoryBudgetSummary.fetch(using: scope.client, sourceId: source.id)
        budgetLoaded = true
      }
      if !started && !intent.disconnect && !needsConsent && !showsHistory {
        started = true
        await submit()
      }
    }
    .onDisappear {
      oauthTask?.cancel()
      oauthTask = nil
      values.removeAll()
      step = nil
      acknowledged = false
      oauthConsentChecked = false
    }
  }

  private func runSheetOAuth() {
    guard oauthConsentChecked else { return }
    oauthTask?.cancel()
    error = nil
    oauthWaiting = true
    var payload: [String: JSONValue] = [:]
    if let cid = values["clientId"], !cid.isEmpty { payload["clientId"] = .string(cid) }
    if let appTok = values["appToken"], !appTok.isEmpty { payload["appToken"] = .string(appTok) }
    oauthTask = NativeSourceOAuthPKCE.start(
      scope: scope,
      sourceId: source.id,
      payload: payload
    ) { outcome in
      oauthWaiting = false
      switch outcome {
      case .connected:
        do {
          try await answerHistory()
        } catch {
          self.error = scope.failure(error, "source_submit_failed")
          return
        }
        await scope.context.refresh()
        finished()
      case .inputRequired(let nextStep):
        if let directory = try? await NativeMarketSources.directory(scope),
           let latest = directory.first(where: { $0.id == source.id }) {
          awaitingInput = latest
        }
        if let nextStep {
          values.removeAll()
          self.step = nextStep
          self.error = nil
        } else {
          await submit()
        }
      case .failed(let detail):
        self.error = detail ?? sessionText("source_oauth_failed")
      }
    }
  }

  private func answerHistory() async throws {
    guard showsHistory else { return }
    try await NativeSourceHistoryBudgetSummary.answer(
      using: scope.client, sourceId: source.id, budget: budgetPreview, approved: readHistory)
  }

  private func binding(_ key: String) -> Binding<String> {
    Binding(get: { values[key] ?? "" }, set: { values[key] = $0 })
  }

  private func fieldLabel(_ field: Step.Field) -> String {
    if source.id == "github.user" && field.name == "token" { return sessionText("source_github_token") }
    let keys = [
      "appToken": "app_token", "userToken": "user_token", "apiId": "api_id", "apiHash": "api_hash",
      "phone": "phone", "code": "code", "password": "password", "token": "token", "accessToken": "token",
      "endpoint": "endpoint", "baseUrl": "endpoint", "url": "endpoint",
      "accountId": "account_id", "accountLabel": "account_label",
    ]
    return keys[field.name].map { sessionText("source_" + $0) } ?? field.label
  }

  private func hint(_ step: Step) -> String? {
    switch (source.id, step.step) {
    case ("slack.user", "tokens"): return sessionText("source_slack_hint")
    case ("slack.user", "restore"): return sessionText("source_slack_restore", ["name": step.hint ?? "Slack"])
    case ("github.user", "connect"): return sessionText("source_github_hint")
    case ("telegram.user", "credentials"), ("telegram.user", "code"), ("telegram.user", "password"):
      return sessionText("source_telegram_" + step.step)
    case ("wechat.reader", _), ("wecom.reader", _): return sessionText("source_reader_hint")
    default: return step.hint
    }
  }

  @ViewBuilder private func artifactView(_ artifact: Step.Artifact) -> some View {
    if let url = artifact.url.flatMap(URL.init(string:)), url.scheme?.lowercased() == "https",
       let host = url.host, !host.isEmpty, url.user == nil, url.password == nil {
      Link(sessionText("settings_open") + " · " + host, destination: url)
    }
    if !artifact.content.isEmpty {
      if ["image/png", "image/jpeg", "image/webp"].contains(artifact.mediaType) {
        let prefix = "data:" + artifact.mediaType + ";base64,"
        let payload = artifact.content.hasPrefix(prefix) ? String(artifact.content.dropFirst(prefix.count)) : artifact.content
        if let data = Data(base64Encoded: payload), let image = NSImage(data: data) {
          Image(nsImage: image).resizable().interpolation(.none).scaledToFit()
            .frame(maxWidth: 230, maxHeight: 230).accessibilityLabel(sessionText("source_qr"))
        } else {
          NativeMarketFailure(message: sessionText("mac_settings_invalidCode"))
        }
      } else {
        Text(verbatim: artifact.name).font(.headline)
        Text(verbatim: artifact.content).textSelection(.enabled).font(.system(.caption, design: .monospaced))
      }
    }
  }

  private func submit() async {
    guard !busy, !changed, !needsConsent || acknowledged else { return }
    let hadConsent = acknowledged
    var body: InstallSourceBody = [:]
    if let step {
      body["step"] = .string(step.step)
      for field in step.fields {
        let value = values[field.name] ?? field.options?.first?.value ?? ""
        if ["slack.user", "telegram.user"].contains(source.id), value.isEmpty {
          error = sessionText("source_invalid")
          return
        }
        body[field.name] = .string(value)
      }
    }
    busy = true
    error = nil
    values.removeAll()
    if hadConsent { oauthConsentChecked = true }
    acknowledged = false
    defer { busy = false }
    do {
      try scope.check(writing: true)
      let directory = try await NativeMarketSources.directory(scope)
      try scope.check(writing: true)
      guard let latest = directory.first(where: { $0.id == source.id }) else { throw CoreError.identityChanged }
      var expected = awaitingInput ?? source
      if retryingInput && !intent.disconnect && latest.phase == .failed && latest.reason == "authorization" {
        expected.phase = .failed
        expected.reason = "authorization"
      }
      guard latest == expected else { throw CoreError.identityChanged }
      retryingInput = false

      let change: SourceChange
      if intent.disconnect {
        change = try await scope.client.send(CoreAPI.disconnectSource(sourceId: source.id), timeout: 60)
      } else {
        change = try await scope.client.send(CoreAPI.installSource(sourceId: source.id, body), timeout: 60)
      }
      try scope.check()
      let next = change.source
      guard next.id == source.id, next.connectorId == source.connectorId, next.risk == source.risk,
            next.capabilities == source.capabilities, next.identity == source.identity else { throw CoreError.identityChanged }
      if intent.disconnect {
        guard next.phase == .available, next.account == nil else { throw CoreError.badResponse }
      } else {
        switch change.result {
        case .inputRequired(let form):
          guard next.phase == .setup, !form.step.isEmpty, Set(form.fields.map(\.name)).count == form.fields.count,
                form.fields.allSatisfy({ $0.name.wholeMatch(of: #/[A-Za-z][A-Za-z0-9]{0,63}/#) != nil &&
                  !["step", "constructor", "prototype"].contains($0.name) }) else { throw CoreError.badResponse }
          if step?.step == form.step && !form.fields.isEmpty { error = sessionText("source_invalid") }
          awaitingInput = next
          step = form
          return
        case .connected(let result):
          guard next.phase == .connected, next.account?.id == nil || next.account?.id == result.account.id
          else { throw CoreError.identityChanged }
        case nil:
          guard next.phase == .connected else { throw CoreError.badResponse }
        case .undocumented: throw CoreError.badResponse
        }
        try await answerHistory()
      }
      await scope.context.refresh()
      try scope.check()
      finished()
    } catch {
      guard !Task.isCancelled else { return }
      if error as? CoreError == .identityChanged {
        changed = true
        self.error = sessionText("source_source_changed")
      } else if intent.disconnect {
        changed = true
        self.error = sessionText("source_disconnect_failed")
      } else {
        switch error {
        case CoreError.badStatus(400): retryingInput = true; self.error = sessionText("source_invalid")
        case CoreError.forbidden: retryingInput = true; self.error = sessionText("source_denied")
        case CoreError.badStatus(409): changed = true; self.error = sessionText("source_conflict")
        case CoreError.badStatus(429): retryingInput = true; self.error = sessionText("source_limited")
        default: self.error = sessionText("source_submit_failed")
        }
      }
    }
  }
}
