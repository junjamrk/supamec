// Copyright (c) 2026 Lovecast Inc. MIT license in third_party/orca/LICENSE.
// Modified for SupaMec from native/computer-use-macos at d337d7a.
import ApplicationServices
import Foundation

// AX strings are evidence for an exact match. Swift String equality folds equivalent Unicode spellings.
private func sameBytes(_ lhs: String?, _ rhs: String?) -> Bool {
    switch (lhs, rhs) {
    case let (a?, b?): return a.utf8.elementsEqual(b.utf8)
    case (nil, nil): return true
    default: return false
    }
}

struct ElementIdentity: Hashable {
    let node: AXNode
    let role: String
    let identifier: String?
    let title: String?
    let label: String?
    let url: String?

    static func == (lhs: Self, rhs: Self) -> Bool {
        lhs.node == rhs.node && sameBytes(lhs.role, rhs.role) && sameBytes(lhs.identifier, rhs.identifier) &&
            sameBytes(lhs.title, rhs.title) && sameBytes(lhs.label, rhs.label) && sameBytes(lhs.url, rhs.url)
    }
}

struct SnapshotElement: Equatable {
    let identity: ElementIdentity
    let value: String?

    static func == (lhs: Self, rhs: Self) -> Bool {
        lhs.identity == rhs.identity && sameBytes(lhs.value, rhs.value)
    }

    var label: String {
        [identity.title, identity.label].compactMap { $0 }
            .first { !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty } ?? ""
    }

    func payload(index: Int) -> [String: Any] {
        var fields: [String: Any] = ["index": index, "role": identity.role, "label": label]
        if let identifier = identity.identifier, !identifier.isEmpty { fields["identifier"] = identifier }
        if let value { fields["value"] = value }
        return fields
    }

    // Keep an empty string distinct from unreadable, masked, incomplete or non-string values.
    static func rawValue(
        _ raw: CFTypeRef?,
        placeholder: String?,
        characterCount: @autoclosure () throws -> CFTypeRef?
    ) throws -> String? {
        guard let raw, CFGetTypeID(raw) == CFStringGetTypeID(), let text = raw as? String,
              text.utf8.count <= 32_768, text.isEmpty || text != placeholder,
              !text.unicodeScalars.contains(where: { scalar in
                  switch scalar.value {
                  case 9, 10, 13: return false
                  case 0...31, 127...159, 0x061C, 0x200B, 0x200E, 0x200F, 0x202A...0x202E,
                       0x2060, 0x2066...0x2069, 0xFEFF, 0xFFFC, 0xFFFD: return true
                  default: return false
                  }
              }) else { return nil }
        if let count = try characterCount() {
            guard CFGetTypeID(count) == CFNumberGetTypeID(), let number = count as? NSNumber,
                  Int(exactly: number.doubleValue) == text.utf16.count else { return nil }
        }
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        if !trimmed.isEmpty && trimmed.allSatisfy({ "*•●◦∙".contains($0) }) { return nil }
        let markers = ["[redacted]", "<redacted>", "[secure]", "***", "••", "●●", "◦◦", "∙∙", "…", "..."]
        if markers.contains(where: trimmed.lowercased().contains) { return nil }
        return text
    }
}

struct Snapshot {
    let id = UUID()
    let window: TargetWindow
    var nextIndex: Int
    var elements: [Int: SnapshotElement] = [:]
    var disabled: [Int] = []
    var focusedElementId: Int?
    var selection: NSRange?
    var treeText = ""
    var truncated = false
    var depthLimit = false

    func element(_ index: Int) throws -> AXNode {
        guard let element = elements[index] else { throw ProviderError.stale }
        guard !disabled.contains(index) else { throw ProviderError("element_not_enabled", "The control is disabled.") }
        return element.identity.node
    }

    var result: [String: Any] {
        var state: [String: Any] = [
            "id": id.uuidString, "app": window.app.metadata, "window": window.metadata,
            "coordinateSpace": "window", "treeText": treeText, "elementCount": elements.count,
            "elements": elements.sorted { $0.key < $1.key }.map { $0.value.payload(index: $0.key) },
            "focusedElementId": focusedElementId.map { $0 as Any } ?? NSNull(),
            "disabledElementIndexes": disabled.sorted(),
            "truncation": [
                "truncated": truncated, "maxNodes": TreeRenderer.maxNodes,
                "maxDepth": TreeRenderer.maxDepth, "maxDepthReached": depthLimit
            ]
        ]
        if let selection { state["selection"] = ["location": selection.location, "length": selection.length] }
        return ["snapshot": state, "screenshot": NSNull(), "screenshotStatus": ["state": "skipped", "reason": "no_screenshot_flag"]]
    }
}

final class TreeRenderer {
    static let maxNodes = 1200
    static let maxDepth = 64
    private let window: TargetWindow
    private let focused: AXNode?
    private let previousIndexes: [ElementIdentity: Int]
    private var seen = Set<AXNode>()
    private var state: Snapshot
    private var lines: [String] = []
    private var byteCount = 0

    init(window: TargetWindow, previous: Snapshot?, nextIndex: Int) throws {
        self.window = window
        focused = try window.app.root.node("AXFocusedUIElement")
        if let previous, previous.window.id == window.id, previous.window.node == window.node {
            previousIndexes = Dictionary(previous.elements.map { ($0.value.identity, $0.key) }, uniquingKeysWith: min)
        } else {
            previousIndexes = [:]
        }
        state = Snapshot(window: window, nextIndex: nextIndex)
    }

