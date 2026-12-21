// Copyright (c) 2026 Lovecast Inc. MIT license in third_party/orca/LICENSE.
// Modified for SupaMec from native/computer-use-macos at d337d7a.
import Foundation

final class Provider {
    private let allowed = AllowedBundle(ProcessInfo.processInfo.environment["MEC_COMPUTER_APP_ID"])
    private var bound: TargetApplication?
    private var last: Snapshot?
    private var nextIndex = 0

    func handle(_ request: Request) throws -> [String: Any] {
        guard let allowed, allowed.id.utf8.elementsEqual(request.app.utf8) else { throw ProviderError.blocked }
        switch request.command {
        case .handshake:
            return [
                "platform": "darwin", "provider": "supamec-computer-use", "protocolVersion": 1, "providerVersion": "1.0.0",
                "supports": [
                    "apps": ["list": false, "bundleIds": true, "pids": false, "launch": false],
                    "windows": ["list": true, "targetById": true, "targetByIndex": false],
                    "observation": ["screenshot": false, "disabledState": true],
                    "actions": ["click": true, "typeText": true, "typeTextElement": true, "pressKey": true,
                                "hotkey": true, "pasteText": true, "scroll": true, "setValue": true,
                                "performAction": true, "drag": false]
                ]
            ]
        case .listWindows:
            let app = try target(allowed)
            let windows = try app.windows()
            try app.check()
            return ["app": app.metadata, "windows": windows.map(\.metadata)]
        case let .getAppState(window):
            let view = try observe(target(allowed).window(window), previous: last)
            last = view
            return view.result
        case let .action(action, window, snapshot):
            if let snapshot, snapshot != last?.id { throw ProviderError.stale }
            if let window, let last, last.window.id != window { throw ProviderError.stale }
            let app = try target(allowed)
            let selected = try app.window(window ?? last?.window.id)
            if let last, last.window.node != selected.node { throw ProviderError.stale }
            let before = try observe(selected, previous: last)
            if let last, last.elements != before.elements { throw ProviderError.stale }
            if snapshot != nil && (last?.treeText != before.treeText || last?.window.bounds != selected.bounds ||
                                   last?.focusedElementId != before.focusedElementId || last?.selection != before.selection) {
                throw ProviderError.stale
            }
            let input = Input(view: before, previous: last)
            last = nil
            let delivery = try input.perform(action)
            do {
                let after = try observe(app.window(selected.id), previous: before)
                guard after.window.node == selected.node else { throw ProviderError.stale }
                last = after
                var result = after.result
                result["action"] = delivery.metadata(window: selected.id)
                return result
            } catch {
                // A failed readback must never cause an automatic second delivery.
                throw ProviderError.uncertain
            }
        }
    }

    private func target(_ allowed: AllowedBundle) throws -> TargetApplication {
        if let bound { return bound }
        let app = try TargetApplication(allowed)
        bound = app
        return app
    }

    private func observe(_ window: TargetWindow, previous: Snapshot?) throws -> Snapshot {
        let state = try TreeRenderer(window: window, previous: previous, nextIndex: nextIndex).snapshot()
        nextIndex = state.nextIndex
        return state
    }
}
