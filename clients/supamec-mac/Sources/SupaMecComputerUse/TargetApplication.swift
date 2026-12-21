// Copyright (c) 2026 Lovecast Inc. MIT license in third_party/orca/LICENSE.
// Modified for SupaMec from native/computer-use-macos at d337d7a.
import AppKit
import ApplicationServices
import CoreGraphics

extension ProviderError {
    static let permission = ProviderError("permission_denied", "Accessibility access is unavailable.")
    static let windowMissing = ProviderError("window_not_found", "No matching window belongs to the target app.")
    static let notFocused = ProviderError("window_not_focused", "The target window must already be focused.")
}

struct AllowedBundle {
    let id: String

    init?(_ value: String?) {
        guard let value, value.utf8.count <= 255, value.contains("."),
              value.split(separator: ".", omittingEmptySubsequences: false).allSatisfy({ part in
                  !part.isEmpty && part.utf8.allSatisfy { byte in
                      (65...90).contains(byte) || (97...122).contains(byte) || (48...57).contains(byte) || byte == 45
                  }
              }) else { return nil }

        let lower = value.lowercased()
        let denied = [
            "com.supamec.mac", "com.apple.systempreferences", "com.apple.systemsettings",
            "com.apple.preference", "com.apple.preferences", "com.apple.settings",
            "com.apple.securityagent", "com.apple.security", "com.apple.authorizationhost",
            "com.apple.coreauthui", "com.apple.authenticationservices", "com.apple.tcc",
            "com.apple.localauthentication", "com.apple.coreservicesuiagent", "com.apple.privacysecurity",
            "com.apple.loginwindow", "com.apple.keychainaccess", "com.apple.passwords",
            "com.apple.dock", "com.apple.systemuiserver", "com.apple.controlcenter",
            "com.apple.notificationcenterui", "com.apple.systemevents", "com.apple.accessibility",
            "com.1password", "com.agilebits", "com.bitwarden.desktop", "com.dashlane",
            "com.lastpass", "com.nordsec.nordpass", "me.proton.pass"
        ]
        guard lower != Bundle.main.bundleIdentifier?.lowercased(),
              !denied.contains(where: { lower == $0 || lower.hasPrefix($0 + ".") }) else { return nil }
        id = value
    }

    func resolve() throws -> NSRunningApplication {
        let matches = NSRunningApplication.runningApplications(withBundleIdentifier: id)
            .filter { !$0.isTerminated && $0.bundleIdentifier?.utf8.elementsEqual(id.utf8) == true }
        guard !matches.isEmpty else { throw ProviderError("app_not_found", "The target app is not running.") }
        guard matches.count == 1, let app = matches.first, app.processIdentifier > 0,
              app.processIdentifier != getpid(), app.activationPolicy != .prohibited,
              let url = app.bundleURL, url.isFileURL, let bundle = Bundle(url: url),
              bundle.bundleIdentifier?.utf8.elementsEqual(id.utf8) == true, url != Bundle.main.bundleURL else { throw ProviderError.blocked }
        return app
    }
}

struct TargetApplication {
    let allowed: AllowedBundle
    let process: NSRunningApplication
    let root: AXNode

    init(_ allowed: AllowedBundle) throws {
        let process = try allowed.resolve()
        try Self.checkAccess()
        let pid = process.processIdentifier
        guard let root = AXNode(AXUIElementCreateApplication(pid), owner: pid) else { throw ProviderError.blocked }
        self.allowed = allowed
        self.process = process
        self.root = root
    }

    private static func checkAccess() throws {
        guard let session = CGSessionCopyCurrentDictionary() as? [String: Any],
              (session["CGSSessionScreenIsLocked"] as? NSNumber)?.boolValue != true else {
            throw ProviderError("screen_locked", "The macOS session is locked or unavailable.")
        }
        guard AXIsProcessTrusted() else { throw ProviderError.permission }
    }

