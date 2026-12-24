import Foundation
import SwiftUI
import SupaMecAPI
@preconcurrency import WebKit

struct NativeSurfaceAction: Identifiable, Equatable, Sendable {
  let id: String
  let title: String
  let description: String
  let kind: String
  let defaultAutonomy: String
  let involvesMoney: Bool
  let tradingMode: String
  let currency: String?
  let maxAmountPerAction: Double?
  let maxDailyAmount: Double?

  static func parse(_ raw: JSONValue) -> NativeSurfaceAction? {
    guard let id = raw["id"]?.stringValue, !id.isEmpty, id.count <= 128 else { return nil }
    let title = raw["title"]?.stringValue ?? id
    let description = raw["description"]?.stringValue ?? ""
    let kind = raw["kind"]?.stringValue ?? "local_state"
    let autonomy = raw["defaultAutonomy"]?.stringValue ?? raw["defaultLevel"]?.stringValue ?? "ask"
    let monetary = raw["monetary"]
    let involvesMoney: Bool = {
      if case .bool(true) = monetary?["involvesMoney"] { return true }
      return monetary?["risk"]?.stringValue == "money"
    }()
    let tradingMode = monetary?["tradingMode"]?.stringValue
      ?? (kind == "order" ? "paper_simulation" : "none")
    let currency = monetary?["currency"]?.stringValue
    let maxAct: Double? = {
      if case .number(let n) = monetary?["maxAmountPerAction"], n.isFinite { return n }
      return nil
    }()
    let maxDay: Double? = {
      if case .number(let n) = monetary?["maxDailyAmount"], n.isFinite { return n }
      return nil
    }()
    return NativeSurfaceAction(
      id: id, title: title, description: description, kind: kind,
      defaultAutonomy: autonomy, involvesMoney: involvesMoney, tradingMode: tradingMode,
      currency: currency, maxAmountPerAction: maxAct, maxDailyAmount: maxDay
    )
  }
}

struct NativeSurfaceTab: Identifiable, Equatable, Sendable {
  let id: String
  let title: String
  let isDefault: Bool
  let hasInlineHtml: Bool
}

struct NativeSurfacePayload: Sendable {
  static let maxRenderedHtmlBytes = 4 * 1024 * 1024

  let isV2: Bool
  let appId: String?
  let tabId: String?
  let resource: String
  let html: String
  let digest: String
  let revisionTag: String
  let tabs: [NativeSurfaceTab]
  let actions: [NativeSurfaceAction]
  let rawJSON: JSONValue

  static func prettyJSON(_ val: JSONValue) -> String {
    guard let encoded = try? CoreJSON.encode(val),
          let obj = try? JSONSerialization.jsonObject(with: encoded, options: [.fragmentsAllowed]),
          JSONSerialization.isValidJSONObject(obj),
          let pretty = try? JSONSerialization.data(withJSONObject: obj, options: [.prettyPrinted, .sortedKeys]) else {
      let raw = (try? CoreJSON.encode(val)) ?? Data("{}".utf8)
      return String(decoding: raw, as: UTF8.self)
    }
    return String(decoding: pretty, as: UTF8.self)
  }

  static func matchesResource(_ resource: String, expectedSurface: String, expectedAppId: String) -> Bool {
    guard resource.hasPrefix("ui://"), expectedSurface.hasPrefix("ui://") else { return false }
    if resource == expectedSurface || resource.hasPrefix(expectedSurface + "/") { return true }
    guard !expectedAppId.isEmpty else { return false }
    let appBase = "ui://\(expectedAppId)"
    return resource == appBase || resource.hasPrefix(appBase + "/")
  }

