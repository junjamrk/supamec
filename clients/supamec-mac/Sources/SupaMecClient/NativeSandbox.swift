import Foundation
import SwiftUI
import SupaMecAPI
@preconcurrency import WebKit

/// The page owns no credential or decision method. Only its top frame can propose an action.
@MainActor
struct NativeSandbox: NSViewRepresentable {
  let surface: GetSessionSurfaceResponse
  let session: SessionRecord
  let dark: Bool
  let ready: () -> Void
  let failed: () -> Void
  let submit: (ProposeSessionActionBody) async throws -> SessionActionResult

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
  }

  static func dismantleNSView(_ page: WKWebView, coordinator: Host) {
    coordinator.close()
  }

  private struct Input: Encodable {
    let surface: GetSessionSurfaceResponse
    let sessionId: String
    let resource: String
  }

  private func container() throws -> String {
    guard let assets = SessionAssets.shared, session.kind == .app, session.surface == surface.resource,
          session.surface.hasPrefix("ui://"), surface.html.utf8.count <= 512 * 1024 else {
      throw CoreError.badResponse
    }
    let input = Input(surface: surface, sessionId: session.id, resource: session.surface)
    let blob = try JSONEncoder().encode(input).base64EncodedString()
    return """
    <!doctype html>
    <html lang="\(L10n.isEnglish ? "en" : "zh-CN")" data-color-scheme="\(dark ? "dark" : "light")">
    <head>
    <meta charset="utf-8">
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; frame-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; connect-src 'none'; object-src 'none'; worker-src 'none'">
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
      onready: () => post({kind:'ready'}),
      onaction: body => post({kind:'propose',body}),
    })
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
    private var timer: Task<Void, Never>?
    private var running = false
    private var pending = false

    init(_ parent: NativeSandbox) { self.parent = parent }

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
      decisionHandler: @escaping (WKNavigationActionPolicy) -> Void
    ) {
      let target = navigationAction.request.url?.absoluteString
      let local = target == "about:blank" || target == "about:srcdoc"
      decisionHandler(webView === page && navigationAction.targetFrame != nil && local && !running ? .allow : .cancel)
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) { fail() }
    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) { fail() }
    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) { fail() }

    func userContentController(
      _ userContentController: WKUserContentController, didReceive message: WKScriptMessage,
      replyHandler: @escaping (Any?, String?) -> Void
    ) {
      guard let page, message.webView === page, message.frameInfo.isMainFrame, message.name == "surface",
            let envelope = message.body as? [String: Any], let kind = envelope["kind"] as? String else {
        replyHandler(nil, "Not allowed")
        return
      }
      if kind == "ready", !running {
        timer?.cancel()
        running = true
        parent.ready()
        replyHandler(true, nil)
        return
      }
      guard kind == "propose", running, !pending, let body = envelope["body"] as? [String: Any],
            JSONSerialization.isValidJSONObject(body),
            let data = try? JSONSerialization.data(withJSONObject: body), data.count <= 32_768,
            let proposal = try? JSONDecoder().decode(ProposeSessionActionBody.self, from: data),
            proposal.digest == parent.surface.digest,
            parent.surface.actions.contains(where: { $0.id == proposal.action && $0.delivery == .simulation }) else {
        replyHandler(nil, "Invalid proposal")
        return
      }
      pending = true
      Task { @MainActor [weak self, weak page] in
        guard let self, let page, page === self.page else { replyHandler(nil, "Closed"); return }
        defer { self.pending = false }
        do {
          let result = try await self.parent.submit(proposal)
          guard page === self.page else { replyHandler(nil, "Closed"); return }
          replyHandler(["id": result.id, "status": result.status.rawValue], nil)
        } catch {
          replyHandler(nil, "Rejected")
        }
      }
    }
  }
}
