import AppKit
import SwiftUI
import SupaMecAPI

@MainActor
private extension SourceListing {
  var catalogKey: String? {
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

  var displayName: String { catalogKey.map { sessionText("source_" + $0) } ?? name }
  var platformName: String? {
    ["feishu", "slack", "telegram", "github", "dingtalk", "wechat", "wecom"].contains(platform)
      ? sessionText("source_platform_" + platform) : nil
  }
  var warning: String { catalogKey.map { sessionText("source_risk_" + $0) } ?? risk.note }
  var riskLevel: Risk.Level {
    if id == "wechat.pad" || id == "feishu.larkagentx" { return .high }
    if id == "telegram.user", risk.level == .low { return .medium }
    return risk.level
  }
  var riskLabel: String { sessionText("source_risk_" + riskLevel.rawValue) }
  var readsMessages: Bool { capabilities.history || capabilities.realtime }

  /// What the source can do. The market lists it ("历史 · 实时 · 以你的身份发"); a connected account leads with
  /// who it acts as and lists the rest ("以你的身份 · 历史、实时、可发送").
  private func abilities(market: Bool) -> [String] {
    let github = catalogKey == "github"
    let reads = !capabilities.history ? [] : github
      ? [sessionText("source_github_prs"), sessionText("source_github_issues")] : [sessionText("source_history")]
    let live = capabilities.realtime ? [sessionText(catalogKey == "dingtalk" ? "source_events" : "source_live")] : []
    let media = capabilities.media ? [sessionText("source_media")] : []
    let send = !capabilities.send ? sessionText("source_read")
      : phase == .connected && !writeEnabled ? sessionText("source_send_off")
      : github ? sessionText("source_github_send")
      : sessionText(market ? "source_" + identity.rawValue : "source_can_send")
    let labels = (catalogKey == "dingtalk" ? live + reads : reads + live) + media + [send]
    return labels.enumerated().map { index, label in
      L10n.isEnglish && (index > 0 || !market) && label != sessionText("source_github_prs") ? label.lowercased() : label
    }
  }

  var can: String { abilities(market: true).joined(separator: " · ") }
  var rights: String {
    let who = account.map(\.label).flatMap { $0.isEmpty ? nil : $0 } ?? sessionText("source_as_" + identity.rawValue)
    return who + " · " + abilities(market: false).joined(separator: sessionText("source_list_sep"))
  }
}

private struct NativeMarketSourceIntent: Identifiable {
  let source: SourceListing
  let disconnect: Bool
  var id: String { source.id + (disconnect ? ".disconnect" : ".install") }
}

@MainActor
private extension GetReadingHistoryResponse.Item {
  func count(_ value: Int) -> String {
    value.formatted(.number.locale(Locale(identifier: L10n.isEnglish ? "en_US" : "zh_CN")))
  }

  var forecast: String {
    guard estimate.basis.undocumentedValue == nil else { return sessionText("intake_estimate_unavailable") }
    let cost = estimate.tokens.map { sessionText("intake_tokens", ["n": count($0)]) }
      ?? sessionText("intake_unreported")
    var parts = [
      sessionText("intake_forecast", ["messages": count(estimate.messages), "calls": count(estimate.calls), "cost": cost]),
      sessionText("intake_basis_" + estimate.basis.rawValue, ["n": String(estimate.sampleDays)]),
    ]
    if estimate.messageBasis == .estimated { parts.append(sessionText("intake_count_estimated")) }
    return parts.joined(separator: " · ")
  }

  var progressText: String {
    guard let progress else { return "" }
    var parts = [String]()
    if progress.total > 0 {
      parts.append(sessionText(progress.complete == progress.total ? "intake_complete" : "intake_progress", [
        "total": count(progress.total), "judged": count(progress.judged), "digested": count(progress.digested),
      ]))
      if progress.waiting > 0 { parts.append(sessionText("intake_waiting", ["n": count(progress.waiting)])) }
    }
    if progress.gaps > 0 { parts.append(sessionText("intake_gaps", ["n": count(progress.gaps)])) }
    return parts.joined(separator: " · ")
  }
}

@MainActor
struct NativeMarketSources: View {
  let scope: NativeMarketScope
  let items: [SourceListing]
  let sessions: [SessionRecord]
  let managing: Bool
  let reload: @MainActor () async -> Void
  @State private var intent: NativeMarketSourceIntent?
  @State private var history: [GetReadingHistoryResponse.Item] = []
  @State private var readingMode: String?

