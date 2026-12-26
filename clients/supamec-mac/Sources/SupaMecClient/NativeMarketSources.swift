import AppKit
import SwiftUI
import SupaMecAPI

@MainActor
private extension SourceListing {
  func abilities(market: Bool) -> [String] {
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

struct RegisteredDeclarativeSource: Identifiable, Equatable {
  let id: String
  let name: String
  let platform: String
  let transport: String
  let riskNote: String
  let trusted: Bool
  let localOnly: Bool
  let enabled: Bool
  let hasOAuth2: Bool
  /// Came with the product. It can be switched off, not removed.
  let builtin: Bool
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
  var searchQuery: String = ""
  var installedOnly: Bool = false
  let reload: @MainActor () async -> Void

  @State private var intent: NativeMarketSourceIntent?
  @State private var oauthConsentTarget: NativeOAuthConsentTarget?
  @State private var showMcpWizard = false
  @State private var sourceFlags: [String: (enabled: Bool, trusted: Bool, localOnly: Bool)] = [:]
  @State private var registeredSources: [RegisteredDeclarativeSource] = []
  @State private var proposals: [ProposedSource] = []
  @State private var approving: ProposedSource?
  @State private var removing: RegisteredDeclarativeSource?
  /// Sources whose recent history the owner already agreed to.
  @State private var historyAnswered: Set<String> = []
  @State private var oauthSourceIDs: Set<String> = []
  @State private var oauthStatuses: [String: String] = [:]
  @State private var policyError: String?
  @State private var declarationsError: String?
  @State private var history: [GetReadingHistoryResponse.Item] = []
  @State private var readingMode: String?

  static func directory(_ scope: NativeMarketScope) async throws -> [SourceListing] {
    let items = try await scope.client.send(CoreAPI.listSources()).items
    guard Set(items.map(\.id)).count == items.count,
          items.allSatisfy({ item in
            !item.id.isEmpty && item.id.count <= 96 && !item.name.isEmpty && !item.connectorId.isEmpty &&
            item.phase.undocumentedValue == nil && item.risk.level.undocumentedValue == nil
          }) else { throw CoreError.badResponse }
    return items
  }

  private var accounts: [SourceListing] { items.filter { $0.phase == .connected } }

  private func forecast(_ listing: SourceListing) -> String {
    history.first { $0.source == listing.connectorId }?.forecast ?? sessionText("intake_estimate_unavailable")
  }

  static func filterRegisteredSources(
    _ sources: [RegisteredDeclarativeSource],
    excludingIds listedIDs: Set<String>,
    searchQuery: String,
    installedOnly: Bool
  ) -> [RegisteredDeclarativeSource] {
    let q = searchQuery.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    return sources.filter { decl in
      guard !listedIDs.contains(decl.id) else { return false }
      if installedOnly && !decl.enabled { return false }
      guard !q.isEmpty else { return true }
      return decl.name.lowercased().contains(q)
        || decl.id.lowercased().contains(q)
        || decl.platform.lowercased().contains(q)
        || decl.transport.lowercased().contains(q)
    }
  }

  var body: some View {
    let listedIDs = Set(items.map(\.id))
    let extraRegistered = Self.filterRegisteredSources(
      registeredSources,
      excludingIds: listedIDs,
      searchQuery: managing ? "" : searchQuery,
      installedOnly: !managing && installedOnly
    )
    VStack(alignment: .leading, spacing: 12) {
      if let policyError { NativeMarketFailure(message: policyError) }
      if let declarationsError { NativeMarketFailure(message: declarationsError) }
      if !proposals.isEmpty {
        NativeMarketHeading(title: "source_pending")
        ForEach(proposals) { proposal in proposalRow(proposal) }
      }
      if managing {
        let pending = items.filter { $0.phase != .connected && $0.phase != .available }
        if accounts.isEmpty && pending.isEmpty && extraRegistered.isEmpty {
          Text(sessionText("settings_empty_accounts")).foregroundStyle(.secondary)
        }
        ForEach(accounts, id: \.id) { source in row(source, manage: true) }
        if !extraRegistered.isEmpty {
          NativeMarketHeading(title: "source_registered_group").padding(.top, 6)
          ForEach(extraRegistered) { decl in registeredRow(decl) }
        }
        if !pending.isEmpty {
          NativeMarketHeading(title: "source_pending").padding(.top, 8)
          ForEach(pending, id: \.id) { source in row(source, manage: false) }
        }
        Button { showMcpWizard = true } label: { Label(sessionText("mcpsrc_add_btn"), systemImage: "plus.rectangle.on.folder") }
          .accessibilityIdentifier("settings.sources.addMcp")
        Button { scope.navigation.showMarket() } label: { Label(sessionText("settings_market_add"), systemImage: "plus") }
      } else {
        if items.isEmpty && extraRegistered.isEmpty { Text(sessionText("settings_empty_sources")).foregroundStyle(.secondary) }
        ForEach(items, id: \.id) { source in row(source, manage: false) }
        if !extraRegistered.isEmpty {
          NativeMarketHeading(title: "source_registered_group").padding(.top, 6)
          ForEach(extraRegistered) { decl in registeredRow(decl) }
        }
        Button { showMcpWizard = true } label: { Label(sessionText("mcpsrc_add_btn"), systemImage: "plus.rectangle.on.folder") }
          .accessibilityIdentifier("settings.market.addMcp")
      }
    }
    .task(id: items) { await loadDeclarationsAndReading() }
    .sheet(item: $intent, onDismiss: { Task { await reload(); await loadDeclarationsAndReading() } }) { selected in
      NativeMarketSourceSheet(
        scope: scope, intent: selected, forecast: forecast(selected.source),
        hasOAuth2: oauthSourceIDs.contains(selected.source.id),
        asksHistory: asksHistory(selected.source.id, selected.source.capabilities.history)
      ) { intent = nil }
    }
    .sheet(item: $approving, onDismiss: { Task { await reload(); await loadDeclarationsAndReading() } }) { proposal in
      NativeProposedSourceSheet(scope: scope, source: proposal) { approving = nil }
    }
    .sheet(item: $removing, onDismiss: { Task { await reload(); await loadDeclarationsAndReading() } }) { source in
      NativeRemoveSourceSheet(scope: scope, source: source) { removing = nil }
    }
    .sheet(item: $oauthConsentTarget) { target in
      NativeSourceOAuthConsentSheet(
        scope: scope,
        target: target,
        onConnected: {
          oauthStatuses[target.sourceId] = sessionText("source_oauth_connected")
          oauthConsentTarget = nil
          await scope.context.refresh()
          await reload()
          await loadDeclarationsAndReading()
        },
        onInputRequired: { continuation, readHistory in
          oauthStatuses[target.sourceId] = nil
          oauthConsentTarget = nil
          await reload()
          let directory = (try? await Self.directory(scope)) ?? items
          if let found = directory.first(where: { $0.id == target.sourceId }) {
            intent = NativeMarketSourceIntent(source: found, disconnect: false, initialStep: continuation, readHistory: readHistory)
          }
        },
        onClose: { oauthConsentTarget = nil }
      )
    }
    .sheet(isPresented: $showMcpWizard, onDismiss: { Task { await reload(); await loadDeclarationsAndReading() } }) {
      NativeMcpSourceWizardSheet(scope: scope) { showMcpWizard = false }
    }
  }

  private func asksHistory(_ id: String, _ canRead: Bool) -> Bool { canRead && !historyAnswered.contains(id) }

  private func loadDeclarationsAndReading() async {
    guard (try? scope.check()) != nil else { return }
    let client = scope.client
    let hasReadingSources = items.contains { $0.readsMessages }
    async let reportRes: [GetReadingHistoryResponse.Item]? = hasReadingSources
      ? (try? await client.send(CoreAPI.getReadingHistory()))?.items
      : nil
    async let limitsRes: GetReadingLimitsResponse? = hasReadingSources
      ? (try? await client.send(CoreAPI.getReadingLimits()))
      : nil

    let decls: JSONValue?
    do {
      decls = try await client.send(CoreRequest<JSONValue>(method: .get, path: ["api", "sources", "declarations"]))
      declarationsError = nil
    } catch {
      decls = nil
      declarationsError = scope.failure(error, "source_sources_failed")
    }

    let (rows, limits) = await (reportRes, limitsRes)
    guard (try? scope.check()) != nil else { return }

    if let rows { history = rows }
    readingMode = nativeReadingMode(limits)

    if let decls {
      var oauthSet = Set<String>()
      var nextFlags: [String: (enabled: Bool, trusted: Bool, localOnly: Bool)] = [:]
      var nextRegistered: [RegisteredDeclarativeSource] = []
      var answered = Set<String>()

      if case .array(let builtins) = decls["builtin"] {
        for raw in builtins {
          guard let id = raw["id"]?.stringValue else { continue }
          if Self.declarationHasOAuth2(raw) { oauthSet.insert(id) }
        }
      }
      if case .array(let regs) = decls["registered"] {
        proposals = regs.compactMap(ProposedSource.init)
        for raw in regs where raw["proposed"] != .bool(true) {
          guard let id = raw["id"]?.stringValue else { continue }
          let hasOAuth = Self.declarationHasOAuth2(raw)
          if hasOAuth { oauthSet.insert(id) }
          let tr = Self.boolVal(raw["trusted"], default: false)
          let lo = Self.boolVal(raw["localOnly"], default: false)
          let en = Self.boolVal(raw["enabled"], default: true)
          let note = raw["risk"]?["note"]?.stringValue ?? ""
          if ["approved", "completed"].contains(raw["historyConsentStatus"]?.stringValue) { answered.insert(id) }
          nextFlags[id] = (enabled: en, trusted: tr, localOnly: lo)
          nextRegistered.append(RegisteredDeclarativeSource(
            id: id, name: raw["name"]?.stringValue ?? id, platform: raw["platform"]?.stringValue ?? "custom",
            transport: raw["transport"]?.stringValue ?? "declarative", riskNote: note,
            trusted: tr, localOnly: lo, enabled: en, hasOAuth2: hasOAuth,
            builtin: raw["origin"]?.stringValue == "builtin"
          ))
        }
      }
      oauthSourceIDs = oauthSet
      sourceFlags = nextFlags
      registeredSources = nextRegistered
      historyAnswered = answered
    }
  }

  private static func boolVal(_ raw: JSONValue?, default fallback: Bool) -> Bool {
    if case .bool(let b) = raw { return b }
    return fallback
  }

  private static func declarationHasOAuth2(_ raw: JSONValue) -> Bool {
    guard case .array(let fields) = raw["configFields"] else { return false }
    return fields.contains { field in
      field["kind"]?.stringValue == "oauth2_pkce" && field["oauth2"] != nil && field["oauth2"] != .null
    }
  }

  private func proposalRow(_ proposal: ProposedSource) -> some View {
    NativeMarketRow(symbol: "link.badge.plus", title: proposal.name, badge: nil, detail: proposal.note, meta: proposal.lastFailure ?? "") {
      Button(sessionText("source_setup")) { approving = proposal }
        .buttonStyle(.borderedProminent)
        .accessibilityIdentifier("settings.proposedSource." + proposal.id)
    }
  }

  private func registeredRow(_ decl: RegisteredDeclarativeSource) -> some View {
    let flags = sourceFlags[decl.id] ?? (enabled: decl.enabled, trusted: decl.trusted, localOnly: decl.localOnly)
    let badge = NativeMarketPill(
      text: sessionText(flags.enabled ? "settings_connected" : "package_disable"),
      color: flags.enabled ? .green : .secondary
    )
    return NativeMarketRow(
      symbol: "link.badge.plus", title: decl.name, badge: badge,
      detail: "\(decl.platform) · \(decl.transport)",
      meta: [decl.id, oauthStatuses[decl.id]].compactMap { $0 }.joined(separator: " · ")
    ) {
      if decl.hasOAuth2 {
        Button(sessionText("source_oauth_btn")) {
          oauthConsentTarget = NativeOAuthConsentTarget(
            sourceId: decl.id, displayName: decl.name, warning: decl.riskNote, readsMessages: true,
            asksHistory: asksHistory(decl.id, true)
          )
        }
        .buttonStyle(.bordered)
        .accessibilityIdentifier("settings.source.oauth." + decl.id)
      }
      Button(sessionText(flags.enabled ? "package_disable" : "package_enable")) {
        patchSourcePolicy(decl.id, enabled: !flags.enabled, trusted: flags.trusted, localOnly: flags.localOnly)
      }
      .accessibilityIdentifier("settings.source.enable." + decl.id)
      Button((flags.trusted ? "✓ " : "") + sessionText("source_trust_toggle")) {
        patchSourcePolicy(decl.id, enabled: flags.enabled, trusted: !flags.trusted, localOnly: flags.localOnly)
      }
      .help(sessionText("source_trust_note"))
      Button((flags.localOnly ? "✓ " : "") + sessionText("source_local_only_toggle")) {
        patchSourcePolicy(decl.id, enabled: flags.enabled, trusted: flags.trusted, localOnly: !flags.localOnly)
      }
      .help(sessionText("source_local_only_note"))
      if !decl.builtin {
        Button(sessionText("settings_remove"), role: .destructive) { removing = decl }
          .accessibilityLabel(sessionText("settings_remove") + " · " + decl.name)
          .accessibilityIdentifier("settings.source.remove." + decl.id)
      }
    }
    .accessibilityIdentifier("settings.registeredSource." + decl.id)
  }

  private func row(_ item: SourceListing, manage: Bool) -> some View {
    let shared = accounts.filter { $0.platform == item.platform }.count > 1
    let title = manage && !shared ? item.platformName ?? item.displayName : item.displayName
    let badge = manage ? NativeMarketPill(text: sessionText("settings_connected"), color: .green)
      : item.riskLevel == .low ? nil : NativeMarketPill(text: item.riskLabel, color: .orange)
    var notes = [String]()
    if let oauthNote = oauthStatuses[item.id] { notes.append(oauthNote) }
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
        // Only show /api/sources/:id/policy toggles for declared registered sources (hide for undeclared builtin-only adapters).
        if let declared = registeredSources.first(where: { $0.id == item.id }) {
          let flags = sourceFlags[item.id] ?? (enabled: declared.enabled, trusted: declared.trusted, localOnly: declared.localOnly)
          Button(sessionText(flags.enabled ? "package_disable" : "package_enable")) {
            patchSourcePolicy(item.id, enabled: !flags.enabled, trusted: flags.trusted, localOnly: flags.localOnly)
          }
          Button((flags.trusted ? "✓ " : "") + sessionText("source_trust_toggle")) {
            patchSourcePolicy(item.id, enabled: flags.enabled, trusted: !flags.trusted, localOnly: flags.localOnly)
          }
          .help(sessionText("source_trust_note"))
          Button((flags.localOnly ? "✓ " : "") + sessionText("source_local_only_toggle")) {
            patchSourcePolicy(item.id, enabled: flags.enabled, trusted: flags.trusted, localOnly: !flags.localOnly)
          }
          .help(sessionText("source_local_only_note"))
        }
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
        if oauthSourceIDs.contains(item.id) {
          Button(sessionText("source_oauth_btn")) {
            oauthConsentTarget = NativeOAuthConsentTarget(
              sourceId: item.id,
              displayName: item.displayName,
              warning: item.warning,
              readsMessages: item.readsMessages,
              asksHistory: asksHistory(item.id, item.capabilities.history)
            )
          }
          .buttonStyle(.bordered)
          .accessibilityIdentifier("settings.source.oauth." + item.id)
        }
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

  private func patchSourcePolicy(_ id: String, enabled: Bool, trusted: Bool, localOnly: Bool) {
    let previous = sourceFlags[id]
    policyError = nil
    sourceFlags[id] = (enabled: enabled, trusted: trusted, localOnly: localOnly)
    Task {
      do {
        try scope.check(writing: true)
        let body: JSONValue = .object([
          "enabled": .bool(enabled),
          "trusted": .bool(trusted),
          "localOnly": .bool(localOnly),
        ])
        _ = try await scope.client.send(CoreRequest<JSONValue>(
          method: .patch, path: ["api", "sources", id, "policy"], body: body
        ))
        await reload()
        await loadDeclarationsAndReading()
      } catch {
        sourceFlags[id] = previous
        policyError = scope.failure(error, "mac_settings_policyFailed")
      }
    }
  }
}
