// Copyright (c) 2026 Lovecast Inc. MIT license in third_party/orca/LICENSE.
// Modified for SupaMec from native/computer-use-macos at d337d7a.
import ApplicationServices
import Foundation

struct Delivery {
    let path: String
    let actionName: String
    let verified: String?

    init(_ actionName: String, path: String = "accessibility", verified: String? = nil) {
        self.path = path
        self.actionName = actionName
        self.verified = verified
    }

    func metadata(window: CGWindowID) -> [String: Any] {
        let verification = verified.map { ["state": "verified", "property": $0] } ??
            ["state": "unverified", "reason": path == "synthetic" ? "synthetic_input" : "accessibility_action_unasserted"]
        return ["path": path, "actionName": actionName, "targetWindowId": Int(window), "verification": verification]
    }
}

struct Input {
    let view: Snapshot
    let previous: Snapshot?
    var window: TargetWindow { view.window }

    func perform(_ action: Action) throws -> Delivery {
        switch action {
        case let .click(locator):
            return try click(locator)
        case let .insert(text, index):
            return try insert(text, in: index.map(indexed) ?? focused())
        case let .setValue(value, index):
            return try setValue(value, on: indexed(index))
        case let .key(key):
            let node = try focused()
            switch key {
            case .selectAll: return try selectAll(in: node)
            case let .stroke(code, shift): return try press(code, shift: shift, on: node)
            }
        case let .scroll(direction, pages, locator):
            return try scroll(direction, pages: pages, at: locator)
        case let .secondary(action, index):
            let node = try indexed(index)
            guard try node.actions().contains(action.rawValue) else { throw ProviderError.unsupported }
            try performAX(action.rawValue, on: node)
            return Delivery(action.rawValue)
        }
    }

    func indexed(_ index: Int) throws -> AXNode {
        guard let previous, previous.window.node == window.node,
              let expected = previous.elements[index], view.elements[index] == expected else { throw ProviderError.stale }
        return try view.element(index)
    }

    func focused(checkSelection: Bool = false) throws -> AXNode {
        guard let index = view.focusedElementId else { throw ProviderError.notFocused }
        if let previous, previous.focusedElementId != index { throw ProviderError.stale }
        let node = try view.element(index)
        guard try window.app.root.node("AXFocusedUIElement") == node else { throw ProviderError.notFocused }
        if checkSelection, let field = view.elements[index], AXNode.textRoles.contains(field.identity.role) {
            if let previous, previous.selection != view.selection { throw ProviderError.stale }
            guard let selection = view.selection, let expected = field.value,
                  try node.string("AXRole") == field.identity.role,
                  let current = try node.string("AXValue"), current.utf8.elementsEqual(expected.utf8),
                  try node.textSelection(in: current) == selection else { throw ProviderError.stale }
        }
        return node
    }

    func validate(_ node: AXNode, focused: Bool = false) throws {
        try window.requireMember(node)
        guard try node.read("AXEnabled") as? Bool != false else {
            throw ProviderError("element_not_enabled", "The control is disabled.")
        }
        try window.check(focused: focused)
    }

    func performAX(_ action: String, on node: AXNode) throws {
        try validate(node)
        guard AXUIElementPerformAction(node.element, action as CFString) == .success else {
            throw ProviderError.uncertain
        }
    }

    private func write(_ attribute: String, value: CFTypeRef, on node: AXNode, replacingSelection: Bool = false) throws {
        guard node.settable(attribute) else { throw ProviderError("value_not_settable", "This attribute is read-only.") }
        try validate(node)
        if replacingSelection, try focused(checkSelection: true) != node { throw ProviderError.stale }
        guard AXUIElementSetAttributeValue(node.element, attribute as CFString, value) == .success else {
            throw ProviderError.uncertain
        }
    }