    func snapshot() throws -> Snapshot {
        let app = window.app
        lines = [
            "App=\(app.allowed.id) (pid \(app.root.pid))",
            "Window: \"\(SnapshotRenderHeuristics.sanitize(window.title))\".", ""
        ]
        try render(window.node, depth: 0, scrollFrames: [])
        try window.check()
        guard !state.elements.isEmpty else { throw ProviderError.windowMissing }
        if state.truncated { lines.append("... (snapshot limit)") }
        state.treeText = lines.joined(separator: "\n")
        return state
    }

    private func render(_ node: AXNode, depth: Int, scrollFrames: [CGRect]) throws {
        guard seen.insert(node).inserted, let role = try node.string("AXRole"),
              role != "AXApplication", role != "AXMenuBar",
              role != "AXWindow" || node == window.node,
              try window.owns(node), let fields = try node.safeMetadata(role: role) else { return }

        let advertised = node.advertisedAttributes()
        func attribute(_ name: String) throws -> CFTypeRef? {
            if advertised?.contains(name) == false { return nil }
            return try node.read(name)
        }

        var traits: [String] = []
        if try attribute("AXSelected") as? Bool == true { traits.append("selected") }
        if try attribute("AXExpanded") as? Bool == true { traits.append("expanded") }
        if try attribute("AXEnabled") as? Bool == false { traits.append("disabled") }
        if AXNode.valueRoles.contains(role), node.settable("AXValue") { traits.append("settable") }

        let raw = try attribute("AXValue")
        let value = (raw as? String) ?? (raw as? NSNumber)?.stringValue
        let url = try attribute("AXURL")
        let actions = try node.actions()
        let children = try childNodes(node, role: role, scrollFrames: scrollFrames)
        let description = try SnapshotRenderNode(
            role: role, roleDescription: attribute("AXRoleDescription") as? String,
            title: fields.title, label: fields.description,
            value: value.map { String($0.prefix(2048)) }, placeholder: fields.placeholder,
            url: (url as? URL)?.absoluteString ?? (url as? String),
            traits: traits, rawActions: actions, childCount: children.count
        )
        let identifier = fields.identifier
        if identifier?.isEmpty == false || !SnapshotRenderHeuristics.shouldElide(description) || node == focused {
            let identity = ElementIdentity(
                node: node, role: role, identifier: identifier,
                title: description.title, label: description.label, url: description.url
            )
            let index = previousIndexes[identity] ?? state.nextIndex
            if index == state.nextIndex { state.nextIndex += 1 }
            let evidence = try SnapshotElement.rawValue(
                raw, placeholder: fields.placeholder, characterCount: attribute("AXNumberOfCharacters")
            )
            let element = SnapshotElement(identity: identity, value: evidence)
            state.elements[index] = element
            if traits.contains("disabled") { state.disabled.append(index) }
            if node == focused {
                state.focusedElementId = index
                if AXNode.textRoles.contains(role), let evidence {
                    state.selection = try? node.textSelection(in: evidence)
                }
            }
            let text = SnapshotRenderHeuristics.line(index: index, node: description)
            let line = String(repeating: "\t", count: depth) + text.prefix(4096)
            lines.append(line)
            let bindingBytes = role.utf8.count + element.label.utf8.count +
                (evidence?.utf8.count ?? 0) + (identifier?.utf8.count ?? 0)
            byteCount += max(line.utf8.count, bindingBytes)
            if text.count > 4096 || (value?.count ?? 0) > 2048 { state.truncated = true }
        }
        guard !SnapshotRenderHeuristics.shouldSuppressChildren(description) else { return }
        var frames = scrollFrames
        if role == "AXScrollArea", let frame = try node.frame() { frames.append(frame) }
        for child in children {
            guard seen.count < Self.maxNodes, depth + 1 < Self.maxDepth, byteCount < 256 * 1024 else {
                state.truncated = true
                if depth + 1 >= Self.maxDepth { state.depthLimit = true }
                break
            }
            try render(child, depth: depth + 1, scrollFrames: frames)
        }
    }

    private func childNodes(_ node: AXNode, role: String, scrollFrames: [CGRect]) throws -> [AXNode] {
        let limit = Self.maxNodes + 1
        if ["AXBrowser", "AXList", "AXOutline", "AXTable"].contains(role) {
            let visible = try node.nodes("AXVisibleRows", limit: limit)
            let origin = window.bounds.origin
            func local(_ frame: CGRect) -> CGRect { frame.offsetBy(dx: -origin.x, dy: -origin.y) }
            let clip = try VisibleRowSelection.clipRect(
                windowSize: window.bounds.size, parentFrame: node.frame().map(local),
                scrollAreaFrames: scrollFrames.map(local)
            )
            let rows = try VisibleRowSelection.select(
                visibleRows: visible, allRows: { try node.nodes("AXRows", limit: limit) }, clipRect: clip,
                rowFrame: { try $0.frame().map(local) }
            )
            if !rows.isEmpty { return rows }
        }
        return try node.nodes("AXChildren", limit: limit)
    }
}