  static func parse(from data: Data, expectedSurface: String, expectedAppId: String, forceV2: Bool) throws -> NativeSurfacePayload {
    let raw = try CoreJSON.decode(JSONValue.self, from: data)
    guard let resource = raw["resource"]?.stringValue,
          let html = raw["html"]?.stringValue,
          let digest = raw["digest"]?.stringValue ?? raw["snapshotSha256"]?.stringValue,
          !digest.isEmpty,
          html.utf8.count <= Self.maxRenderedHtmlBytes,
          matchesResource(resource, expectedSurface: expectedSurface, expectedAppId: expectedAppId),
          case .array(let rawActions) = raw["actions"],
          rawActions.count <= 64 else {
      throw CoreError.badResponse
    }

    var parsedActions: [NativeSurfaceAction] = []
    var seenIds = Set<String>()
    for item in rawActions {
      guard let act = NativeSurfaceAction.parse(item), seenIds.insert(act.id).inserted else {
        throw CoreError.badResponse
      }
      parsedActions.append(act)
    }

    let parsedTabs: [NativeSurfaceTab]
    if case .array(let arr) = raw["tabs"] ?? raw["manifest"]?["tabs"] {
      parsedTabs = arr.compactMap { item in
        guard let id = item["id"]?.stringValue, !id.isEmpty,
              let title = item["title"]?.stringValue, !title.isEmpty else { return nil }
        let isDef: Bool = { if case .bool(true) = item["default"] { return true }; return false }()
        return NativeSurfaceTab(id: id, title: title, isDefault: isDef, hasInlineHtml: item["html"]?.stringValue != nil)
      }
    } else {
      parsedTabs = []
    }

    let revTag: String = {
      if let s = raw["revision"]?.stringValue { return s }
      if case .number(let n) = raw["revision"] { return String(Int(n)) }
      return ""
    }()
    let isV2 = forceV2 || raw["protocol"]?.stringValue == "supamec.app.v2" || raw["appId"]?.stringValue != nil

    return NativeSurfacePayload(
      isV2: isV2, appId: raw["appId"]?.stringValue, tabId: raw["tabId"]?.stringValue,
      resource: resource, html: html, digest: digest, revisionTag: revTag,
      tabs: parsedTabs, actions: parsedActions, rawJSON: raw
    )
  }
}

@MainActor
final class NativeHostConfirmationPrompt: Identifiable {
  let id = UUID()
  let surfaceRevision: UUID
  let title: String
  let badgeText: String?
  let summary: String
  let jsonPreview: String
  let confirmLabel: String
  let requiresAck: Bool
  let money: NativeMoneyChoice?
  private let lock = NSLock()
  private nonisolated(unsafe) var continuation: CheckedContinuation<Bool, Never>?

  init(
    surfaceRevision: UUID, title: String, badgeText: String?, summary: String,
    jsonPreview: String, confirmLabel: String, requiresAck: Bool, money: NativeMoneyChoice?,
    continuation: CheckedContinuation<Bool, Never>
  ) {
    self.surfaceRevision = surfaceRevision
    self.title = title
    self.badgeText = badgeText
    self.summary = summary
    self.jsonPreview = jsonPreview
    self.confirmLabel = confirmLabel
    self.requiresAck = requiresAck
    self.money = money
    self.continuation = continuation
  }

  deinit {
    resolve(false)
  }

  nonisolated func resolve(_ approved: Bool) {
    lock.lock()
    let cont = continuation
    continuation = nil
    lock.unlock()
    cont?.resume(returning: approved)
  }
}

struct NativeSurfaceActionRow: Identifiable, Equatable {
  enum StateKind: Equatable {
    case pendingApproval, unknown, scheduledAutoUndo, executing, approved, rejected
  }

  let id: String
  let action: String
  let state: StateKind
  let statusBadge: String
  let argsJSON: String
  let reason: String?
  let redLines: [String]
  let amountLabel: String?
  let createdAt: Int
  let isV2: Bool
  /// The request that left before the outcome was lost.
  var sentWrite: String?

  /// Only the owner can settle these. They open the drawer.
  var waitsForOwner: Bool { state == .pendingApproval || state == .unknown }

  static func sort(_ a: NativeSurfaceActionRow, _ b: NativeSurfaceActionRow) -> Bool {
    if a.waitsForOwner != b.waitsForOwner { return a.waitsForOwner }
    let aUrgent = a.state == .scheduledAutoUndo || a.state == .executing
    let bUrgent = b.state == .scheduledAutoUndo || b.state == .executing
    if aUrgent != bUrgent { return aUrgent }
    return a.createdAt > b.createdAt
  }

  static func mapV2ActionResponse(_ res: JSONValue, fallbackId: String) -> [String: JSONValue] {
    if case .object(var map) = res {
      let idVal = map["actionLogId"] ?? .string(fallbackId)
      map["id"] = idVal
      map["actionLogId"] = idVal
      let out = map["outcome"]?.stringValue ?? "denied"
      let mappedStatus: String
      switch out {
      case "executed": mappedStatus = "approved"
      case "denied": mappedStatus = "rejected"
      default: mappedStatus = out
      }
      map["status"] = .string(mappedStatus)
      return map
    }
    return ["id": .string(fallbackId), "actionLogId": .string(fallbackId), "outcome": .string("denied"), "status": .string("rejected")]
  }