  static func directory(_ scope: NativeMarketScope) async throws -> [SourceListing] {
    let items = try await scope.client.send(CoreAPI.listSources()).items
    guard Set(items.map(\.id)).count == items.count,
          items.allSatisfy({ item in
            item.id.count <= 96 && item.id.wholeMatch(of: #/[a-z][a-z0-9_-]*(?:\.[a-z][a-z0-9_-]*)+/#) != nil &&
            !item.name.isEmpty && !item.connectorId.isEmpty && item.identity.undocumentedValue == nil &&
            item.phase.undocumentedValue == nil && item.risk.level.undocumentedValue == nil
          }) else { throw CoreError.badResponse }
    return items
  }

  private var accounts: [SourceListing] { items.filter { $0.phase == .connected } }

  private func forecast(_ listing: SourceListing) -> String {
    history.first { $0.source == listing.connectorId }?.forecast ?? sessionText("intake_estimate_unavailable")
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 12) {
      if managing {
        let pending = items.filter { $0.phase != .connected && $0.phase != .available }
        if accounts.isEmpty && pending.isEmpty {
          Text(sessionText("settings_empty_accounts")).foregroundStyle(.secondary)
        }
        ForEach(accounts, id: \.id) { source in row(source, manage: true) }
        if !pending.isEmpty {
          NativeMarketHeading(title: "source_pending").padding(.top, 8)
          ForEach(pending, id: \.id) { source in row(source, manage: false) }
        }
        Button { scope.navigation.showSettings(.market) } label: {
          Label(sessionText("settings_market_add"), systemImage: "plus")
        }
      } else {
        if items.isEmpty { Text(sessionText("settings_empty_sources")).foregroundStyle(.secondary) }
        ForEach(items, id: \.id) { source in row(source, manage: false) }
      }
    }
    .task(id: items) {
      guard items.contains(where: \.readsMessages), (try? scope.check()) != nil else { return }
      let client = scope.client
      async let report = try? client.send(CoreAPI.getReadingHistory())
      async let limits = try? client.send(CoreAPI.getReadingLimits())
      let (rows, mode) = await (report?.items, nativeReadingMode(limits))
      guard (try? scope.check()) != nil else { return }
      history = rows ?? []
      readingMode = mode
    }
    .sheet(item: $intent, onDismiss: {
      Task { await reload() }
    }) { selected in
      NativeMarketSourceSheet(scope: scope, intent: selected, forecast: forecast(selected.source)) { intent = nil }
    }
  }

  private func row(_ item: SourceListing, manage: Bool) -> some View {
    let shared = accounts.filter { $0.platform == item.platform }.count > 1
    let title = manage && !shared ? item.platformName ?? item.displayName : item.displayName
    let badge = manage ? NativeMarketPill(text: sessionText("settings_connected"), color: .green)
      : item.riskLevel == .low ? nil : NativeMarketPill(text: item.riskLabel, color: .orange)
    var notes = [String]()
    if item.readsMessages {
      if item.phase == .connected {
        if let readingMode, readingMode != "full" { notes.append(sessionText("intake_status_" + readingMode)) }
        if let progress = history.first(where: { $0.source == item.connectorId })?.progressText, !progress.isEmpty {
          notes.append(progress)
        }
      } else if item.phase == .available && item.missingDependency == nil {
        notes.append(forecast(item))
      }
    }
    if manage {
      let used = sessions.filter {
        $0.owner == scope.id.owner && ($0.source?.id == item.connectorId || $0.source?.id == item.id)
      }
      if !used.isEmpty { notes.append(usage(used)) }
    } else if item.id == "dingtalk.dws" {
      notes.append(sessionText("source_needs_admin"))
    }
    if let dependency = item.missingDependency { notes.append(sessionText("source_missing_runtime", ["name": dependency])) }
    if item.phase == .failed, let reason = item.reason,
       ["authorization", "transport", "account", "archive", "retirement"].contains(reason) {
      notes.append(sessionText("source_" + reason))
    }
    let refused = manage && item.triage?.state == "refused" && item.triage?.reason == "model_not_first_party"
    return NativeMarketRow(symbol: item.phase == .connected ? "link" : "plus.app", title: title, badge: badge,
                           detail: manage ? item.rights : item.can, meta: notes.joined(separator: " · "),
                           notice: refused ? sessionText("source_triage_model_not_first_party") : nil) {
      controls(item, manage: manage)
    }
    .accessibilityIdentifier("settings.source." + item.id)
  }

