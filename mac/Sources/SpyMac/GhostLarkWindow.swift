import AppKit
import Carbon.HIToolbox
import Foundation
import WebKit

/// Native macOS desktop window hosting the Ghost Lark Web UI inside `WKWebView` (Q9).
///
/// - Toggle anywhere with `⌘⇧L` (Carbon global hotkey with AppKit monitor fallback).
/// - Supports deep-linking into any `sessionKey` via `window.__ghostLarkOpenSession(key)` and `#session=<encoded>`.
/// - Closing the window (`×` or `⌘W`) only hides it (`orderOut`), keeping the menu bar & meeting daemon alive.
/// - Automatically reloads unready/failed pages when the local engine reconnects.
@MainActor
final class GhostLarkWindowController: NSObject, NSWindowDelegate, WKNavigationDelegate, WKUIDelegate, WKScriptMessageHandler {
    private static let hotkeySignature: OSType = 0x474C524B // 'GLRK'
    private static let hotkeyId: UInt32 = 1
    private static weak var activeHotkeyTarget: GhostLarkWindowController?

    private let engineURL: URL
    private let window: NSWindow
    private let webView: WKWebView
    private let offlineOverlay: NSView
    private let offlineTitleLabel: NSTextField
    private let offlineSubtitleLabel: NSTextField

    private var hasInitiatedLoad = false
    private var isLoaded = false
    private var didFailLoad = false
    private var pendingSessionKey: String?
    private var pendingViewKey: String?
    private var lastToggleAt: Date = .distantPast

    private var carbonHotKeyRef: EventHotKeyRef?
    private var carbonEventHandlerRef: EventHandlerRef?
    private var globalKeyMonitor: Any?
    private var localKeyMonitor: Any?

    var onVisibilityChanged: (@MainActor (Bool) -> Void)?

    var isVisible: Bool {
        window.isVisible
    }

    init(engineURL: URL) {
        self.engineURL = engineURL

        let defaultRect = NSRect(x: 0, y: 0, width: 1380, height: 860)
        let window = NSWindow(
            contentRect: defaultRect,
            styleMask: [.titled, .closable, .miniaturizable, .resizable, .fullSizeContentView],
            backing: .buffered,
            defer: false
        )
        window.title = "分身 · AIU-SPY"
        window.titleVisibility = .hidden
        window.titlebarAppearsTransparent = true
        window.minSize = NSSize(width: 1040, height: 680)
        window.isReleasedWhenClosed = false
        window.collectionBehavior = [.moveToActiveSpace, .fullScreenPrimary]
        window.tabbingMode = .disallowed
        window.backgroundColor = NSColor(name: nil) { appearance in
            let isDark = appearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
            return isDark
                ? NSColor(calibratedRed: 0.08, green: 0.09, blue: 0.12, alpha: 1.0)
                : NSColor(calibratedRed: 0.96, green: 0.97, blue: 0.99, alpha: 1.0)
        }
        if !window.setFrameUsingName("GhostLarkMainWindow") {
            window.center()
        }
        window.setFrameAutosaveName("GhostLarkMainWindow")

        let config = WKWebViewConfiguration()
        config.defaultWebpagePreferences.allowsContentJavaScript = true
        config.preferences.isElementFullscreenEnabled = true
        let webView = WKWebView(frame: defaultRect, configuration: config)
        webView.translatesAutoresizingMaskIntoConstraints = false
        webView.setValue(false, forKey: "drawsBackground")
        if #available(macOS 13.3, *) {
            webView.isInspectable = true
        }

        let overlay = NSView(frame: defaultRect)
        overlay.translatesAutoresizingMaskIntoConstraints = false
        overlay.wantsLayer = true
        overlay.layer?.backgroundColor = NSColor.windowBackgroundColor.withAlphaComponent(0.95).cgColor
        overlay.isHidden = true

        let titleLabel = NSTextField(labelWithString: "正在连接 AIU-SPY SuperAgent 引擎…")
        titleLabel.font = NSFont.systemFont(ofSize: 17, weight: .semibold)
        titleLabel.textColor = .labelColor
        titleLabel.alignment = .center
        titleLabel.translatesAutoresizingMaskIntoConstraints = false