    private func click(_ locator: Locator) throws -> Delivery {
        let node: AXNode
        let point: CGPoint?
        switch locator {
        case let .element(index):
            node = try indexed(index)
            point = nil
        case let .point(local):
            let absolute = try screenPoint(local)
            node = try window.app.root.hit(at: absolute)
            point = absolute
        }
        try validate(node)
        guard let role = try node.string("AXRole") else { throw ProviderError.stale }
        if point == nil, AXNode.textRoles.contains(role), node.settable("AXFocused") {
            try write("AXFocused", value: kCFBooleanTrue, on: node)
            let focused = try? window.app.root.node("AXFocusedUIElement")
            return Delivery("AXFocused", verified: focused == node ? "focus" : nil)
        }
        if try node.actions().contains("AXPress") {
            try performAX("AXPress", on: node)
            return Delivery("AXPress")
        }
        if ["AXRow", "AXCell", "AXOutlineRow"].contains(role), node.settable("AXSelected") {
            try write("AXSelected", value: kCFBooleanTrue, on: node)
            return Delivery("AXSelected", verified: (try? node.read("AXSelected") as? Bool) == true ? "selection" : nil)
        }
        return try pointerClick(on: node, at: point)
    }

    private func setValue(_ value: String, on node: AXNode) throws -> Delivery {
        try validate(node)
        guard let role = try node.string("AXRole"), AXNode.valueRoles.contains(role),
              try node.read("AXFilename") == nil, let current = try node.read("AXValue"),
              let coercion = AttributeValueCoercion(existingValue: current, requested: value) else {
            throw ProviderError("value_not_settable", "The value does not match an editable control.")
        }
        try write("AXValue", value: coercion.argument, on: node)
        let match = settled { coercion.matches(try node.read("AXValue")) }
        return Delivery("AXSetValue", verified: match ? "value" : nil)
    }

    private func textValue(_ node: AXNode) throws -> String {
        try validate(node)
        guard let role = try node.string("AXRole"), AXNode.textRoles.contains(role),
              try node.read("AXFilename") == nil, let text = try node.string("AXValue"),
              text.utf16.count <= 1_048_576 else { throw ProviderError.unsupported }
        return text
    }

    private func setSelection(_ range: CFRange, on node: AXNode) throws {
        var mutable = range
        guard let value = AXValueCreate(.cfRange, &mutable) else { throw ProviderError.unsupported }
        try write("AXSelectedTextRange", value: value, on: node)
    }

    private func selectAll(in node: AXNode) throws -> Delivery {
        let text = try textValue(node)
        let length = text.utf16.count
        try setSelection(CFRange(location: 0, length: length), on: node)
        let readback = try? node.textSelection(in: text)
        let selected = readback?.location == 0 && readback?.length == length
        return Delivery("AXSelectAll", verified: selected ? "selection" : nil)
    }

    private func insert(_ text: String, in node: AXNode) throws -> Delivery {
        guard let index = view.focusedElementId, let field = view.elements[index], field.identity.node == node,
              let current = field.value, let selection = view.selection, let range = Range(selection, in: current),
              try node.read("AXFilename") == nil else { throw ProviderError.stale }
        let next = current.replacingCharacters(in: range, with: text)
        let replaceSelection = node.settable("AXSelectedText")
        try write(replaceSelection ? "AXSelectedText" : "AXValue", value: (replaceSelection ? text : next) as CFString,
                  on: node, replacingSelection: true)
        let matched = settled { try node.string("AXValue") == next }
        if matched, !replaceSelection, node.settable("AXSelectedTextRange") {
            let caret = CFRange(location: selection.location + text.utf16.count, length: 0)
            try? setSelection(caret, on: node)
        }
        return Delivery("AXReplaceSelection", verified: matched ? "elementText" : nil)
    }

    // An AX read may initially return the cached value. Only repeat the read.
    private func settled(_ matches: () throws -> Bool) -> Bool {
        let deadline = ProcessInfo.processInfo.systemUptime + 0.5
        repeat {
            guard let matched = try? matches() else { return false }
            if matched { return true }
            Thread.sleep(forTimeInterval: 0.025)
        } while ProcessInfo.processInfo.systemUptime < deadline
        return false
    }
}