  /// Count the sessions produced by this account, grouped by scenario and kind.
  private func usage(_ rows: [SessionRecord]) -> String {
    func count(_ key: String, _ n: Int) -> String { sessionText(key + (n == 1 ? "" : "s"), ["n": String(n)]) }
    var scenarios = [String]()
    for row in rows where !scenarios.contains(row.scenario) { scenarios.append(row.scenario) }
    let names = scenarios.map { id -> String in
      let name = sessionText("scenario_" + id)
      let latin = name.unicodeScalars.last.map { $0.isASCII && CharacterSet.alphanumerics.contains($0) } ?? false
      return sessionText("source_used_by", ["name": !L10n.isEnglish && latin ? name + " " : name])
    }
    let people = rows.filter { $0.kind == .person }.count
    let groups = rows.filter { $0.kind == .group }.count
    let made: String
    if people + groups < rows.count {
      made = count("source_used_session", rows.count)
    } else if people > 0 && groups > 0 {
      made = sessionText("source_used_mixed", ["people": count("source_used_person", people),
                                               "groups": count("source_used_group", groups)])
    } else {
      let parts = people > 0 ? count("source_used_person", people) : count("source_used_group", groups)
      made = sessionText(rows.count == 1 ? "source_used_single" : "source_used_parts", ["parts": parts])
    }
    return (names + [made]).joined(separator: " · ")
  }

  @ViewBuilder private func controls(_ item: SourceListing, manage: Bool) -> some View {
    switch item.phase {
    case .connecting, .disconnecting:
      Text(sessionText(item.phase == .connecting ? "source_connecting" : "source_disconnecting"))
        .font(.caption).foregroundStyle(.secondary)
    case .connected:
      if manage {
        disconnect(item)
      } else {
        Button(sessionText("settings_installed")) { scope.navigation.showSettings(.sources) }
          .tint(.green).help(sessionText("settings_manage_sources"))
      }
    case .failed, .setup, .available:
      if item.missingDependency != nil {
        if item.phase != .available { disconnect(item) }
      } else {
        if item.phase == .failed { NativeMarketPill(text: sessionText("source_failed"), color: .orange) }
        if item.phase != .failed || item.reason != "retirement" {
          let key = item.phase == .failed ? "tree_retry" : item.phase == .setup ? "source_setup" : "settings_install"
          Button(sessionText(key)) { intent = NativeMarketSourceIntent(source: item, disconnect: false) }
            .buttonStyle(.borderedProminent)
            .accessibilityLabel(sessionText(key) + " · " + item.displayName)
            .accessibilityIdentifier("settings.installSource." + item.id)
        }
        if item.phase == .failed { disconnect(item) }
      }
    case .undocumented:
      NativeMarketFailure(message: sessionText("source_sources_failed"))
    }
  }

  private func disconnect(_ item: SourceListing) -> some View {
    Button(sessionText("settings_disconnect"), role: .destructive) {
      intent = NativeMarketSourceIntent(source: item, disconnect: true)
    }
    .accessibilityLabel(sessionText("settings_disconnect") + " · " + item.displayName)
    .accessibilityIdentifier("settings.disconnect." + item.id)
  }
}

@MainActor
private struct NativeMarketSourceSheet: View {
  typealias Step = ConnectorSetupResult.InputRequired
  let scope: NativeMarketScope
  let intent: NativeMarketSourceIntent
  let forecast: String
  let finished: () -> Void
  @State private var step: Step?
  @State private var awaitingInput: SourceListing?
  @State private var values: [String: String] = [:]
  @State private var acknowledged = false
  @State private var retryingInput = false
  @State private var busy = false
  @State private var error: String?
  @State private var changed = false
  @State private var started = false

  private var source: SourceListing { intent.source }
  private var needsConsent: Bool { !intent.disconnect && source.riskLevel != .low && step == nil }
  private var submitLabel: String {
    if intent.disconnect { return sessionText("source_confirm_erase") }
    if step != nil { return sessionText("source_continue") }
    return sessionText(needsConsent ? "settings_install" : "tree_retry")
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
        ForEach(step.fields, id: \.name) { field in
          let label = fieldLabel(field)
          VStack(alignment: .leading, spacing: 5) {
            Text(verbatim: label).fontWeight(.medium)
            Group {
              if field.secret {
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
      if !started && !intent.disconnect && !needsConsent {
        started = true
        await submit()
      }
    }
    .onDisappear { values.removeAll(); step = nil; acknowledged = false }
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
    var body: InstallSourceBody = [:]
    if let step {
      body["step"] = .string(step.step)
      for field in step.fields {
        let value = values[field.name] ?? ""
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