        let subtitleLabel = NSTextField(labelWithString: "服务地址：\(engineURL.absoluteString) · 引擎就绪后将自动刷新")
        subtitleLabel.font = NSFont.systemFont(ofSize: 12, weight: .regular)
        subtitleLabel.textColor = .secondaryLabelColor
        subtitleLabel.alignment = .center
        subtitleLabel.translatesAutoresizingMaskIntoConstraints = false

        self.window = window
        self.webView = webView
        self.offlineOverlay = overlay
        self.offlineTitleLabel = titleLabel
        self.offlineSubtitleLabel = subtitleLabel

        super.init()

        window.delegate = self
        webView.navigationDelegate = self
        webView.uiDelegate = self
        config.userContentController.add(self, name: "spyMac")

        let container = NSView(frame: defaultRect)
        container.wantsLayer = true
        container.addSubview(webView)
        container.addSubview(overlay)

        // Transparent native 32pt top drag strip (starts at x=84pt so traffic lights remain unobstructed;
        // matches web/style.css `body.is-mac-embedded` 32px safe titlebar strip).
        let titlebarDragView = WindowTitlebarDragView()
        titlebarDragView.translatesAutoresizingMaskIntoConstraints = false
        container.addSubview(titlebarDragView)

        let retryButton = NSButton(title: "立即重试", target: self, action: #selector(handleRetryClick))
        retryButton.bezelStyle = .rounded
        retryButton.translatesAutoresizingMaskIntoConstraints = false

        let stack = NSStackView(views: [titleLabel, subtitleLabel, retryButton])
        stack.orientation = .vertical
        stack.alignment = .centerX
        stack.spacing = 10
        stack.translatesAutoresizingMaskIntoConstraints = false
        overlay.addSubview(stack)

        NSLayoutConstraint.activate([
            webView.leadingAnchor.constraint(equalTo: container.leadingAnchor),
            webView.trailingAnchor.constraint(equalTo: container.trailingAnchor),
            webView.topAnchor.constraint(equalTo: container.topAnchor),
            webView.bottomAnchor.constraint(equalTo: container.bottomAnchor),

            overlay.leadingAnchor.constraint(equalTo: container.leadingAnchor),
            overlay.trailingAnchor.constraint(equalTo: container.trailingAnchor),
            overlay.topAnchor.constraint(equalTo: container.topAnchor),
            overlay.bottomAnchor.constraint(equalTo: container.bottomAnchor),

            titlebarDragView.leadingAnchor.constraint(equalTo: container.leadingAnchor, constant: 84),
            titlebarDragView.trailingAnchor.constraint(equalTo: container.trailingAnchor),
            titlebarDragView.topAnchor.constraint(equalTo: container.topAnchor),
            titlebarDragView.heightAnchor.constraint(equalToConstant: 32),

            stack.centerXAnchor.constraint(equalTo: overlay.centerXAnchor),
            stack.centerYAnchor.constraint(equalTo: overlay.centerYAnchor),
            stack.widthAnchor.constraint(lessThanOrEqualToConstant: 460)
        ])

        window.contentView = container
        installHotkeys()
    }

    func tearDown() {
        if let hotKey = carbonHotKeyRef {
            UnregisterEventHotKey(hotKey)
            carbonHotKeyRef = nil
        }
        if let handler = carbonEventHandlerRef {
            RemoveEventHandler(handler)
            carbonEventHandlerRef = nil
        }
        if let monitor = globalKeyMonitor {
            NSEvent.removeMonitor(monitor)
            globalKeyMonitor = nil
        }
        if let monitor = localKeyMonitor {
            NSEvent.removeMonitor(monitor)
            localKeyMonitor = nil
        }
    }

    // MARK: - Public Controls

    func toggleWindow() {
        let now = Date()
        guard now.timeIntervalSince(lastToggleAt) >= 0.18 else { return }
        lastToggleAt = now

        if window.isVisible && NSApp.isActive && window.isKeyWindow {
            hideWindow()
        } else {
            showWindow(sessionKey: nil)
        }
    }

