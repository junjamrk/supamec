import Foundation
import SupaMecAPI
import SwiftUI

/// Full-Bleed Multi-Tab Hot-Reload Custom App Surface (`H3`, `H4`, `H7`, `H8`, `Q107`, `Q113`):
/// - Fills 100% of the right-hand stage (no cramped 372pt box, no chat box inside the app per `Q107`).
/// - Multi-tab switcher bar, `<2s` automatic hot-reload on SSE events, and top-bar `"改这个"` (`Modify with Chief`) button.
/// - Queued, leak-free native host confirmation sheets for real-money actions (`OutboundGate`) and runtime `permissions.request`.
@MainActor
public struct NativePackageSurface: View {
  let context: SessionContext
  let session: SessionRecord
  @Environment(\.colorScheme) private var appearance

  @State var content: NativeSurfacePayload?
  @State var activeTabId: String?
  @State var rows: [NativeSurfaceActionRow] = []
  @State var pendingPermissionRequests: [JSONValue] = []
  @State var approvedPermissions: JSONValue?
  @State var showActionsDrawer = false
  @State var hotReloadedBanner = false
  @State var failure = false
  @State var ready = false
  @State var notice: String?
  @State var updating = false
  @State var deciding: String?
  @State var revision = UUID()
  @State var lastHotReloadRev = ""
  @State var acknowledged: Set<String> = []
  @State var dataPushEvent: (seq: Int, json: String)?
  @State var pushSeq = 0
  @State var sseTasks: [String: Task<Void, Never>] = [:]
  @State var promptQueue: [NativeHostConfirmationPrompt] = []
  @State var activePrompt: NativeHostConfirmationPrompt?
  @State var presentingPrompt: NativeHostConfirmationPrompt?
  @State var isPromptSheetDismissing = false
  @State var promptAckChecked = false
  @State var disappeared = false

  public init(context: SessionContext, session: SessionRecord) {
    self.context = context
    self.session = session
  }

  var active: Bool {
    guard !disappeared, !context.desk.privacyMasked else { return false }
    guard let current = context.navigation.current else { return false }
    return current.id == session.id && current.owner == session.owner
      && current.kind == .app && current.surface == session.surface
  }

  var resolvedAppId: String {
    if let id = content?.appId, !id.isEmpty { return id }
    if let pack = session.packId, !pack.isEmpty { return pack }
    if session.surface.hasPrefix("ui://") {
      return String(session.surface.dropFirst(5).split(separator: "/").first ?? Substring(session.id))
    }
    return session.id
  }

  private var hasActionHistoryOrDeclarations: Bool {
    guard let content else { return !rows.isEmpty }
    return !content.actions.isEmpty || !rows.isEmpty
  }