  @MainActor static func parseV2(_ raw: JSONValue) -> NativeSurfaceActionRow? {
    guard let id = raw["actionLogId"]?.stringValue ?? raw["id"]?.stringValue,
          let action = raw["actionId"]?.stringValue ?? raw["action"]?.stringValue else { return nil }
    let outcome = raw["outcome"]?.stringValue ?? raw["status"]?.stringValue ?? "denied"
    let state: StateKind
    let badge: String
    switch outcome {
    case "pending_owner_approval", "pending":
      state = .pendingApproval; badge = sessionText("package_pending")
    case "scheduled_auto_undo":
      state = .scheduledAutoUndo; badge = "⏱ auto_undo"
    case "executing":
      state = .executing; badge = sessionText("package_executing")
    case "unknown":
      state = .unknown; badge = sessionText("package_unknown")
    case "executed", "approved":
      state = .approved; badge = sessionText("package_approved")
    default:
      state = .rejected; badge = sessionText("package_rejected")
    }
    let involvesMoney: Bool = { if case .bool(true) = raw["involvesMoney"] { return true }; return false }()
    var redLines: [String] = []
    if case .array(let rl) = raw["result"]?["redLines"] ?? raw["redLines"] { redLines = rl.compactMap(\.stringValue) }
    if involvesMoney && !redLines.contains("money_or_financial_order") { redLines.append("money_or_financial_order") }
    let reason = raw["result"]?["error"]?.stringValue ?? raw["result"]?["reason"]?.stringValue ?? raw["reason"]?.stringValue
    let amountLabel: String? = {
      if case .number(let amt) = raw["amount"], amt.isFinite {
        let cur = raw["currency"]?.stringValue ?? "USD"
        let paper: Bool = { if case .bool(true) = raw["simulatedPaper"] { return true }; return false }()
        return String(format: "%.2f %@", amt, cur) + (paper ? " (paper)" : "")
      }
      return nil
    }()
    let createdAt: Int = { if case .number(let ts) = raw["createdAt"] { return Int(ts) }; return 0 }()
    return NativeSurfaceActionRow(
      id: id, action: action, state: state, statusBadge: badge,
      argsJSON: NativeSurfacePayload.prettyJSON(raw["args"] ?? raw["input"] ?? .object([:])),
      reason: reason, redLines: redLines, amountLabel: amountLabel, createdAt: createdAt, isV2: true,
      sentWrite: raw["result"]?["_sentWrite"].map { sent in
        "\(sent["method"]?.stringValue ?? "") \(sent["host"]?.stringValue ?? "")\(sent["path"]?.stringValue ?? "")"
      }
    )
  }

  @MainActor static func fromV1(_ item: GetSessionActionsResponse.Item) -> NativeSurfaceActionRow {
    let encoder = JSONEncoder()
    encoder.outputFormatting = [.prettyPrinted, .sortedKeys]
    let jsonText = (try? String(decoding: encoder.encode(item.input), as: UTF8.self)) ?? "{}"
    let st: StateKind = item.status == .pending ? .pendingApproval : item.status == .approved ? .approved : .rejected
    return NativeSurfaceActionRow(
      id: item.id, action: item.action, state: st, statusBadge: sessionText("package_" + item.status.rawValue),
      argsJSON: jsonText, reason: item.reason, redLines: item.redLines, amountLabel: nil, createdAt: item.createdAt, isV2: false
    )
  }
}

/// Full-bleed sandboxed `WKWebView` host for Custom Apps (`H3`, `H4`, `H7`, `H8`, `Q107`, `Q113`).
@MainActor
struct NativeSandbox: NSViewRepresentable {
  let surface: NativeSurfacePayload
  let session: SessionRecord
  let activeTabId: String?
  let dark: Bool
  let dataPushEvent: (seq: Int, json: String)?
  let ready: () -> Void
  let failed: () -> Void
  let onSelectTab: (String) -> Void
  let onRequestEdit: (String) -> Void
  let onRpc: (String, [String: JSONValue]) async throws -> JSONValue
  let submit: ([String: JSONValue]) async throws -> [String: JSONValue]

  func makeCoordinator() -> Host { Host(self) }