    func showWindow(sessionKey: String? = nil) {
        if let key = sessionKey, !key.isEmpty {
            openSession(key)
            return
        }
        loadIfNeeded(sessionKey: nil)
        presentWindow()
    }

    func openSession(_ sessionKey: String) {
        let trimmed = sessionKey.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else {
            showWindow(sessionKey: nil)
            return
        }
        pendingViewKey = nil
        pendingSessionKey = trimmed
        presentWindow()

        if !hasInitiatedLoad || didFailLoad {
            loadURL(sessionKey: trimmed, viewKey: nil)
        } else if isLoaded {
            dispatchSessionDeepLink(trimmed)
            pendingSessionKey = nil
        }
    }

    func openView(_ viewKey: String) {
        let trimmed = viewKey.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else {
            showWindow(sessionKey: nil)
            return
        }
        pendingSessionKey = nil
        pendingViewKey = trimmed
        presentWindow()

        if !hasInitiatedLoad || didFailLoad {
            loadURL(sessionKey: nil, viewKey: trimmed)
        } else if isLoaded {
            dispatchViewDeepLink(trimmed)
            pendingViewKey = nil
        }
    }

    func hideWindow() {
        window.orderOut(nil)
        onVisibilityChanged?(false)
    }

    func reload() {
        loadURL(sessionKey: pendingSessionKey, viewKey: pendingViewKey)
    }

    func handleEngineConnectionChanged(_ connected: Bool) {
        if connected {
            if hasInitiatedLoad && (didFailLoad || !isLoaded) {
                loadURL(sessionKey: pendingSessionKey, viewKey: pendingViewKey)
            }
        } else if window.isVisible && !isLoaded {
            showOfflineOverlay(
                title: "AIU-SPY SuperAgent 引擎连接中…",
                subtitle: "正在等待 \(engineURL.absoluteString) 恢复，连接后将自动刷新"
            )
        }
    }

    // MARK: - Private Loading & Deep Linking

    private func presentWindow() {
        if window.isMiniaturized {
            window.deminiaturize(nil)
        }
        window.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
        onVisibilityChanged?(true)
    }

    private func loadIfNeeded(sessionKey: String?) {
        if !hasInitiatedLoad || didFailLoad {
            loadURL(sessionKey: sessionKey ?? pendingSessionKey, viewKey: pendingViewKey)
        }
    }

    private func loadURL(sessionKey: String?, viewKey: String? = nil) {
        hasInitiatedLoad = true
        didFailLoad = false
        let targetURL = buildTargetURL(sessionKey: sessionKey, viewKey: viewKey)
        let req = URLRequest(url: targetURL, cachePolicy: .useProtocolCachePolicy, timeoutInterval: 15)
        webView.load(req)
    }

    private func buildTargetURL(sessionKey: String?, viewKey: String?) -> URL {
        var allowed = CharacterSet.urlQueryAllowed
        allowed.remove(charactersIn: "#&=?/")
        let base = engineURL.absoluteString.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        if let view = viewKey, !view.isEmpty {
            let encoded = view.addingPercentEncoding(withAllowedCharacters: allowed) ?? view
            return URL(string: "\(base)/#view=\(encoded)") ?? engineURL
        }
        if let key = sessionKey, !key.isEmpty {
            let encoded = key.addingPercentEncoding(withAllowedCharacters: allowed) ?? key
            return URL(string: "\(base)/#session=\(encoded)") ?? engineURL
        }
        return engineURL
    }

    private func dispatchSessionDeepLink(_ sessionKey: String) {
        guard let jsonData = try? JSONEncoder().encode(sessionKey),
              let jsonLiteral = String(data: jsonData, encoding: .utf8) else {
            return
        }
        let js = """
        (function(k) {
            try {
                if (typeof window.__ghostLarkOpenSession === 'function') {
                    window.__ghostLarkOpenSession(k);
                    return true;
                }
                var nextHash = '#session=' + encodeURIComponent(k);
                if (window.location.hash !== nextHash) {
                    window.location.hash = nextHash;
                } else {
                    window.dispatchEvent(new HashChangeEvent('hashchange'));
                }
                return true;
            } catch (e) {
                return false;
            }
        })(\(jsonLiteral));
        """
        webView.evaluateJavaScript(js, completionHandler: nil)
    }

