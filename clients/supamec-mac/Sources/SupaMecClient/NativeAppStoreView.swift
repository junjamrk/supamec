import AppKit
import Foundation
import SupaMecAPI
import SwiftUI
import UniformTypeIdentifiers

/// Unified App & Source Store UI (`H10`, `H12`):
/// - Browse & search Signed Registry Index (`/api/apps/registry` + `/api/apps/v2`).
/// - Mandatory inspect -> owner review -> explicit `approvedDigest` approval for Registry, `https://` URL, and `.supamecpkg` installs.
/// - V2 lifecycle controls (`enable`, `disable`, `uninstall`), staged permission growth review (`H7`), and V2 registry updates.
/// - 1-click "Share / Export Signed Package" reading `{ outputPath, audit, bundle }` + `NSSavePanel` + copy/reveal path.
@MainActor
struct NativeUnifiedStoreHeaderAndRegistryView: View {
  enum FilterTab: String, CaseIterable {
    case all, apps, sources, installed

    var labelKey: String { "store_filter_" + rawValue }
  }

  let scope: NativeMarketScope
  @Binding var searchQuery: String
  @Binding var filterTab: FilterTab
  let onChanged: () async -> Void

  @State private var registryItems: [RegistryItem] = []
  @State private var showUrlSheet = false
  @State private var installUrl = ""
  @State private var showFileImporter = false
  @State private var showMcpWizard = false
  @State private var reviewingInstall: InstallCandidate?
  @State private var publisherChange: CorePublisherChange?
  @State private var keepPublisherData = false
  @State private var reviewingPermissionGrowth: PendingPermissionReview?
  @State private var uninstallingItem: RegistryItem?
  @State private var moneyItem: RegistryItem?
  @State private var exportingItem: RegistryItem?
  @State private var exportLintFindings: [String] = []
  @State private var exportOutputPath: String?
  @State private var exportBundleData: Data?
  @State private var exportPathCopied = false
  @State private var exportBusy = false
  @State private var busy = false
  @State private var errorMessage: String?