  func makeNSView(context: Context) -> WKWebView {
    let configuration = WKWebViewConfiguration()
    configuration.websiteDataStore = .nonPersistent()
    configuration.preferences.javaScriptCanOpenWindowsAutomatically = false
    configuration.mediaTypesRequiringUserActionForPlayback = .all
    configuration.userContentController.addScriptMessageHandler(context.coordinator, contentWorld: .page, name: "surface")
    let page = WKWebView(frame: .zero, configuration: configuration)
    page.allowsBackForwardNavigationGestures = false
    page.allowsLinkPreview = false
    context.coordinator.start(page)
    return page
  }

  func updateNSView(_ page: WKWebView, context: Context) {
    context.coordinator.parent = self
    if let tab = activeTabId, tab != context.coordinator.lastTabId {
      context.coordinator.lastTabId = tab
      let b64 = Data(tab.utf8).base64EncodedString()
      let script = "window.__supamecSetTab?.(new TextDecoder().decode(Uint8Array.from(atob('\(b64)'), c => c.charCodeAt(0))))"
      page.evaluateJavaScript(script, completionHandler: nil)
    }
    if let push = dataPushEvent, push.seq != context.coordinator.lastPushSeq {
      context.coordinator.lastPushSeq = push.seq
      let b64 = Data(push.json.utf8).base64EncodedString()
      let script = "window.__supamecPushData?.(JSON.parse(new TextDecoder().decode(Uint8Array.from(atob('\(b64)'), c => c.charCodeAt(0)))))"
      page.evaluateJavaScript(script, completionHandler: nil)
    }
  }

  static func dismantleNSView(_ page: WKWebView, coordinator: Host) {
    coordinator.close()
  }

  func container() throws -> String {
    guard let assets = SessionAssets.shared,
          session.kind == .app,
          surface.resource.hasPrefix("ui://"),
          session.surface.hasPrefix("ui://"),
          surface.html.utf8.count <= NativeSurfacePayload.maxRenderedHtmlBytes else {
      throw CoreError.badResponse
    }
    var envelope: [String: JSONValue] = [
      "surface": surface.rawJSON,
      "sessionId": .string(session.id),
      "resource": .string(surface.resource),
    ]
    if let activeTabId { envelope["activeTabId"] = .string(activeTabId) }
    let blob = try CoreJSON.encode(JSONValue.object(envelope)).base64EncodedString()
    return """
    <!doctype html>
    <html lang="\(L10n.isEnglish ? "en" : "zh-CN")" data-color-scheme="\(dark ? "dark" : "light")">
    <head>
    <meta charset="utf-8">
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; frame-src 'none'; script-src 'unsafe-inline' data:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; connect-src 'none'; object-src 'none'; worker-src 'none'">
    <meta name="referrer" content="no-referrer">
    <style>html,body,iframe{display:block;width:100%;height:100%;border:none;margin:0;padding:0}</style>
    </head><body>
    <iframe sandbox="allow-scripts" referrerpolicy="no-referrer"></iframe>
    <script>
    \(assets.bridge)
    const input = JSON.parse(new TextDecoder().decode(Uint8Array.from(atob('\(blob)'), c => c.charCodeAt(0))))
    const post = data => window.webkit.messageHandlers.surface.postMessage(data)
    const bridge = new AppBridge({
      frame: document.querySelector('iframe'),
      active: () => true,
      surface: projectSurface(input.surface, input.resource),
      sessionId: input.sessionId,
      activeTabId: input.activeTabId || null,
      onready: () => post({kind:'ready'}),
      onaction: body => post({kind:'propose',body}),
      onrpc: (toolName, args) => post({kind:'rpc',toolName,args}),
      ontabselect: tabId => post({kind:'tabselect',tabId}),
      oneditrequest: note => post({kind:'editrequest',note}),
    })
    window.__supamecPushData = frame => bridge.pushDataFrame(frame)
    window.__supamecSetTab = tabId => bridge.setActiveTab(tabId)
    window.addEventListener('pagehide', () => bridge.close(), {once:true})
    bridge.loadEmbedded()
    </script>
    </body></html>
    """
  }

  @MainActor
  final class Host: NSObject, WKNavigationDelegate, WKScriptMessageHandlerWithReply {
    var parent: NativeSandbox
    weak var page: WKWebView?
    var lastTabId: String?
    var lastPushSeq = 0
    private var timer: Task<Void, Never>?
    private var running = false
    private var pendingAction = false

    init(_ parent: NativeSandbox) {
      self.parent = parent
      self.lastTabId = parent.activeTabId
    }

