import AppKit
import SwiftUI
import SupaMecAPI

@MainActor
struct MarketAppCards: View {
  @ObservedObject var market: AppMarketModel
  let scope: NativeMarketScope
  let sessions: [SessionRecord]
  let hasOtherRows: Bool
  let changed: @MainActor () async -> Void

  var body: some View {
    VStack(alignment: .leading, spacing: 18) {
      if let error = market.errorMessage {
        NativeMarketFailure(message: error) { await market.refresh() }
      } else {
        if let receipt = market.receipt {
          Label(receipt, systemImage: "checkmark.circle.fill").foregroundStyle(.green)
        }
        if market.busy && market.review == nil {
          ProgressView(sessionText("package_catalog_loading")).controlSize(.small)
        }
        if market.items.isEmpty && !market.busy && !hasOtherRows {
          Text(sessionText("settings_empty_packs")).foregroundStyle(.secondary)
        }
        ForEach(market.items, id: \.id) { app in
          NativeMarketRow(symbol: app.trust == .sandboxedUi ? "macwindow" : "square.grid.2x2",
                          title: sessionCatalogLabel(app.name), badge: nativeMarketTrust(app.trust.rawValue),
                          detail: sessionCatalogLabel(app.description),
                          meta: [app.author, app.versionLabel, app.status].compactMap { $0 }.joined(separator: " · ")) {
            actions(app)
          }
          .disabled(market.busy)
          .accessibilityIdentifier("settings.app." + app.id)
        }
      }
    }
    .sheet(isPresented: Binding(get: { market.review != nil }, set: { if !$0 { market.cancel() } })) {
      if let review = market.review { confirmation(review) }
    }
    .onDisappear { market.cancel() }
  }

  @ViewBuilder private func actions(_ app: MarketApp) -> some View {
    if app.enabled, let row = sessions.first(where: { $0.owner == scope.id.owner && $0.kind == .app && $0.packId == app.id }) {
      Button(sessionText("settings_open_session")) { scope.open(row) }
        .accessibilityIdentifier("settings.openApp." + app.id)
    }
    ForEach(app.actions, id: \.self) { action in
      let button = Button(action.title, role: action == .uninstall ? .destructive : nil) {
        market.prepare(action, for: app)
      }
      .accessibilityLabel(action.title + " · " + sessionCatalogLabel(app.name))
      if action == .install || action == .update {
        button.buttonStyle(.borderedProminent)
          .accessibilityIdentifier(action == .install ? "settings.app.install." + app.id : "settings.app." + app.id + ".update")
      } else {
        button.accessibilityIdentifier("settings.app." + app.id + "." + action.rawValue)
      }
    }
  }

  private func confirmation(_ review: AppMarketModel.Review) -> some View {
    let app = review.app
    let revoking = review.action == .disable || review.action == .uninstall
    let version = revoking ? app.installedVersion ?? app.version : app.version
    return NativeMarketSheet(title: review.action.title + " · " + sessionCatalogLabel(app.name),
                             busy: market.busy, close: market.cancel) {
      Text(verbatim: [app.id, "v" + version, app.author].joined(separator: " · ")).font(.headline)
        .textSelection(.enabled)
      Text(verbatim: review.action.explanation)
      if revoking {
        if let digest = app.installedDigest {
          MarketDigest(label: "mac_settings_installedDigest", value: digest)
        }
        if app.installedDigest != app.digest {
          MarketDigest(label: "package_digest", value: app.digest)
        }
      } else {
        Divider()
        MarketAppDetails(app: app)
      }
    } footer: {
      Button(review.action.title, role: revoking ? .destructive : nil) {
        Task {
          await market.confirm()
          if (try? scope.check()) != nil { await scope.context.refresh() }
          await changed()
        }
      }
      .buttonStyle(.borderedProminent)
      .accessibilityIdentifier("settings.confirmApp." + review.action.rawValue)
    }
  }
}

@MainActor
private struct MarketAppDetails: View {
  let app: MarketApp