    private func dispatchViewDeepLink(_ viewKey: String) {
        guard let jsonData = try? JSONEncoder().encode(viewKey),
              let jsonLiteral = String(data: jsonData, encoding: .utf8) else {
            return
        }
        let js = """
        (function(v) {
            try {
                if (typeof window.__ghostLarkOpenView === 'function') {
                    window.__ghostLarkOpenView(v);
                    return true;
                }
                if (typeof window.__superAgentOpenView === 'function') {
                    window.__superAgentOpenView(v);
                    return true;
                }
                var aliases = {
                    watchers: ['watchers', 'radar', 'autonomy', 'ledger'],
                    radar: ['watchers', 'radar', 'autonomy', 'ledger'],
                    autonomy: ['watchers', 'radar', 'autonomy', 'ledger'],
                    knowledge: ['knowledge', 'wiki', 'memory'],
                    memory: ['knowledge', 'wiki', 'memory'],
                    wiki: ['knowledge', 'wiki', 'memory']
                };
                var candidates = aliases[v] || [v];
                for (var i = 0; i < candidates.length; i++) {
                    var c = candidates[i];
                    var btn = document.querySelector('[data-rail-nav="' + c + '"]')
                        || document.querySelector('[data-nav="' + c + '"]')
                        || document.querySelector('[data-view="' + c + '"]')
                        || document.querySelector('[data-tab="' + c + '"]')
                        || document.getElementById('nav-' + c);
                    if (btn && typeof btn.click === 'function') {
                        btn.click();
                        return true;
                    }
                }
                var nextHash = '#view=' + encodeURIComponent(v);
                if (window.location.hash !== nextHash) {
                    window.location.hash = nextHash;
                } else {
                    window.dispatchEvent(new HashChangeEvent('hashchange'));
                }
                return true;
            } catch (e) {
                return false;
            }
        })(\(jsonLiteral));
        """
        webView.evaluateJavaScript(js, completionHandler: nil)
    }

    private func showOfflineOverlay(title: String, subtitle: String) {
        offlineTitleLabel.stringValue = title
        offlineSubtitleLabel.stringValue = subtitle
        offlineOverlay.isHidden = false
    }

    private func hideOfflineOverlay() {
        offlineOverlay.isHidden = true
    }

    @objc private func handleRetryClick() {
        reload()
    }

    // MARK: - NSWindowDelegate

    func windowShouldClose(_ sender: NSWindow) -> Bool {
        // Hide instead of closing/terminating so menu bar & meeting daemon keep running.
        hideWindow()
        return false
    }