    func start(_ webView: WKWebView) {
      page = webView
      webView.navigationDelegate = self
      do {
        webView.loadHTMLString(try parent.container(), baseURL: nil)
      } catch {
        Task { @MainActor [weak self] in self?.fail() }
        return
      }
      timer = Task { @MainActor [weak self] in
        try? await Task.sleep(nanoseconds: 15_000_000_000)
        if !Task.isCancelled { self?.fail() }
      }
    }

    func close() {
      running = false
      timer?.cancel()
      page?.configuration.userContentController.removeScriptMessageHandler(forName: "surface", contentWorld: .page)
      page?.navigationDelegate = nil
      page?.stopLoading()
      page = nil
    }

    private func fail() {
      guard page != nil else { return }
      close()
      parent.failed()
    }

    func webView(
      _ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction,
      decisionHandler: @escaping @MainActor @Sendable (WKNavigationActionPolicy) -> Void
    ) {
      let target = navigationAction.request.url?.absoluteString
      let local = target == "about:blank" || target == "about:srcdoc"
      let allowed = webView === page && navigationAction.targetFrame != nil && local
      decisionHandler(allowed ? .allow : .cancel)
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) { fail() }
    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) { fail() }
    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) { fail() }

    func userContentController(
      _ userContentController: WKUserContentController, didReceive message: WKScriptMessage,
      replyHandler: @escaping @MainActor @Sendable (Any?, String?) -> Void
    ) {
      guard let page, message.webView === page, message.frameInfo.isMainFrame, message.name == "surface",
            let envelope = message.body as? [String: Any], let kind = envelope["kind"] as? String else {
        replyHandler(nil, "Not allowed")
        return
      }
      if kind == "ready" {
        timer?.cancel()
        if !running { running = true; parent.ready() }
        replyHandler(true, nil)
        return
      }
      if kind == "tabselect", let tabId = envelope["tabId"] as? String {
        lastTabId = tabId
        parent.onSelectTab(tabId)
        replyHandler(true, nil)
        return
      }
      if kind == "editrequest" {
        parent.onRequestEdit(envelope["note"] as? String ?? "")
        replyHandler(true, nil)
        return
      }
      if kind == "rpc", running, let toolName = envelope["toolName"] as? String {
        let rawArgs = envelope["args"] ?? [:]
        guard JSONSerialization.isValidJSONObject(rawArgs),
              let argData = try? JSONSerialization.data(withJSONObject: rawArgs), argData.count <= 65_536,
              case .object(let argMap) = (try? CoreJSON.decode(JSONValue.self, from: argData)) else {
          replyHandler(nil, "Invalid RPC arguments")
          return
        }
        Task { @MainActor [weak self, weak page] in
          guard let self, let page, page === self.page else { replyHandler(nil, "Closed"); return }
          do {
            let result = try await self.parent.onRpc(toolName, argMap)
            guard page === self.page else { replyHandler(nil, "Closed"); return }
            let encoded = try CoreJSON.encode(result)
            let obj = try JSONSerialization.jsonObject(with: encoded, options: [.fragmentsAllowed])
            replyHandler(obj, nil)
          } catch {
            replyHandler(nil, error.localizedDescription)
          }
        }
        return
      }
      guard kind == "propose", running, !pendingAction, let body = envelope["body"] as? [String: Any],
            JSONSerialization.isValidJSONObject(body),
            let data = try? JSONSerialization.data(withJSONObject: body), data.count <= 65_536,
            case .object(let bodyMap) = (try? CoreJSON.decode(JSONValue.self, from: data)),
            let actionId = bodyMap["action"]?.stringValue,
            bodyMap["digest"]?.stringValue == parent.surface.digest,
            parent.surface.actions.contains(where: { $0.id == actionId }) else {
        replyHandler(nil, "Invalid proposal")
        return
      }
      pendingAction = true
      Task { @MainActor [weak self, weak page] in
        guard let self, let page, page === self.page else { replyHandler(nil, "Closed"); return }
        defer { self.pendingAction = false }
        do {
          let resultMap = try await self.parent.submit(bodyMap)
          guard page === self.page else { replyHandler(nil, "Closed"); return }
          let encoded = try CoreJSON.encode(JSONValue.object(resultMap))
          let obj = try JSONSerialization.jsonObject(with: encoded)
          replyHandler(obj, nil)
        } catch {
          replyHandler(nil, error.localizedDescription)
        }
      }
    }
  }
}