    func check() throws {
        let current = try allowed.resolve()
        guard current == process, current.processIdentifier == root.pid,
              !process.isTerminated, current.launchDate == process.launchDate else { throw ProviderError.stale }
        try Self.checkAccess()
    }

    var metadata: [String: Any] {
        ["name": process.localizedName ?? allowed.id, "bundleId": allowed.id, "pid": Int(root.pid)]
    }

    func windows() throws -> [TargetWindow] {
        try check()
        return try root.nodes("AXWindows", limit: 128).compactMap { try TargetWindow(app: self, node: $0) }
    }

    func window(_ id: CGWindowID?) throws -> TargetWindow {
        let choices = try windows()
        if let id {
            guard let match = choices.first(where: { $0.id == id }) else { throw ProviderError.windowMissing }
            return match
        }
        if let focused = try root.node("AXFocusedWindow") {
            guard let match = choices.first(where: { $0.node == focused }) else { throw ProviderError.windowMissing }
            return match
        }
        guard choices.count == 1, let only = choices.first else { throw ProviderError.windowMissing }
        return only
    }
}

struct TargetWindow {
    let app: TargetApplication
    let node: AXNode
    let id: CGWindowID
    let bounds: CGRect
    let title: String
    let minimized: Bool
    let onScreen: Bool
    let layer: Int

    init?(app: TargetApplication, node: AXNode) throws {
        guard node.pid == app.root.pid, try node.string("AXRole") == "AXWindow",
              let metadata = try node.safeMetadata(role: "AXWindow"),
              let id = try? AccessibilityWindowIdentity.windowID(of: node.element),
              let info = CGWindowListCopyWindowInfo(.optionIncludingWindow, id) as? [[String: Any]],
              let entry = info.first(where: { $0[kCGWindowNumber as String] as? CGWindowID == id }),
              entry[kCGWindowOwnerPID as String] as? pid_t == app.root.pid,
              let bounds = try node.frame() else { return nil }
        self.app = app
        self.node = node
        self.id = id
        self.bounds = bounds
        title = String((metadata.title ?? "").prefix(1024))
        minimized = try node.read("AXMinimized") as? Bool == true
        onScreen = entry[kCGWindowIsOnscreen as String] as? Bool == true
        layer = entry[kCGWindowLayer as String] as? Int ?? 0
    }

    var metadata: [String: Any] {
        [
            "id": Int(id), "title": title, "x": bounds.minX, "y": bounds.minY,
            "width": bounds.width, "height": bounds.height,
            "isMinimized": minimized, "isOffscreen": !onScreen, "platform": ["layer": layer]
        ]
    }

    func check(focused: Bool = false) throws {
        try app.check()
        guard let current = try TargetWindow(app: app, node: node),
              current.id == id, current.bounds == bounds else { throw ProviderError.stale }
        if focused {
            guard app.process.isActive, current.onScreen, !current.minimized,
                  try app.root.node("AXFocusedWindow") == node else { throw ProviderError.notFocused }
        }
    }

    func owns(_ target: AXNode) throws -> Bool {
        guard target.pid == app.root.pid else { return false }
        if target == node { return true }
        if let owner = try target.read("AXWindow") {
            return CFGetTypeID(owner) == AXUIElementGetTypeID() && CFEqual(owner, node.element)
        }
        // Some controls publish only AXParent. Stop at the first window in that chain.
        var current = target
        for _ in 0..<64 {
            guard let parent = try current.node("AXParent") else { return false }
            if parent == node { return true }
            guard try parent.string("AXRole") != "AXWindow" else { return false }
            current = parent
        }
        return false
    }

    func requireMember(_ target: AXNode) throws {
        guard try owns(target) else { throw ProviderError.blocked }
        var current = target
        for _ in 0..<64 {
            if current == node { return }
            guard let role = try current.string("AXRole"), role != "AXWindow", role != "AXApplication",
                  try current.safeMetadata(role: role) != nil else { throw ProviderError.blocked }
            guard let parent = try current.node("AXParent") else { break }
            current = parent
        }
        throw ProviderError.stale
    }
}