    // MARK: - WKNavigationDelegate

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        isLoaded = true
        didFailLoad = false
        hideOfflineOverlay()
        if let pendingView = pendingViewKey {
            pendingViewKey = nil
            dispatchViewDeepLink(pendingView)
        } else if let pending = pendingSessionKey {
            pendingSessionKey = nil
            dispatchSessionDeepLink(pending)
        }
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        let nsErr = error as NSError
        if nsErr.domain == NSURLErrorDomain && nsErr.code == NSURLErrorCancelled {
            return
        }
        isLoaded = false
        didFailLoad = true
        showOfflineOverlay(
            title: "暂时无法连接 AIU-SPY SuperAgent 引擎",
            subtitle: "\(error.localizedDescription) · 引擎恢复后将自动刷新"
        )
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        let nsErr = error as NSError
        if nsErr.domain == NSURLErrorDomain && nsErr.code == NSURLErrorCancelled {
            return
        }
        isLoaded = false
        didFailLoad = true
        showOfflineOverlay(
            title: "页面加载中断",
            subtitle: "\(error.localizedDescription) · 点击重试或等待自动重连"
        )
    }

    func webView(
        _ webView: WKWebView,
        decidePolicyFor navigationAction: WKNavigationAction,
        decisionHandler: @escaping @MainActor @Sendable (WKNavigationActionPolicy) -> Void
    ) {
        guard let url = navigationAction.request.url else {
            decisionHandler(.allow)
            return
        }
        if isLocalEngineURL(url) || url.scheme == "about" || url.scheme == "data" || url.scheme == "blob" {
            decisionHandler(.allow)
            return
        }
        if navigationAction.navigationType == .linkActivated || navigationAction.targetFrame == nil {
            NSWorkspace.shared.open(url)
            decisionHandler(.cancel)
            return
        }
        decisionHandler(.allow)
    }

    func webView(
        _ webView: WKWebView,
        createWebViewWith configuration: WKWebViewConfiguration,
        for navigationAction: WKNavigationAction,
        windowFeatures: WKWindowFeatures
    ) -> WKWebView? {
        if let url = navigationAction.request.url {
            if isLocalEngineURL(url) {
                webView.load(navigationAction.request)
            } else {
                NSWorkspace.shared.open(url)
            }
        }
        return nil
    }

    // MARK: - WKUIDelegate (JS Alerts / Confirms)

    func webView(
        _ webView: WKWebView,
        runJavaScriptAlertPanelWithMessage message: String,
        initiatedByFrame frame: WKFrameInfo
    ) async {
        let alert = NSAlert()
        alert.messageText = "AIU-SPY SuperAgent"
        alert.informativeText = message
        alert.addButton(withTitle: "好")
        _ = await alert.beginSheetModal(for: window)
    }

    func webView(
        _ webView: WKWebView,
        runJavaScriptConfirmPanelWithMessage message: String,
        initiatedByFrame frame: WKFrameInfo
    ) async -> Bool {
        let alert = NSAlert()
        alert.messageText = "AIU-SPY SuperAgent"
        alert.informativeText = message
        alert.addButton(withTitle: "确认")
        alert.addButton(withTitle: "取消")
        let response = await alert.beginSheetModal(for: window)
        return response == .alertFirstButtonReturn
    }

    // MARK: - WKScriptMessageHandler

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        guard message.name == "spyMac",
              let payload = message.body as? [String: Any],
              let action = payload["action"] as? String else {
            return
        }
        switch action {
        case "openExternal":
            if let raw = payload["url"] as? String, let url = URL(string: raw) {
                NSWorkspace.shared.open(url)
            }
        case "openTerminal":
            let threadId = [
                payload["threadId"] as? String,
                payload["thread_id"] as? String
            ].compactMap { $0?.trimmingCharacters(in: .whitespacesAndNewlines) }.first(where: { !$0.isEmpty })
            let cwd = [
                payload["cwd"] as? String,
                payload["worktree"] as? String,
                payload["worktree_path"] as? String,
                payload["repo_path"] as? String
            ].compactMap { $0?.trimmingCharacters(in: .whitespacesAndNewlines) }.first(where: { !$0.isEmpty })
            let command = (payload["command"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)

            if let command, !command.isEmpty {
                EngineClient.openCommandInTerminal(command: command, cwd: cwd)
            } else if let threadId, !threadId.isEmpty {
                EngineClient.openCodexResumeInTerminal(threadId: threadId, worktree: cwd)
            } else if let cwd, !cwd.isEmpty {
                EngineClient.openCommandInTerminal(command: "", cwd: cwd)
            }
        case "hide":
            hideWindow()
        default:
            break
        }
    }

    private func isLocalEngineURL(_ url: URL) -> Bool {
        guard let host = url.host?.lowercased() else { return false }
        let engineHost = engineURL.host?.lowercased() ?? "127.0.0.1"
        let isLocalHost = host == engineHost || host == "127.0.0.1" || host == "localhost"
        guard isLocalHost else { return false }
        if let targetPort = url.port, let expectedPort = engineURL.port {
            return targetPort == expectedPort
        }
        return true
    }

    // MARK: - Global & Local ⌘⇧L Hotkey Registration

    private func installHotkeys() {
        Self.activeHotkeyTarget = self

        var eventType = EventTypeSpec(
            eventClass: OSType(kEventClassKeyboard),
            eventKind: UInt32(kEventHotKeyPressed)
        )
        let callback: EventHandlerUPP = { _, eventRef, _ in
            var hotKeyID = EventHotKeyID()
            let err = GetEventParameter(
                eventRef,
                EventParamName(kEventParamDirectObject),
                EventParamType(typeEventHotKeyID),
                nil,
                MemoryLayout<EventHotKeyID>.size,
                nil,
                &hotKeyID
            )
            if err == noErr && hotKeyID.signature == GhostLarkWindowController.hotkeySignature {
                Task { @MainActor in
                    GhostLarkWindowController.activeHotkeyTarget?.toggleWindow()
                }
            }
            return noErr
        }

        var handlerRef: EventHandlerRef?
        let installStatus = InstallEventHandler(
            GetApplicationEventTarget(),
            callback,
            1,
            &eventType,
            nil,
            &handlerRef
        )
        var hotKeyRef: EventHotKeyRef?
        let hotKeyID = EventHotKeyID(signature: Self.hotkeySignature, id: Self.hotkeyId)
        let registerStatus: OSStatus
        if installStatus == noErr {
            registerStatus = RegisterEventHotKey(
                UInt32(kVK_ANSI_L),
                UInt32(cmdKey | shiftKey),
                hotKeyID,
                GetApplicationEventTarget(),
                0,
                &hotKeyRef
            )
        } else {
            registerStatus = installStatus
        }

        if installStatus == noErr && registerStatus == noErr {
            self.carbonEventHandlerRef = handlerRef
            self.carbonHotKeyRef = hotKeyRef
        } else {
            if let handlerRef {
                RemoveEventHandler(handlerRef)
            }
            // Fallback to AppKit global + local event monitors if Carbon hotkey registration fails
            globalKeyMonitor = NSEvent.addGlobalMonitorForEvents(matching: .keyDown) { [weak self] event in
                if Self.isToggleWindowHotkey(event) {
                    Task { @MainActor in self?.toggleWindow() }
                }
            }
        }

        // Local monitor also handles ⌘R reload and ⌘W hide when the Ghost Lark window is focused
        localKeyMonitor = NSEvent.addLocalMonitorForEvents(matching: .keyDown) { [weak self] event in
            guard let self else { return event }
            if self.carbonHotKeyRef == nil && Self.isToggleWindowHotkey(event) {
                Task { @MainActor in self.toggleWindow() }
                return nil
            }
            if self.window.isKeyWindow {
                let mods = event.modifierFlags.intersection([.command, .shift, .option, .control])
                if mods == [.command] && event.charactersIgnoringModifiers?.lowercased() == "r" {
                    Task { @MainActor in self.reload() }
                    return nil
                }
                if mods == [.command] && event.charactersIgnoringModifiers?.lowercased() == "w" {
                    Task { @MainActor in self.hideWindow() }
                    return nil
                }
            }
            return event
        }
    }

    private static func isToggleWindowHotkey(_ event: NSEvent) -> Bool {
        let mods = event.modifierFlags.intersection([.command, .shift, .option, .control])
        guard mods == [.command, .shift] else { return false }
        return event.keyCode == 37 || event.charactersIgnoringModifiers?.lowercased() == "l"
    }
}

/// Transparent top-strip overlay enabling native macOS window dragging & double-click zoom
/// alongside `WKWebView` under `.fullSizeContentView` without blocking window traffic lights.
@MainActor
private final class WindowTitlebarDragView: NSView {
    override var mouseDownCanMoveWindow: Bool { true }

    override func acceptsFirstMouse(for event: NSEvent?) -> Bool {
        true
    }

    override func mouseDown(with event: NSEvent) {
        if event.clickCount == 2 {
            window?.performZoom(nil)
        } else {
            window?.performDrag(with: event)
        }
    }
}
