import SupaMecAPI
import SwiftUI

/// The card under a chief message about a finished app: its page, what it asks for, and the owner's decision.
@MainActor
struct ChiefBuiltAppCard: View {
  let preview: SessionMessage.AppPreview
  let session: SessionRecord
  let context: SessionContext

  private typealias Store = NativeUnifiedStoreHeaderAndRegistryView

  @Environment(\.colorScheme) private var appearance
  @State private var loaded: JSONValue?
  @State private var page: NativeSurfacePayload?
  @State private var money: NativeMoneyChoice?
  @State private var reason: String?
  @State private var busy = false
  @State private var failure: String?

  var body: some View {
    VStack(alignment: .leading, spacing: 8) {
      ChiefInlineAppPreviewCardView(
        preview: ChiefInlineAppPreviewItem(
          appId: preview.appId, sessionId: nil, title: preview.name, summary: preview.description, tabs: preview.tabs.map(\.title)
        ),
        sessions: context.navigation.rows
      ) { context.navigation.open($0) }
      if let page {
        NativeSandbox(
          surface: page, session: previewSession, activeTabId: page.tabId, dark: appearance == .dark, dataPushEvent: nil,
          ready: {}, failed: { self.page = nil }, onSelectTab: { _ in }, onRequestEdit: { _ in },
          onRpc: { _, _ in throw CoreError.forbidden }, submit: { _ in throw CoreError.forbidden }
        )
        .id(page.digest)
        .frame(height: 300)
        .clipShape(RoundedRectangle(cornerRadius: 10))
        .overlay(RoundedRectangle(cornerRadius: 10).stroke(Theme.ink.opacity(0.2)))
      }
      if let approval = loaded?["approval"], approval["snapshotSha256"]?.stringValue != nil { request(approval) }
      if let failure { NativeMarketFailure(message: failure) }
    }
    .task(id: preview) { await load() }
  }

  @ViewBuilder private func request(_ approval: JSONValue) -> some View {
    let permissions = Store.extractPermissions(approval["permissions"])
    if let reason, !reason.isEmpty { Text(verbatim: reason).font(Theme.font(12)) }
    Text(sessionText("package_permissions")).font(Theme.font(12.5, .semibold))
    if permissions.isEmpty {
      Text(sessionText("package_no_permissions")).font(Theme.font(12)).foregroundStyle(.secondary)
    }
    ForEach(permissions, id: \.self) { Text(verbatim: "• " + $0).font(.system(.caption, design: .monospaced)) }
    if let money { NativeMoneyDomainToggles(choice: money) }
    if let quota = Store.extractAgentQuota(approval["permissions"]) {
      Text(verbatim: quota).font(.system(.caption, design: .monospaced))
    }
    ForEach(Store.extractDeclaredActions(approval["actions"])) { action in
      Text(verbatim: [action.title, action.kind, action.defaultAutonomy, action.limitsDescription].compactMap { $0 }.joined(separator: " · "))
        .font(Theme.font(12)).foregroundStyle(action.involvesMoney ? .orange : .secondary)
    }
    HStack(spacing: 8) {
      Spacer()
      Button(sessionText("appsurf_perm_deny")) { Task { await decide(approval, approve: false) } }
      Button(sessionText(approval["kind"]?.stringValue == "install" ? "store_approve_install_btn" : "appsurf_perm_approve")) {
        Task { await decide(approval, approve: true) }
      }
      .buttonStyle(.borderedProminent)
    }
    .controlSize(.small)
    .disabled(busy)
  }

  /// The page is shown as an app, but nothing answers it: it has no worker, network or stored data before approval.
  private var previewSession: SessionRecord {
    var app = session
    app.kind = .app
    app.surface = "ui://" + preview.appId
    return app
  }

  private func load() async {
    let query = preview.grantId.map { [URLQueryItem(name: "grant", value: $0)] } ?? []
    do {
      let raw = try await context.client.send(CoreRequest<JSONValue>(
        method: .get, path: ["api", "apps", "v2", preview.appId, "preview"], query: query
      ))
      let approval = raw["approval"]
      if approval?["kind"]?.stringValue == "update" {
        let state = try await context.client.send(CoreRequest<JSONValue>(
          method: .get, path: ["api", "apps", "v2", preview.appId, "permissions"]
        ))
        money = NativeMoneyChoice(requested: approval?["permissions"], approved: state["approved"])
        if case .array(let requests) = state["requests"] {
          reason = requests.first { $0["grantId"] == approval?["grantId"] }?["reason"]?.stringValue
        }
      } else {
        money = NativeMoneyChoice(requested: approval?["permissions"])
        reason = nil
      }
      loaded = raw
      let surface: [String: JSONValue] = [
        "appId": .string(preview.appId), "tabId": raw["activeTabId"] ?? .null, "resource": raw["previewResource"] ?? .null,
        "html": raw["previewHtml"] ?? .null, "digest": raw["snapshotSha256"] ?? .null, "tabs": raw["tabs"] ?? .array([]),
        "actions": .array([]),
      ]
      page = try NativeSurfacePayload.parse(
        from: CoreJSON.encode(JSONValue.object(surface)), expectedSurface: "ui://" + preview.appId,
        expectedAppId: preview.appId, forceV2: true
      )
    } catch {
      // A refused app or a decided update has no preview any more. The message above still says what happened.
      loaded = nil
      page = nil
    }
  }

  private func decide(_ approval: JSONValue, approve: Bool) async {
    guard !busy, let money, let digest = approval["snapshotSha256"]?.stringValue else { return }
    busy = true
    failure = nil
    defer { busy = false }
    let path: [String], body: [String: JSONValue]
    let updating = approval["kind"]?.stringValue == "update"
    if updating {
      path = ["permissions", "decide"]
      body = ["grantId": approval["grantId"] ?? .null, "approve": .bool(approve)]
    } else {
      path = ["lifecycle"]
      body = approve
        ? ["action": .string("enable"), "approvedDigest": .string(digest), "moneyDomains": .array(money.tickedDomains.map(JSONValue.string))]
        : ["action": .string("uninstall")]
    }
    do {
      let decided = try await context.client.send(CoreRequest<JSONValue>(
        method: .post, path: ["api", "apps", "v2", preview.appId] + path, body: JSONValue.object(body)
      ), serverMessages: true)
      if updating, approve { try await money.save(context.client, appId: preview.appId, approved: decided["approvedPermissions"]) }
      await context.refresh()
    } catch {
      failure = error.localizedDescription
    }
    await load()
  }
}
