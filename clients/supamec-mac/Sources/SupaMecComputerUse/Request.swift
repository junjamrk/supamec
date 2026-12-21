// Copyright (c) 2026 Lovecast Inc. MIT license in third_party/orca/LICENSE.
// Modified for SupaMec from native/computer-use-macos at d337d7a.
import CoreGraphics
import Foundation

struct ProviderError: Error {
    let code: String
    let message: String

    init(_ code: String, _ message: String) {
        self.code = code
        self.message = message
    }

    static let invalid = ProviderError("invalid_argument", "Invalid request, parameter type or range.")
    static let blocked = ProviderError("app_blocked", "The requested app is outside the permitted target.")
    static let stale = ProviderError("snapshot_stale", "Read the window again with getAppState.")
    static let unsupported = ProviderError("action_not_supported", "This action is unavailable for the target.")
    static let uncertain = ProviderError("action_unconfirmed", "Input may have taken effect. Read the app state before retrying.")
}

enum Locator {
    case element(Int)
    case point(CGPoint)
}

enum SecondaryAction: String, Decodable {
    case increment = "AXIncrement"
    case decrement = "AXDecrement"
    case reveal = "AXScrollToVisible"
}

enum Action {
    case click(Locator)
    case insert(String, index: Int?)
    case setValue(String, index: Int)
    case key(Key)
    case scroll(ScrollDirection, pages: Double, at: Locator?)
    case secondary(SecondaryAction, index: Int)
}

enum Command {
    case handshake
    case listWindows
    case getAppState(window: CGWindowID?)
    case action(Action, window: CGWindowID?, snapshot: UUID?)
}

// A raw coding key lets us reject extra keys, including selectors for other apps.
private struct Field: CodingKey, ExpressibleByStringLiteral {
    let stringValue: String
    var intValue: Int? { nil }
    init(stringValue: String) { self.stringValue = stringValue }
    init(stringLiteral value: String) { stringValue = value }
    init?(intValue: Int) { return nil }
}

private extension KeyedDecodingContainer where Key == Field {
    func only(_ names: Set<String>) throws {
        guard allKeys.allSatisfy({ names.contains($0.stringValue) }) else { throw ProviderError.invalid }
    }

    func optional<T: Decodable>(_ type: T.Type, _ name: Field) throws -> T? {
        try contains(name) ? decode(type, forKey: name) : nil
    }

    func index() throws -> Int {
        let value = try decode(Int.self, forKey: "elementIndex")
        guard value >= 0 else { throw ProviderError.invalid }
        return value
    }

    func locator() throws -> Locator? {
        if contains("x") || contains("y") {
            let x = try decode(Double.self, forKey: "x")
            let y = try decode(Double.self, forKey: "y")
            guard !contains("elementIndex"), x.isFinite, y.isFinite, x >= 0, y >= 0 else {
                throw ProviderError.invalid
            }
            return .point(CGPoint(x: x, y: y))
        }
        return try contains("elementIndex") ? .element(index()) : nil
    }

    func text(_ name: Field, allowEmpty: Bool = false) throws -> String {
        let value = try decode(String.self, forKey: name)
        guard (allowEmpty || !value.isEmpty), value.utf8.count <= 32_768, !value.utf8.contains(0) else {
            throw ProviderError.invalid
        }
        return value
    }
}

struct Request: Decodable {
    let id: Int
    let app: String
    let command: Command

    init(from decoder: Decoder) throws {
        let envelope = try decoder.container(keyedBy: Field.self)
        try envelope.only(["id", "method", "params"])
        id = try envelope.decode(Int.self, forKey: "id")
        let method = try envelope.decode(String.self, forKey: "method")
        let params = try envelope.nestedContainer(keyedBy: Field.self, forKey: "params")
        app = try params.decode(String.self, forKey: "app")

        if method == "handshake" || method == "listWindows" {
            try params.only(["app"])
            command = method == "handshake" ? .handshake : .listWindows
            return
        }

        let window = try params.optional(CGWindowID.self, "windowId")
        guard window != 0, try params.optional(Bool.self, "noScreenshot") != false else {
            throw ProviderError.invalid
        }
        let common: Set<String> = ["app", "windowId", "noScreenshot"]
        if method == "getAppState" {
            try params.only(common)
            command = .getAppState(window: window)
            return
        }

        let snapshot = try params.optional(UUID.self, "snapshotId")
        let fields = common.union(["snapshotId"])
        let action: Action
        switch method {
        case "click":
            try params.only(fields.union(["elementIndex", "x", "y"]))
            guard let locator = try params.locator() else { throw ProviderError.invalid }
            action = .click(locator)
        case "typeText", "pasteText":
            try params.only(fields.union(["elementIndex", "text"]))
            action = try .insert(params.text("text"), index: params.contains("elementIndex") ? params.index() : nil)
        case "setValue":
            try params.only(fields.union(["elementIndex", "value"]))
            action = try .setValue(params.text("value", allowEmpty: true), index: params.index())
        case "pressKey", "hotkey":
            try params.only(fields.union(["key"]))
            action = try .key(Key(params.text("key")))
        case "scroll":
            try params.only(fields.union(["direction", "pages", "elementIndex", "x", "y"]))
            let direction = try params.decode(ScrollDirection.self, forKey: "direction")
            let pages = try params.optional(Double.self, "pages") ?? 1
            guard pages > 0, pages <= 10 else { throw ProviderError.invalid }
            action = try .scroll(direction, pages: pages, at: params.locator())
        case "performSecondaryAction":
            try params.only(fields.union(["elementIndex", "action"]))
            action = try .secondary(params.decode(SecondaryAction.self, forKey: "action"), index: params.index())
        default:
            throw ProviderError("invalid_argument", "Unknown method.")
        }
        command = .action(action, window: window, snapshot: snapshot)
    }
}