  public var body: some View {
    VStack(spacing: 0) {
      topBar
      Divider()
      if !pendingPermissionRequests.isEmpty {
        permissionGrowthBanner
        Divider()
      }
      HStack(spacing: 0) {
        ZStack {
          if let stopped = session.stopped {
            stoppedNotice(stopped)
          } else if failure {
            VStack(spacing: 12) {
              Text(sessionText("package_surface_failed"))
              Button(sessionText("tree_retry")) { Task { await load() } }.buttonStyle(.bordered)
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
          } else if let content {
            NativeSandbox(
              surface: content,
              session: session,
              activeTabId: activeTabId,
              dark: appearance == .dark,
              dataPushEvent: dataPushEvent,
              ready: {
                ready = true
                if content.isV2 { ensureLiveEventStream(appId: resolvedAppId, topic: "*") }
              },
              failed: { failure = true },
              onSelectTab: { tabId in
                activeTabId = tabId
                Task { await reloadTabIfNeeded(tabId) }
              },
              onRequestEdit: { note in jumpToChief(note: note) },
              onRpc: { toolName, args in try await handleBridgeRpc(toolName: toolName, args: args) },
              submit: { proposal in try await handleActionProposal(proposal) }
            )
            .id("\(content.digest):\(content.revisionTag):\(content.resource):\(appearance == .dark ? "dark" : "light"):\(L10n.isEnglish)")
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .overlay { if !ready { progress } }
            .accessibilityLabel(sessionText("package_surface"))
          } else {
            progress.frame(maxWidth: .infinity, maxHeight: .infinity)
          }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)

        if showActionsDrawer, let content, hasActionHistoryOrDeclarations {
          Divider()
          actionsDrawer(content: content).frame(width: 340)
        }
      }
      .frame(maxWidth: .infinity, maxHeight: .infinity)
    }
    .frame(maxWidth: .infinity, maxHeight: .infinity)
    .task(id: "\(session.id):\(session.stopped?.rawValue ?? "")") {
      disappeared = false
      if session.stopped == nil {
        await load()
      } else {
        cancelAllStreams()
        content = nil
      }
    }
    .onDisappear {
      disappeared = true
      cancelAllStreams()
      drainAllPrompts()
      revision = UUID()
      acknowledged.removeAll()
    }
    .sheet(item: $activePrompt, onDismiss: { handlePromptSheetDismissed() }) { prompt in
      VStack(alignment: .leading, spacing: 12) {
        Text(verbatim: prompt.title).font(.title3.bold())
        if let badge = prompt.badgeText { NativeMarketPill(text: badge, color: .orange) }
        if !prompt.summary.isEmpty {
          Text(verbatim: prompt.summary).font(.callout).foregroundStyle(.secondary)
        }
        ScrollView {
          Text(verbatim: prompt.jsonPreview)
            .font(.system(.caption, design: .monospaced))
            .textSelection(.enabled)
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .frame(maxHeight: 160)
        .padding(8)
        .background(Color(nsColor: .textBackgroundColor), in: RoundedRectangle(cornerRadius: 8))

        if prompt.requiresAck {
          Toggle(sessionText("package_acknowledge"), isOn: $promptAckChecked).toggleStyle(.checkbox)
        }
        if let money = prompt.money { NativeMoneyDomainToggles(choice: money) }
        HStack {
          Spacer()
          Button(sessionText("appsurf_perm_deny")) {
            prompt.resolve(false)
            isPromptSheetDismissing = true
            activePrompt = nil
          }
          Button(prompt.confirmLabel) {
            prompt.resolve(true)
            isPromptSheetDismissing = true
            activePrompt = nil
          }
          .buttonStyle(.borderedProminent)
          .disabled(prompt.requiresAck && !promptAckChecked)
        }
      }
      .padding(20)
      .frame(width: 460)
    }
  }

  /// Core stopped the app. After a crash the owner can start it again; changed files need a reinstall from the market.
  private func stoppedNotice(_ reason: SessionRecord.Stopped) -> some View {
    VStack(spacing: 12) {
      Text(sessionText("app_stopped_" + reason.rawValue)).multilineTextAlignment(.center)
      if let notice { Text(verbatim: notice).foregroundStyle(.red).font(.callout) }
      if reason == .repeatedCrash {
        Button(sessionText("package_enable")) { Task { await enable() } }.buttonStyle(.bordered).disabled(updating)
      } else {
        Button(sessionText("settings_market")) { context.navigation.showMarket() }.buttonStyle(.bordered)
      }
    }
    .padding(20)
    .frame(maxWidth: .infinity, maxHeight: .infinity)
  }

  private func enable() async {
    updating = true
    defer { updating = false }
    do {
      _ = try await context.client.send(CoreRequest<JSONValue>(
        method: .post, path: ["api", "apps", "v2", resolvedAppId, "lifecycle"], body: JSONValue.object(["action": .string("enable")])
      ), serverMessages: true)
      notice = nil
      await context.refresh()
    } catch {
      notice = error.localizedDescription
    }
  }

  private var permissionGrowthBanner: some View {
    HStack(spacing: 10) {
      Image(systemName: "exclamationmark.shield.fill").foregroundStyle(.orange)
      Text(sessionText("package_perm_growth_banner"))
        .font(Theme.font(12.5, .semibold))
      Spacer()
      Button(sessionText("package_perm_review_btn")) {
        Task { await reviewPendingPermissionGrowth() }
      }
      .buttonStyle(.borderedProminent)
      .controlSize(.small)
      .accessibilityIdentifier("appSurface.reviewPermGrowth")
    }
    .padding(.horizontal, 16)
    .padding(.vertical, 8)
    .background(Color.orange.opacity(0.14))
  }

  private var topBar: some View {
    let tabs = content?.tabs ?? []
    return HStack(spacing: 8) {
      if tabs.isEmpty {
        NativeRoomPill(text: sessionText("conv_sandbox"), tone: Theme.green)
      } else {
        ForEach(tabs) { tab in
          let isSelected = activeTabId == tab.id
          Button {
            activeTabId = tab.id
            Task { await reloadTabIfNeeded(tab.id) }
          } label: {
            Text(verbatim: tab.title)
              .font(Theme.font(12, isSelected ? .bold : .medium))
              .foregroundStyle(isSelected ? Theme.surface : Theme.ink)
              .padding(.horizontal, 11)
              .frame(height: 26)
              .background(isSelected ? Theme.ink : Theme.ink.opacity(0.06), in: Capsule())
          }
          .buttonStyle(.plain)
        }
      }

      Spacer(minLength: 8)

      if hotReloadedBanner {
        Badge(text: "⚡ " + sessionText("appsurf_hot_reloaded"), foreground: Theme.green, background: Theme.green.opacity(0.14))
      }

      if content != nil && hasActionHistoryOrDeclarations {
        let actionableCount = rows.filter {
          $0.waitsForOwner || $0.state == .scheduledAutoUndo || $0.state == .executing
        }.count
        Button(sessionText("appsurf_actions_drawer", ["n": String(actionableCount > 0 ? actionableCount : rows.count)])) {
          showActionsDrawer.toggle()
          if showActionsDrawer { Task { await history() } }
        }
        .buttonStyle(.bordered)
        .controlSize(.small)
      }

      Button {
        jumpToChief(note: nil)
      } label: {
        Label(sessionText("appsurf_modify_chief"), systemImage: "pencil")
      }
      .buttonStyle(.borderedProminent)
      .tint(Theme.ink)
      .controlSize(.small)
      .accessibilityIdentifier("appSurface.modifyWithChief")
    }
    .padding(.horizontal, 16)
    .padding(.vertical, 8)
    .background(Theme.surface)
  }

  private func jumpToChief(note: String?) {
    context.navigation.modifyWithChief(
      ChiefSurfaceFocusTarget(
        kind: "app", targetId: resolvedAppId, title: sessionCatalogLabel(session.title),
        activeTabId: content?.tabs.first { $0.id == activeTabId }?.title ?? activeTabId, stateSummary: note, editAppRequested: true
      )
    )
  }

  private var progress: some View {
    ProgressView(sessionText("package_surface_loading")).controlSize(.small)
  }

  private func actionsDrawer(content: NativeSurfacePayload) -> some View {
    ScrollView {
      VStack(alignment: .leading, spacing: 12) {
        HStack {
          Text(sessionText("package_history")).font(.headline)
          Spacer()
          Button(sessionText("package_refresh")) { Task { await history() } }
            .buttonStyle(.link).disabled(updating || deciding != nil)
        }
        if let notice {
          Text(verbatim: notice).foregroundStyle(.red).font(.callout)
        } else if !updating && rows.isEmpty {
          Text(sessionText("package_empty")).foregroundStyle(.secondary)
        }
        ForEach(rows) { row in
          card(row, declaration: content.actions.first(where: { $0.id == row.action }))
        }
      }
      .padding(14)
    }
    .background(Color(nsColor: .windowBackgroundColor))
  }

  private func card(_ row: NativeSurfaceActionRow, declaration: NativeSurfaceAction?) -> some View {
    let checked = acknowledged.contains(row.id)
    let isPending = row.state == .pendingApproval
    let canApprove = declaration != nil && isPending
    let badgeColor: Color = {
      switch row.state {
      case .approved: return .green
      case .executing: return Theme.agent
      case .pendingApproval, .unknown, .scheduledAutoUndo: return .orange
      case .rejected: return .secondary
      }
    }()
    return VStack(alignment: .leading, spacing: 8) {
      HStack {
        Text(verbatim: row.statusBadge).font(.callout.bold()).foregroundStyle(badgeColor)
        Text(verbatim: row.action).font(.headline)
        Spacer()
        if let amt = row.amountLabel { NativeMarketPill(text: amt, color: .orange) }
      }
      Text(verbatim: row.argsJSON).font(.caption2.monospaced()).textSelection(.enabled)
      if let reason = row.reason, !reason.isEmpty {
        Text(verbatim: reason).font(.caption).foregroundStyle(.secondary)
      }
      if row.state == .unknown {
        Text(sessionText("package_unknown_note")).font(.caption.bold())
        if let sent = row.sentWrite {
          Text(verbatim: "\(sessionText("package_sent_write")) · \(sent)").font(.caption2.monospaced()).textSelection(.enabled)
          Text(sessionText("package_unknown_blocks")).font(.caption)
        }
      }
      if !row.redLines.isEmpty {
        VStack(alignment: .leading, spacing: 4) {
          Label(sessionText("package_red_lines"), systemImage: "exclamationmark.shield").font(.caption.bold())
          ForEach(row.redLines, id: \.self) { code in Text(verbatim: code).font(.caption2.monospaced()) }
          if canApprove {
            Toggle(sessionText("package_acknowledge"), isOn: Binding(
              get: { acknowledged.contains(row.id) },
              set: { on in if on { acknowledged.insert(row.id) } else { acknowledged.remove(row.id) } }
            ))
            .toggleStyle(.checkbox)
          }
        }
        .padding(8)
        .background(Color.orange.opacity(0.1), in: RoundedRectangle(cornerRadius: 8))
      }
      if isPending {
        HStack {
          Button(sessionText("conv_reject")) { Task { await decide(row, approve: false) } }
          Spacer()
          if canApprove {
            Button(sessionText(row.redLines.isEmpty ? "package_approve" : "package_approve_red_lines")) {
              Task { await decide(row, approve: true) }
            }
            .buttonStyle(.borderedProminent)
            .disabled(!row.redLines.isEmpty && !checked)
          }
        }
        .controlSize(.small)
        .disabled(deciding != nil)
      } else if row.state == .unknown {
        HStack {
          Button(sessionText("package_did_not_happen")) { Task { await settle(row, happened: false) } }
          Spacer()
          Button(sessionText("package_happened")) { Task { await settle(row, happened: true) } }
        }
        .controlSize(.small)
        .disabled(deciding != nil)
      } else if row.state == .scheduledAutoUndo, row.isV2 {
        HStack {
          Spacer()
          Button(sessionText("brain_undo"), role: .destructive) {
            Task { await cancelScheduledUndo(row) }
          }
          .controlSize(.small)
          .disabled(deciding != nil)
        }
      }
    }
    .padding(12)
    .background(Color.primary.opacity(0.04), in: RoundedRectangle(cornerRadius: 12))
  }

  // MARK: Surface Loading, Action Proposals & Decisions

  func load(tab: String? = nil) async {
    drainAllPrompts()
    let token = UUID()
    revision = token
    failure = false
    ready = false
    let query = tab.map { [URLQueryItem(name: "tab", value: $0)] } ?? []
    let candidateAppId = resolvedAppId
    do {
      let (data, _) = try await context.client.data(
        CoreRequest<JSONValue>(method: .get, path: ["api", "sessions", session.id, "surface"], query: query)
      )
      let parsed = try NativeSurfacePayload.parse(
        from: data, expectedSurface: session.surface, expectedAppId: candidateAppId, forceV2: false
      )
      guard active, revision == token, !Task.isCancelled else { return }
      content = parsed
      if let tabId = parsed.tabId, !tabId.isEmpty {
        activeTabId = tabId
      } else if activeTabId == nil || !parsed.tabs.contains(where: { $0.id == activeTabId }) {
        activeTabId = parsed.tabs.first(where: \.isDefault)?.id ?? parsed.tabs.first?.id
      }
      await history()
      if parsed.isV2 {
        await refreshPendingPermissionGrowth(appId: parsed.appId ?? candidateAppId, expectedRevision: token)
      } else {
        pendingPermissionRequests = []
      }
    } catch {
      guard revision == token, !Task.isCancelled else { return }
      failure = true
      // Opening an app whose files changed stops it. The refreshed row then carries the reason.
      await context.refresh()
    }
  }

  func reloadTabIfNeeded(_ tabId: String) async {
    guard let content, content.tabId != tabId else { return }
    if let selected = content.tabs.first(where: { $0.id == tabId }), !selected.hasInlineHtml {
      await load(tab: tabId)
    }
  }

  func handleActionProposal(_ proposal: [String: JSONValue]) async throws -> [String: JSONValue] {
    let callerRevision = revision
    guard active, ready, let surface = content,
          let actionId = proposal["action"]?.stringValue,
          let digest = proposal["digest"]?.stringValue, surface.digest == digest,
          let decl = surface.actions.first(where: { $0.id == actionId }) else {
      throw CoreError.badResponse
    }
    let inputObj = proposal["input"] ?? .object([:])

    if surface.isV2 {
      var v2Invoke: [String: JSONValue] = ["actionId": .string(actionId), "args": inputObj]
      if let amt = proposal["structuredAmount"] { v2Invoke["structuredAmount"] = amt }
      let v2Res = try await context.client.send(CoreRequest<JSONValue>(
        method: .post, path: ["api", "apps", "v2", resolvedAppId, "actions", "invoke"], body: JSONValue.object(v2Invoke)
      ), serverMessages: true)

      guard let outcome = v2Res["outcome"]?.stringValue else { throw CoreError.badResponse }
      if outcome == "pending_owner_approval", let logId = v2Res["actionLogId"]?.stringValue {
        let redLines: [String] = {
          if case .array(let arr) = v2Res["redLines"] ?? v2Res["result"]?["redLines"] { return arr.compactMap(\.stringValue) }
          return decl.involvesMoney ? ["money_or_financial_order"] : []
        }()
        let isMoney = decl.involvesMoney || redLines.contains("money_or_financial_order")
        let simulatedPaper: Bool = {
          if case .bool(true) = v2Res["simulatedPaperExecution"] { return true }
          return !isMoney && decl.tradingMode == "paper_simulation"
        }()
        let curSuffix = decl.currency.map { " \($0)" } ?? ""
        let maxAct = decl.maxAmountPerAction.map { String(format: "%.2f", $0) + curSuffix } ?? "—"
        let maxDay = decl.maxDailyAmount.map { String(format: "%.2f", $0) + curSuffix } ?? "—"
        var summaryParts: [String] = []
        if isMoney || decl.maxAmountPerAction != nil || decl.maxDailyAmount != nil {
          summaryParts.append(sessionText("appsurf_money_limit_note", ["maxAction": maxAct, "maxDaily": maxDay]))
        }
        if redLines.contains("money_or_financial_order") { summaryParts.append(sessionText("appsurf_red_money")) }
        if redLines.contains("business_write"), !isMoney { summaryParts.append(sessionText("appsurf_red_write")) }
        let asks: [String] = {
          if case .array(let lines) = v2Res["asks"] { return lines.compactMap(\.stringValue) }
          return []
        }()
        var previewPayload: [String: JSONValue] = ["actionId": .string(actionId), "args": inputObj]
        if let amt = proposal["structuredAmount"] { previewPayload["structuredAmount"] = amt }

        let ok = await requestHostConfirmation(
          expectedRevision: callerRevision,
          title: isMoney ? sessionText("appsurf_money_confirm_title") : decl.title,
          badge: isMoney ? sessionText("appsurf_money_live_badge") : (simulatedPaper ? sessionText("appsurf_money_paper_badge") : nil),
          summary: summaryParts.joined(separator: "\n"),
          jsonPreview: asks.isEmpty ? NativeSurfacePayload.prettyJSON(.object(previewPayload)) : asks.joined(separator: "\n"),
          confirmLabel: sessionText((isMoney || !redLines.isEmpty) ? "package_approve_red_lines" : "package_approve"),
          requiresAck: isMoney || !redLines.isEmpty
        )
        let shouldApprove = ok && active && revision == callerRevision
        let decided = try await context.client.send(CoreRequest<JSONValue>(
          method: .post, path: ["api", "apps", "v2", resolvedAppId, "actions", logId, "decision"],
          body: JSONValue.object([
            "decision": .string(shouldApprove ? "approve" : "reject"),
            "acknowledgedRedLines": .bool(shouldApprove && (isMoney || !redLines.isEmpty)),
          ])
        ), serverMessages: true)
        await history()
        return NativeSurfaceActionRow.mapV2ActionResponse(decided, fallbackId: logId)
      }

      await history()
      if outcome == "scheduled_auto_undo" { showActionsDrawer = true }
      return NativeSurfaceActionRow.mapV2ActionResponse(v2Res, fallbackId: proposal["requestId"]?.stringValue ?? UUID().uuidString)
    }

    let reqId = proposal["requestId"] ?? .string(UUID().uuidString.lowercased())
    let result = try await context.client.send(CoreRequest<JSONValue>(
      method: .post, path: ["api", "sessions", session.id, "actions"],
      body: JSONValue.object(["action": .string(actionId), "input": inputObj, "digest": .string(digest), "requestId": reqId])
    ), serverMessages: true)
    await history()
    if rows.contains(where: { $0.state == .pendingApproval }) { showActionsDrawer = true }
    return ["id": result["id"] ?? reqId, "status": result["status"] ?? .string("pending")]
  }

  func history(message: String? = nil) async {
    guard active, let surface = content else { return }
    updating = true
    defer { updating = false }
    do {
      if surface.isV2 {
        let res = try await context.client.send(CoreRequest<JSONValue>(
          method: .get, path: ["api", "apps", "v2", resolvedAppId, "actions"]
        ))
        guard active else { return }
        if case .array(let items) = res["items"] {
          rows = items.compactMap(NativeSurfaceActionRow.parseV2).sorted(by: NativeSurfaceActionRow.sort)
        } else {
          rows = []
        }
      } else {
        let result = try await context.client.send(CoreAPI.getSessionActions(sessionId: session.id))
        guard active else { return }
        rows = result.items.map(NativeSurfaceActionRow.fromV1).sorted(by: NativeSurfaceActionRow.sort)
      }
      if rows.contains(where: \.waitsForOwner) { showActionsDrawer = true }
      notice = message
    } catch {
      notice = message ?? sessionText("package_history_failed")
    }
  }

  private func decide(_ row: NativeSurfaceActionRow, approve: Bool) async {
    let checked = acknowledged.contains(row.id)
    let stillDeclared = content?.actions.contains(where: { $0.id == row.action }) == true
    guard active, !updating, deciding == nil, row.state == .pendingApproval,
          !approve || (stillDeclared && (row.redLines.isEmpty || checked)) else { return }
    deciding = row.id
    defer { deciding = nil }
    do {
      if row.isV2 {
        _ = try await context.client.send(CoreRequest<JSONValue>(
          method: .post, path: ["api", "apps", "v2", resolvedAppId, "actions", row.id, "decision"],
          body: JSONValue.object([
            "decision": .string(approve ? "approve" : "reject"),
            "acknowledgedRedLines": .bool(approve && (!row.redLines.isEmpty || checked)),
          ])
        ), serverMessages: true)
      } else {
        let body = DecideSessionActionBody(decision: approve ? .approve : .reject, acknowledgedRedLines: approve && checked)
        _ = try await context.client.send(CoreAPI.decideSessionAction(sessionId: session.id, actionId: row.id, body))
      }
      await history()
    } catch {
      await history(message: error.localizedDescription)
    }
  }

  private func settle(_ row: NativeSurfaceActionRow, happened: Bool) async {
    guard active, row.state == .unknown, deciding == nil else { return }
    deciding = row.id
    defer { deciding = nil }
    do {
      _ = try await context.client.send(CoreRequest<JSONValue>(
        method: .post, path: ["api", "apps", "v2", resolvedAppId, "actions", row.id, "decision"],
        body: JSONValue.object(["decision": .string(happened ? "happened" : "did_not_happen")])
      ), serverMessages: true)
      await history()
    } catch {
      await history(message: error.localizedDescription)
    }
  }

  private func cancelScheduledUndo(_ row: NativeSurfaceActionRow) async {
    guard active, row.isV2, row.state == .scheduledAutoUndo, deciding == nil else { return }
    deciding = row.id
    defer { deciding = nil }
    do {
      let res = try await context.client.send(CoreRequest<JSONValue>(
        method: .post, path: ["api", "apps", "v2", resolvedAppId, "actions", row.id, "cancel"], body: JSONValue.object([:])
      ), serverMessages: true)
      let outcome = res["outcome"]?.stringValue ?? "denied"
      let outcomeMessage: String? = outcome == "denied"
        ? nil
        : (res["reason"]?.stringValue ?? res["result"]?["error"]?.stringValue ?? outcome)
      await history(message: outcomeMessage)
    } catch {
      await history(message: error.localizedDescription)
    }
  }
}