  var body: some View {
    VStack(alignment: .leading, spacing: 10) {
      if app.updateAvailable { Text(sessionText("mac_settings_updateReview")).fontWeight(.semibold) }
      Text(sessionText("package_permissions")).font(.headline)
      ForEach(Array(app.permissions.enumerated()), id: \.offset) { _, permission in
        VStack(alignment: .leading, spacing: 3) {
          Text(verbatim: permission).font(.system(.caption, design: .monospaced)).textSelection(.enabled)
          if let note = description(permission) {
            Text(verbatim: note).font(.callout).foregroundStyle(.secondary)
          }
        }
      }
      if let key = app.publisher {
        MarketDigest(label: "package_publisher", value: key)
      } else {
        Text(sessionText("mac_settings_unsigned")).foregroundStyle(.secondary)
      }
      if let limit = app.maxRunsPerHour {
        Text(sessionText("mac_settings_limit", ["n": String(limit)]))
      }
      if let test = app.acceptance {
        let mode = sessionText(app.workflow == nil ? "mac_settings_ownerCheck" : "mac_settings_coreCheck")
        Text(verbatim: "\(mode) · \(test.agent ?? "") · \(test.field) = \(test.equals.label)")
      }
      ForEach(app.agents, id: \.id) { agent in
        VStack(alignment: .leading, spacing: 4) {
          Text(verbatim: sessionCatalogLabel(agent.name) + " · " + agent.id).font(.headline)
          if let route = agent.route { Text(sessionText("mac_settings_route", ["name": route])) }
          if let rule = agent.when {
            Text(sessionText("mac_settings_condition", ["rule": rule.field + " = " + rule.equals.label]))
          }
          if let prior = agent.after, !prior.isEmpty {
            Text(sessionText("mac_settings_after", ["name": prior.joined(separator: ", ")]))
          }
          Text(verbatim: sessionCatalogLabel(agent.task))
        }
        .padding(10).frame(maxWidth: .infinity, alignment: .leading)
        .background(Color.accentColor.opacity(0.07), in: RoundedRectangle(cornerRadius: 8))
      }
      if let path = app.inputPath {
        MarketDigest(label: "mac_settings_input", value: path)
      } else if !app.installed {
        Text(sessionText("mac_settings_inputNote")).foregroundStyle(.secondary)
      }
      if app.localExecutionAvailable == false {
        Text(sessionText("mac_settings_executionOff")).foregroundStyle(.secondary)
      }
      if app.installed, let path = app.localInputDir, !path.isEmpty {
        MarketDigest(label: "mac_settings_inputDir", value: path)
        MarketPathButton(path: path, title: sessionText("mac_settings_copyDir"))
      }
      MarketDigest(label: "package_digest", value: app.digest)
    }
    .frame(maxWidth: .infinity, alignment: .leading)
    .fixedSize(horizontal: false, vertical: true)
  }

  private func description(_ permission: String) -> String? {
    switch permission {
    case "observations:read":
      return sessionText("mac_settings_poll", ["n": (Double(app.pollIntervalMs) / 1000).formatted()])
    case "agents:trigger": return sessionText("mac_settings_trigger")
    case "history:subject": return sessionText("mac_settings_history", ["n": String(app.memory?.recent ?? 0)])
    case "history:verified":
      return sessionText("mac_settings_verified") + (app.workflow?.capability == "ci-repair" ? " " + sessionText("mac_settings_retryRepair") : "")
    case "decisions:learn":
      guard let learning = app.learning else { return nil }
      return sessionText("mac_settings_learn", ["feature": learning.feature, "fallback": learning.fallback,
                                               "options": learning.allowed.joined(separator: ", ")])
    case "workflow:ci-repair": return sessionText("mac_settings_repairNote")
    case "workflow:commitment-audit": return sessionText("mac_settings_auditNote")
    case "decisions:trial": return app.learning?.autoBatchSize.map { sessionText("mac_settings_trial", ["n": String($0)]) }
    case "ui:sandboxed": return sessionText("settings_trust_ui")
    default:
      if permission.hasPrefix("action:"), app.supportsPermissions { return sessionText("package_simulation") }
      if permission.hasPrefix("schedule:") { return sessionText("mac_settings_schedule") }
      return nil
    }
  }
}

@MainActor
private struct MarketDigest: View {
  let label: String
  let value: String

  var body: some View {
    VStack(alignment: .leading, spacing: 4) {
      Text(sessionText(label)).fontWeight(.semibold)
      Text(verbatim: value).font(.system(.caption, design: .monospaced))
        .foregroundStyle(.secondary).textSelection(.enabled)
    }
  }
}

@MainActor
private struct MarketPathButton: View {
  let path: String
  let title: String
  @State private var result: String?

  var body: some View {
    Button(result ?? title) {
      NSPasteboard.general.clearContents()
      result = sessionText(NSPasteboard.general.setString(path, forType: .string) ? "mac_settings_copied" : "mac_settings_copyFailed")
    }
    .help(path)
    .task(id: result) {
      guard result != nil else { return }
      try? await Task.sleep(nanoseconds: 2_000_000_000)
      if !Task.isCancelled { result = nil }
    }
  }
}