  var body: some View {
    VStack(alignment: .leading, spacing: 14) {
      toolbarCard

      if let errorMessage {
        NativeMarketFailure(message: errorMessage)
      }

      if !filteredRegistryItems.isEmpty {
        ForEach(filteredRegistryItems, id: \.rowId) { item in
          registryRow(item)
        }
      }
    }
    .task { await loadRegistry() }
    .fileImporter(
      isPresented: $showFileImporter,
      allowedContentTypes: [.data, .json],
      allowsMultipleSelection: false
    ) { result in
      if case .success(let urls) = result, let url = urls.first {
        Task { await inspectPackageFile(url) }
      }
    }
    .sheet(isPresented: $showUrlSheet) {
      NativeMarketSheet(title: sessionText("store_install_url_btn"), busy: busy, close: { showUrlSheet = false }) {
        TextField(sessionText("store_install_url_ph"), text: $installUrl)
          .textFieldStyle(.roundedBorder)
        if let errorMessage {
          NativeMarketFailure(message: errorMessage)
        }
      } footer: {
        Button(sessionText("store_inspect_btn")) {
          Task { await inspectFromUrl() }
        }
        .buttonStyle(.borderedProminent)
        .disabled(busy || installUrl.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
      }
    }
    .sheet(isPresented: $showMcpWizard) {
      NativeMcpSourceWizardSheet(scope: scope) {
        showMcpWizard = false
        Task { await onChanged() }
      }
    }
    .sheet(item: $reviewingInstall) { candidate in
      installReviewSheet(candidate)
    }
    .sheet(item: $reviewingPermissionGrowth) { review in
      permissionGrowthSheet(review)
    }
    .sheet(item: $exportingItem) { item in
      exportSheet(item)
    }
    .sheet(item: $uninstallingItem) { item in
      NativeAppUninstallSheet(name: item.name, busy: busy, failure: errorMessage, close: { uninstallingItem = nil }) { keepData in
        Task { await performV2Lifecycle(item, action: "uninstall", keepData: keepData) }
      }
    }
    .sheet(item: $moneyItem) { item in
      NativeMoneyDomainsSheet(client: scope.client, appId: item.id, name: item.name) { moneyItem = nil }
    }
  }

  private func plainList(_ lines: [String]) -> some View {
    VStack(alignment: .leading, spacing: 6) {
      ForEach(lines, id: \.self) { line in
        Text(verbatim: "• " + line).font(.callout).fixedSize(horizontal: false, vertical: true).textSelection(.enabled)
      }
      Text(sessionText("store_nothing_else")).font(.callout).foregroundStyle(.secondary)
    }
  }

  private func installReviewSheet(_ candidate: InstallCandidate) -> some View {
    NativeMarketSheet(
      title: "\(sessionText("store_review_pkg_title")) · \(candidate.name)",
      busy: busy,
      close: { reviewingInstall = nil }
    ) {
      Text(verbatim: "\(candidate.id) · v\(candidate.version) · \(candidate.author)")
        .font(.headline)
        .textSelection(.enabled)
      if !candidate.description.isEmpty {
        Text(verbatim: candidate.description).foregroundStyle(.secondary)
      }
      if let reason = candidate.reason, !reason.isEmpty { Text(verbatim: reason).font(.callout) }
      if let pubKey = candidate.publisherKeyId, !pubKey.isEmpty {
        VStack(alignment: .leading, spacing: 3) {
          Text(sessionText("package_publisher")).font(.subheadline.bold())
          Text(verbatim: pubKey)
            .font(.system(.caption2, design: .monospaced))
            .foregroundStyle(.secondary)
            .textSelection(.enabled)
        }
      }
      if candidate.plain.isEmpty, let risk = candidate.monetaryRisk, !risk.isEmpty {
        HStack(spacing: 8) {
          Text("Monetary Risk:").font(.subheadline.bold())
          NativeMarketPill(text: risk, color: risk == "none" ? .green : .orange)
        }
      }
      Divider()
      Text(sessionText("package_permissions")).font(.subheadline.bold())
      if !candidate.plain.isEmpty {
        plainList(candidate.plain)
      } else if candidate.permissionsLines.isEmpty {
        Text(sessionText("package_no_permissions")).font(.callout).foregroundStyle(.secondary)
      } else {
        ForEach(candidate.permissionsLines, id: \.self) { perm in
          Text(verbatim: "• " + perm)
            .font(.system(.caption, design: .monospaced))
            .textSelection(.enabled)
        }
      }
      NativeMoneyDomainToggles(choice: candidate.money)
      if candidate.plain.isEmpty, let quota = candidate.agentQuotaLine {
        VStack(alignment: .leading, spacing: 3) {
          Text(sessionText("store_agent_quotas")).font(.subheadline.bold())
          Text(verbatim: quota).font(.system(.caption, design: .monospaced)).textSelection(.enabled)
        }
      }
      if candidate.plain.isEmpty, !candidate.declaredActions.isEmpty {
        VStack(alignment: .leading, spacing: 4) {
          Text(sessionText("store_declared_actions")).font(.subheadline.bold())
          ForEach(candidate.declaredActions) { act in
            VStack(alignment: .leading, spacing: 2) {
              Text(verbatim: "\(act.title) (\(act.id)) · \(act.kind) · \(act.defaultAutonomy)")
                .font(.caption.weight(.semibold))
              if let limits = act.limitsDescription {
                Text(verbatim: limits)
                  .font(.system(.caption2, design: .monospaced))
                  .foregroundStyle(act.involvesMoney ? .orange : .secondary)
              }
            }
            .padding(6)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(Color.secondary.opacity(0.08), in: RoundedRectangle(cornerRadius: 6))
          }
        }
      }
      Divider()
      VStack(alignment: .leading, spacing: 3) {
        Text(sessionText("package_digest")).font(.subheadline.bold())
        Text(verbatim: candidate.approvedDigest)
          .font(.system(.caption2, design: .monospaced))
          .foregroundStyle(.secondary)
          .textSelection(.enabled)
      }
      if let warning = publisherChange?.error ?? candidate.publisherWarning { NativeMarketFailure(message: warning) }
      if publisherChange?.knownKeyId != nil {
        Text(sessionText("app_publisher_note")).font(.callout)
        Toggle(sessionText("app_publisher_keep_data"), isOn: $keepPublisherData).toggleStyle(.checkbox)
      }
      if let errorMessage { NativeMarketFailure(message: errorMessage) }
    } footer: {
      Button(sessionText(publisherChange?.knownKeyId == nil ? "store_approve_install_btn" : "app_publisher_accept")) {
        Task { await confirmInstall(candidate) }
      }
      .buttonStyle(.borderedProminent)
      .disabled(busy || candidate.approvedDigest.count != 64 || (publisherChange != nil && publisherChange?.knownKeyId == nil))
    }
    .onAppear {
      publisherChange = nil
      keepPublisherData = false
    }
  }

  private func permissionGrowthSheet(_ review: PendingPermissionReview) -> some View {
    NativeMarketSheet(
      title: "\(sessionText("appsurf_perm_req_title")) · \(review.appName)",
      busy: busy,
      close: { reviewingPermissionGrowth = nil }
    ) {
      if !review.reason.isEmpty {
        Text(verbatim: review.reason).font(.callout).foregroundStyle(.secondary)
      }
      Text(verbatim: "grantId: \(review.grantId)").font(.system(.caption, design: .monospaced)).foregroundStyle(.secondary)
      Divider()
      Text(sessionText("package_permissions")).font(.subheadline.bold())
      if !review.plain.isEmpty {
        plainList(review.plain)
      } else if review.permissionsLines.isEmpty {
        Text(verbatim: NativeSurfacePayload.prettyJSON(review.requested))
          .font(.system(.caption, design: .monospaced))
          .textSelection(.enabled)
      } else {
        ForEach(review.permissionsLines, id: \.self) { perm in
          Text(verbatim: "• " + perm)
            .font(.system(.caption, design: .monospaced))
            .textSelection(.enabled)
        }
      }
      NativeMoneyDomainToggles(choice: review.money)
      if review.plain.isEmpty, let quota = review.agentQuotaLine {
        Text(verbatim: quota).font(.system(.caption, design: .monospaced)).textSelection(.enabled)
      }
      if let staged = review.stagedDigest, !staged.isEmpty {
        Divider()
        Text(sessionText("package_digest")).font(.subheadline.bold())
        Text(verbatim: staged).font(.system(.caption2, design: .monospaced)).foregroundStyle(.secondary).textSelection(.enabled)
      }
      if let errorMessage { NativeMarketFailure(message: errorMessage) }
    } footer: {
      Button(sessionText("appsurf_perm_deny")) {
        Task { await decidePermissionGrowth(review, approve: false) }
      }
      .disabled(busy)
      Button(sessionText("appsurf_perm_approve")) {
        Task { await decidePermissionGrowth(review, approve: true) }
      }
      .buttonStyle(.borderedProminent)
      .disabled(busy)
    }
  }

  private func exportSheet(_ item: RegistryItem) -> some View {
    NativeMarketSheet(title: "\(sessionText("store_export_btn")) · \(item.name)", busy: exportBusy, close: { exportingItem = nil }) {
      if exportBusy {
        Text(sessionText("store_lint_running")).font(.callout)
      } else if !exportLintFindings.isEmpty {
        Text(sessionText("store_lint_failed")).font(.headline).foregroundStyle(.red)
        ForEach(exportLintFindings, id: \.self) { finding in
          Text(verbatim: "• " + finding).font(.system(.caption, design: .monospaced)).textSelection(.enabled)
        }
      } else {
        Label(sessionText("store_lint_passed"), systemImage: "checkmark.seal.fill")
          .font(.headline)
          .foregroundStyle(.green)
        if let outPath = exportOutputPath, !outPath.isEmpty {
          VStack(alignment: .leading, spacing: 6) {
            Text(sessionText("store_export_path_label")).font(.subheadline.bold())
            Text(verbatim: outPath)
              .font(.system(.caption, design: .monospaced))
              .foregroundStyle(.secondary)
              .textSelection(.enabled)
            HStack(spacing: 8) {
              Button(sessionText(exportPathCopied ? "mac_settings_copied" : "store_copy_path")) {
                NSPasteboard.general.clearContents()
                exportPathCopied = NSPasteboard.general.setString(outPath, forType: .string)
              }
              if FileManager.default.fileExists(atPath: outPath) {
                Button(sessionText("settings_open")) {
                  NSWorkspace.shared.activateFileViewerSelecting([URL(fileURLWithPath: outPath)])
                }
              }
            }
            .controlSize(.small)
          }
        }
      }
    } footer: {
      if !exportBusy && exportLintFindings.isEmpty, let bundleData = exportBundleData {
        Button("↓ \(item.id)-\(item.version).supamecpkg") {
          saveExportedBundle(item: item, data: bundleData)
        }
        .buttonStyle(.borderedProminent)
      }
    }
  }

  private var toolbarCard: some View {
    VStack(alignment: .leading, spacing: 10) {
      HStack(spacing: 8) {
        TextField(sessionText("store_search_ph"), text: $searchQuery)
          .textFieldStyle(.roundedBorder)
          .accessibilityIdentifier("settings.store.search")
        Button(sessionText("store_install_url_btn")) {
          errorMessage = nil
          showUrlSheet = true
        }
        Button(sessionText("store_install_file_btn")) {
          errorMessage = nil
          showFileImporter = true
        }
        Button("+ " + sessionText("mcpsrc_add_btn")) { showMcpWizard = true }
          .buttonStyle(.borderedProminent)
      }
      .controlSize(.small)

      HStack(spacing: 6) {
        ForEach(FilterTab.allCases, id: \.self) { tab in
          let active = filterTab == tab
          Button { filterTab = tab } label: {
            Text(sessionText(tab.labelKey))
              .font(Theme.font(12, active ? .bold : .medium))
              .foregroundStyle(active ? Theme.surface : Theme.ink)
              .padding(.horizontal, 11)
              .frame(height: 25)
              .background(active ? Theme.ink : Theme.ink.opacity(0.06), in: Capsule())
          }
          .buttonStyle(.plain)
        }
      }
    }
    .padding(12)
    .background(Theme.surface, in: RoundedRectangle(cornerRadius: 14))
    .overlay(RoundedRectangle(cornerRadius: 14).stroke(Theme.ink, lineWidth: 1.3))
  }

  private var filteredRegistryItems: [RegistryItem] {
    let q = searchQuery.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    return registryItems.filter { item in
      switch filterTab {
      case .installed:
        if !item.installed && !item.isUpdate { return false }
      case .apps:
        if item.kind != "app" { return false }
      case .sources:
        if item.kind != "mcp_source" { return false }
      case .all:
        break
      }
      if q.isEmpty { return true }
      return item.name.lowercased().contains(q)
        || item.description.lowercased().contains(q)
        || item.id.lowercased().contains(q)
        || item.author.lowercased().contains(q)
    }
  }

  private func registryRow(_ item: RegistryItem) -> some View {
    let procBadge: NativeMarketPill? = {
      if item.isUpdate {
        return NativeMarketPill(text: sessionText("store_update_v2"), color: .orange)
      }
      if item.installed && !item.enabled {
        return NativeMarketPill(text: sessionText("package_disable"), color: .secondary)
      }
      if item.processState == "running" {
        return NativeMarketPill(text: sessionText("store_proc_running"), color: .green)
      }
      if item.processState == "disabled_repeated_crash" {
        return NativeMarketPill(text: sessionText("store_proc_crashed"), color: .orange)
      }
      if item.installed { return NativeMarketPill(text: sessionText("store_proc_idle"), color: .green) }
      return NativeMarketPill(text: sessionText(item.kind == "mcp_source" ? "settings_sources" : "scenario_apps"), color: Theme.agent)
    }()

    let metaParts = [item.author, "v\(item.version)", item.registryName].compactMap { $0 }.filter { !$0.isEmpty }
    let permNotice = (item.installed && item.pendingPermissionRequests > 0) ? sessionText("package_perm_growth_banner") : nil

    return NativeMarketRow(
      symbol: item.kind == "mcp_source" ? "bolt.horizontal.circle" : "shippingbox.fill",
      title: item.name,
      badge: procBadge,
      detail: item.description,
      meta: metaParts.joined(separator: " · "),
      notice: permNotice
    ) {
      if item.installed {
        if item.pendingPermissionRequests > 0 {
          Button(sessionText("package_perm_review_btn")) {
            Task { await openPendingPermissionReview(for: item) }
          }
          .buttonStyle(.borderedProminent)
          .disabled(busy)
        }
        if item.enabled {
          Button(sessionText("settings_open_session")) {
            Task { await openInstalledV2App(item) }
          }
        }
        Button(sessionText(item.enabled ? "package_disable" : "package_enable")) {
          Task { await performV2Lifecycle(item, action: item.enabled ? "disable" : "enable") }
        }
        .disabled(busy)
        if item.disabledReason != "awaiting_owner_approval", item.permissions.contains(where: { $0.hasPrefix("egress:") }) {
          Button(sessionText("app_money_btn")) { moneyItem = item }
        }
        Button(sessionText("store_export_btn")) {
          Task { await runPrePublishExport(item) }
        }
        .disabled(busy)
        Button(sessionText("package_uninstall"), role: .destructive) {
          errorMessage = nil
          uninstallingItem = item
        }
        .disabled(busy)
      } else if item.kind == "app" {
        Button(sessionText(item.isUpdate ? "store_update_v2" : "settings_install")) {
          Task { await prepareRegistryInstall(item) }
        }
        .buttonStyle(.borderedProminent)
        .disabled(busy)
      }
    }
  }

  private func openInstalledV2App(_ item: RegistryItem) async {
    func entry() -> SessionRecord? {
      scope.navigation.rows.first {
        $0.owner == scope.id.owner && $0.kind == .app && $0.packId == item.id && $0.surface.hasPrefix("ui://")
      }
    }
    if entry() == nil { await scope.context.refresh() }
    guard let row = entry() else {
      errorMessage = sessionText("session_missing")
      return
    }
    scope.open(row)
  }

  // MARK: Data & Actions

  private func loadRegistry() async {
    var v2Val: JSONValue?
    var regVal: JSONValue?
    var loadErr: Error?
    do {
      v2Val = try await scope.client.send(CoreRequest<JSONValue>(method: .get, path: ["api", "apps", "v2"]))
    } catch {
      loadErr = error
    }
    do {
      regVal = try await scope.client.send(CoreRequest<JSONValue>(method: .get, path: ["api", "apps", "registry"]))
    } catch {
      if loadErr == nil { loadErr = error }
    }
    if v2Val != nil || regVal != nil {
      registryItems = Self.parseRegistryItems(v2: v2Val, registry: regVal)
    }
    if let loadErr {
      errorMessage = loadErr.localizedDescription
    }
  }

  private func prepareRegistryInstall(_ item: RegistryItem) async {
    guard !busy else { return }
    errorMessage = nil
    if let url = item.packageUrl, !url.isEmpty {
      busy = true
      defer { busy = false }
      do {
        let inspected = try await scope.client.send(CoreRequest<JSONValue>(
          method: .post,
          path: ["api", "apps", "registry", "inspect"],
          body: JSONValue.object(["sourceUrl": .string(url)])
        ), timeout: 45, serverMessages: true)
        reviewingInstall = try Self.parseInspectCandidate(
          inspected,
          source: .registry(registryId: item.registryId, entryId: item.id),
          fallbackPublisherKeyId: item.publisherKeyId,
          fallbackMonetaryRisk: item.monetaryRisk,
          approved: await installedPermissions(item.id)
        )
        return
      } catch {
        errorMessage = error.localizedDescription
        return
      }
    }
    guard item.digest.count == 64 else {
      errorMessage = CoreError.badResponse.localizedDescription
      return
    }
    let approved: JSONValue?
    do { approved = try await installedPermissions(item.id) } catch {
      errorMessage = error.localizedDescription
      return
    }
    reviewingInstall = InstallCandidate(
      id: item.id,
      name: item.name,
      version: item.version,
      author: item.author,
      description: item.description,
      publisherKeyId: item.publisherKeyId,
      monetaryRisk: item.monetaryRisk,
      approvedDigest: item.digest,
      permissionsLines: item.permissions,
      agentQuotaLine: item.agentQuotaLine,
      declaredActions: item.declaredActions,
      source: .registry(registryId: item.registryId, entryId: item.id),
      money: NativeMoneyChoice(requested: .array(item.permissions.map(JSONValue.string)), approved: approved),
      plain: item.plain
    )
  }

  /// The approved permissions of an app that is already here.
  private func installedPermissions(_ appId: String?) async throws -> JSONValue? {
    guard let appId else { return nil }
    do {
      return try await scope.client.send(CoreRequest<JSONValue>(method: .get, path: ["api", "apps", "v2", appId]))["approvedPermissions"]
    } catch CoreError.missing {
      return nil
    }
  }

  private func inspectFromUrl() async {
    let url = installUrl.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !url.isEmpty, !busy else { return }
    guard let parsed = URL(string: url),
          parsed.scheme?.lowercased() == "https",
          let host = parsed.host, !host.isEmpty else {
      errorMessage = sessionText("store_https_only")
      return
    }
    busy = true
    errorMessage = nil
    defer { busy = false }
    do {
      let inspected = try await scope.client.send(CoreRequest<JSONValue>(
        method: .post,
        path: ["api", "apps", "registry", "inspect"],
        body: JSONValue.object(["sourceUrl": .string(url)])
      ), timeout: 45, serverMessages: true)
      let candidate = try Self.parseInspectCandidate(
        inspected, source: .url(url), approved: await installedPermissions(inspected["id"]?.stringValue)
      )
      installUrl = ""
      showUrlSheet = false
      reviewingInstall = candidate
    } catch {
      errorMessage = error.localizedDescription
    }
  }

  private func inspectPackageFile(_ url: URL) async {
    let access = url.startAccessingSecurityScopedResource()
    defer { if access { url.stopAccessingSecurityScopedResource() } }
    guard let data = try? Data(contentsOf: url) else {
      errorMessage = sessionText("docs_unavailable")
      return
    }
    let b64 = data.base64EncodedString()
    busy = true
    errorMessage = nil
    defer { busy = false }
    do {
      let inspected = try await scope.client.send(CoreRequest<JSONValue>(
        method: .post,
        path: ["api", "apps", "registry", "inspect"],
        body: JSONValue.object(["bundleBase64": .string(b64)])
      ), timeout: 45, serverMessages: true)
      reviewingInstall = try Self.parseInspectCandidate(
        inspected, source: .bundleBase64(b64), approved: await installedPermissions(inspected["id"]?.stringValue)
      )
    } catch {
      errorMessage = error.localizedDescription
    }
  }

  private func confirmInstall(_ candidate: InstallCandidate) async {
    guard !busy, candidate.approvedDigest.count == 64 else { return }
    busy = true
    errorMessage = nil
    defer { busy = false }
    do {
      if case .enableAwaitingApproval(let appId) = candidate.source {
        _ = try await scope.client.send(CoreRequest<JSONValue>(
          method: .post, path: ["api", "apps", "v2", appId, "lifecycle"],
          body: JSONValue.object([
            "action": .string("enable"), "approvedDigest": .string(candidate.approvedDigest),
            "moneyDomains": .array(candidate.money.tickedDomains.map(JSONValue.string)),
          ])
        ), serverMessages: true)
      } else {
        var body: [String: JSONValue] = [
          "approvedDigest": .string(candidate.approvedDigest),
          "moneyDomains": .array(candidate.money.tickedDomains.map(JSONValue.string)),
        ]
        if let change = publisherChange {
          body["acceptedPublisher"] = .object(["publisherKeyId": .string(change.publisherKeyId), "keepData": .bool(keepPublisherData)])
        }
        switch candidate.source {
        case .registry(let registryId, let entryId):
          body["entryId"] = .string(entryId)
          if let registryId, !registryId.isEmpty { body["registryId"] = .string(registryId) }
        case .url(let sourceUrl): body["sourceUrl"] = .string(sourceUrl)
        case .bundleBase64(let b64): body["bundleBase64"] = .string(b64)
        case .enableAwaitingApproval: break
        }
        let installed = try await scope.client.send(CoreRequest<JSONValue>(
          method: .post, path: ["api", "apps", "registry", "install"], body: JSONValue.object(body)
        ), timeout: 60, serverMessages: true)["install"]
        try await candidate.money.save(scope.client, appId: candidate.id, approved: installed?["approvedPermissions"])
      }
      reviewingInstall = nil
      await loadRegistry()
      await onChanged()
    } catch CoreError.publisherChanged(let change) {
      publisherChange = change
    } catch {
      errorMessage = error.localizedDescription
    }
  }

  private func performV2Lifecycle(_ item: RegistryItem, action: String, keepData: Bool = false) async {
    guard !busy else { return }
    busy = true
    errorMessage = nil
    defer { busy = false }
    do {
      if action == "enable", item.disabledReason == "awaiting_owner_approval" {
        async let detailReq = scope.client.send(CoreRequest<JSONValue>(method: .get, path: ["api", "apps", "v2", item.id]))
        async let permsReq = try? scope.client.send(
          CoreRequest<JSONValue>(method: .get, path: ["api", "apps", "v2", item.id, "permissions"])
        )
        let detail = try await detailReq
        let permsRes = await permsReq
        let manifest = detail["manifest"] ?? .object([:])
        var pendingRequested: JSONValue?
        var stagedDigest: String?
        var reason: String?
        if case .array(let reqs) = permsRes?["requests"] ?? detail["pendingPermissions"] {
          if let pending = reqs.first(where: { ($0["status"]?.stringValue ?? "pending") == "pending" }) {
            pendingRequested = pending["requested"] ?? pending["permissions"]
            stagedDigest = pending["stagedSnapshotSha256"]?.stringValue
            reason = pending["reason"]?.stringValue
          }
        }
        let digest = stagedDigest ?? detail["app"]?["snapshotSha256"]?.stringValue ?? item.digest
        guard digest.count == 64 else { throw CoreError.badResponse }
        let manifestPerms = Self.extractPermissions(manifest["permissions"])
        let pendingPerms = Self.extractPermissions(pendingRequested)
        let combinedPerms = Self.mergePermissionLines(pendingPerms, manifestPerms)
        let quota = Self.extractAgentQuota(pendingRequested) ?? Self.extractAgentQuota(manifest["permissions"])
        reviewingInstall = InstallCandidate(
          id: item.id,
          name: manifest["name"]?.stringValue ?? item.name,
          version: manifest["version"]?.stringValue ?? item.version,
          author: manifest["author"]?.stringValue ?? item.author,
          description: manifest["description"]?.stringValue ?? item.description,
          publisherKeyId: detail["app"]?["publisherKeyId"]?.stringValue ?? item.publisherKeyId,
          monetaryRisk: item.monetaryRisk,
          approvedDigest: digest,
          permissionsLines: combinedPerms,
          agentQuotaLine: quota,
          declaredActions: Self.extractDeclaredActions(manifest["actions"]),
          source: .enableAwaitingApproval(appId: item.id),
          money: NativeMoneyChoice(requested: manifest["permissions"]),
          reason: reason,
          plain: Self.plainLines(detail["permissionsPlain"])
        )
        return
      }
      var body: [String: JSONValue] = ["action": .string(action)]
      if keepData { body["keepData"] = .bool(true) }
      _ = try await scope.client.send(CoreRequest<JSONValue>(
        method: .post, path: ["api", "apps", "v2", item.id, "lifecycle"], body: JSONValue.object(body)
      ), serverMessages: true)
      uninstallingItem = nil
      await loadRegistry()
      await onChanged()
    } catch {
      errorMessage = error.localizedDescription
    }
  }

  private func openPendingPermissionReview(for item: RegistryItem) async {
    guard !busy else { return }
    busy = true
    errorMessage = nil
    defer { busy = false }
    do {
      let perms = try await scope.client.send(
        CoreRequest<JSONValue>(method: .get, path: ["api", "apps", "v2", item.id, "permissions"])
      )
      guard case .array(let reqs) = perms["requests"],
            let pending = reqs.first(where: { ($0["status"]?.stringValue ?? "pending") == "pending" }),
            let grantId = pending["grantId"]?.stringValue else {
        await loadRegistry()
        return
      }
      let requested = pending["requested"] ?? pending["permissions"] ?? .object([:])
      reviewingPermissionGrowth = PendingPermissionReview(
        appId: item.id,
        appName: item.name,
        grantId: grantId,
        reason: pending["reason"]?.stringValue ?? "",
        stagedDigest: pending["stagedSnapshotSha256"]?.stringValue,
        requested: requested,
        permissionsLines: Self.extractPermissions(requested),
        agentQuotaLine: Self.extractAgentQuota(requested),
        money: NativeMoneyChoice(requested: requested, approved: perms["approved"]),
        plain: Self.plainLines(pending["plain"])
      )
    } catch {
      errorMessage = error.localizedDescription
    }
  }

  private func decidePermissionGrowth(_ review: PendingPermissionReview, approve: Bool) async {
    guard !busy else { return }
    busy = true
    errorMessage = nil
    defer { busy = false }
    do {
      let decided = try await scope.client.send(CoreRequest<JSONValue>(
        method: .post, path: ["api", "apps", "v2", review.appId, "permissions", "decide"],
        body: JSONValue.object(["grantId": .string(review.grantId), "approve": .bool(approve), "permissions": review.requested])
      ), serverMessages: true)
      if approve { try await review.money.save(scope.client, appId: review.appId, approved: decided["approvedPermissions"]) }
      reviewingPermissionGrowth = nil
      await loadRegistry()
      await onChanged()
    } catch {
      errorMessage = error.localizedDescription
    }
  }

  private func runPrePublishExport(_ item: RegistryItem) async {
    exportingItem = item
    exportLintFindings = []
    exportOutputPath = nil
    exportBundleData = nil
    exportPathCopied = false
    exportBusy = true
    errorMessage = nil
    defer { exportBusy = false }

    do {
      let exported = try await scope.client.send(CoreRequest<JSONValue>(
        method: .post, path: ["api", "apps", "v2", item.id, "export"], body: JSONValue.object([:])
      ), serverMessages: true)
      let parsed = try Self.parseExportResult(exported)
      exportLintFindings = parsed.findings
      exportOutputPath = parsed.outputPath
      exportBundleData = parsed.bundleData
      if parsed.findings.isEmpty && parsed.bundleData == nil {
        exportLintFindings = [sessionText("store_export_empty")]
      }
    } catch {
      exportLintFindings = [error.localizedDescription]
    }
  }

  private func saveExportedBundle(item: RegistryItem, data: Data) {
    let panel = NSSavePanel()
    panel.nameFieldStringValue = "\(item.id)-\(item.version).supamecpkg"
    if panel.runModal() == .OK, let dest = panel.url {
      do {
        try data.write(to: dest, options: .atomic)
        exportingItem = nil
      } catch {
        exportLintFindings = [error.localizedDescription]
      }
    }
  }
}
