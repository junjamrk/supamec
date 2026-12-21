// Copyright (c) 2026 Lovecast Inc. MIT license in third_party/orca/LICENSE.
// Modified for SupaMec from native/computer-use-macos at d337d7a.
import ApplicationServices
import Foundation

/// All AX references, including embedded views and hit-test results, enter through the PID check.
struct AXNode: Hashable {
    let element: AXUIElement
    let pid: pid_t

    init?(_ element: AXUIElement, owner: pid_t) {
        var actual: pid_t = 0
        guard owner > 0, AXUIElementGetPid(element, &actual) == .success, actual == owner else { return nil }
        self.element = element
        pid = owner
        _ = AXUIElementSetMessagingTimeout(element, 2)
    }

    func read(_ name: String) throws -> CFTypeRef? {
        var value: CFTypeRef?
        switch AXUIElementCopyAttributeValue(element, name as CFString, &value) {
        case .success: return value
        case .attributeUnsupported, .noValue, .notImplemented: return nil
        case .apiDisabled: throw ProviderError.permission
        case .invalidUIElement: throw ProviderError.stale
        case .cannotComplete: throw ProviderError("action_timeout", "The app did not answer an accessibility request.")
        default: throw ProviderError("accessibility_error", "Unable to read a target attribute.")
        }
    }

    func string(_ name: String) throws -> String? {
        try read(name) as? String
    }

    func textSelection(in text: String) throws -> NSRange? {
        func decode(_ raw: CFTypeRef) throws -> NSRange {
            var range = CFRange()
            let count = text.utf16.count
            guard CFGetTypeID(raw) == AXValueGetTypeID(), AXValueGetValue(raw as! AXValue, .cfRange, &range),
                  range.location >= 0, range.location <= count,
                  range.length >= 0, range.length <= count - range.location else { throw ProviderError.stale }
            let result = NSRange(location: range.location, length: range.length)
            guard Range(result, in: text) != nil else { throw ProviderError.stale }
            return result
        }

        let single = try read("AXSelectedTextRange").map(decode)
        if let raw = try read("AXSelectedTextRanges") {
            guard let ranges = raw as? [AnyObject], ranges.count <= 1 else { throw ProviderError.stale }
            if let first = ranges.first {
                let range = try decode(first)
                if let single, single != range { throw ProviderError.stale }
                return range
            }
            if let single, single.length != 0 { throw ProviderError.stale }
        }
        // Only a verified empty field has a unique insertion point without AX range support.
        return single ?? (text.isEmpty ? NSRange(location: 0, length: 0) : nil)
    }

    func node(_ name: String) throws -> AXNode? {
        guard let value = try read(name), CFGetTypeID(value) == AXUIElementGetTypeID() else { return nil }
        return AXNode(value as! AXUIElement, owner: pid)
    }

    func nodes(_ name: String, limit: Int) throws -> [AXNode] {
        guard let children = try read(name) as? [AnyObject] else { return [] }
        return children.prefix(limit).compactMap { child in
            guard CFGetTypeID(child) == AXUIElementGetTypeID() else { return nil }
            return AXNode(child as! AXUIElement, owner: pid)
        }
    }

    func hit(at point: CGPoint) throws -> AXNode {
        var hit: AXUIElement?
        guard Float(point.x).isFinite, Float(point.y).isFinite,
              AXUIElementCopyElementAtPosition(element, Float(point.x), Float(point.y), &hit) == .success,
              let hit, let owned = AXNode(hit, owner: pid) else {
            throw ProviderError("element_not_found", "The target app could not identify this point.")
        }
        return owned
    }

    func advertisedAttributes() -> Set<String>? {
        var names: CFArray?
        guard AXUIElementCopyAttributeNames(element, &names) == .success,
              let list = names as? [String] else { return nil }
        var advertised = Set(list)
        // SwiftUI can advertise only AXAttributedDescription but still answer AXDescription.
        if advertised.contains("AXAttributedDescription") { advertised.insert("AXDescription") }
        return advertised
    }

    func actions() throws -> [String] {
        var value: CFArray?
        switch AXUIElementCopyActionNames(element, &value) {
        case .success: return value as? [String] ?? []
        case .actionUnsupported, .notImplemented, .noValue: return []
        default: throw ProviderError("accessibility_error", "Unable to read the target actions.")
        }
    }

    func settable(_ name: String) -> Bool {
        var result = DarwinBoolean(false)
        return AXUIElementIsAttributeSettable(element, name as CFString, &result) == .success && result.boolValue
    }

    func frame() throws -> CGRect? {
        var point = CGPoint.zero
        var size = CGSize.zero
        guard let position = try read("AXPosition"), let extent = try read("AXSize"),
              CFGetTypeID(position) == AXValueGetTypeID(), CFGetTypeID(extent) == AXValueGetTypeID(),
              AXValueGetValue(position as! AXValue, .cgPoint, &point),
              AXValueGetValue(extent as! AXValue, .cgSize, &size),
              point.x.isFinite, point.y.isFinite, size.width > 0, size.height > 0,
              (point.x + size.width).isFinite, (point.y + size.height).isFinite else { return nil }
        return CGRect(origin: point, size: size)
    }

    static let textRoles: Set<String> = ["AXTextField", "AXTextArea", "AXSearchField", "AXComboBox"]
    static let valueRoles = textRoles.union(["AXCheckBox", "AXRadioButton", "AXSlider"])

    struct Metadata {
        let identifier: String?
        let title: String?
        let description: String?
        let placeholder: String?
    }

    // Use the same AX metadata for the security decision and the exposed binding.
    func safeMetadata(role: String) throws -> Metadata? {
        let subrole = try string("AXSubrole") ?? ""
        if ["AXSystemDialog", "AXSystemFloatingWindow"].contains(subrole) { return nil }
        let kind = (role + " " + subrole).lowercased()
        if kind.contains("secure") || kind.contains("password") { return nil }
        if let flag = try read("AXProtectedContent"), (flag as? Bool) != false { return nil }

        let fields = try Metadata(identifier: string("AXIdentifier"), title: string("AXTitle"),
                                  description: string("AXDescription"), placeholder: string("AXPlaceholderValue"))
        let identifier = fields.identifier?.lowercased() ?? ""
        if ["password", "passcode", "securetext", "verificationcode", "one-time-code"].contains(where: identifier.contains) {
            return nil
        }
        if Self.textRoles.contains(role) || role == "AXStaticText" {
            let labels = [subrole, fields.title, fields.description, fields.placeholder]
                .compactMap { $0 }.joined(separator: " ").lowercased()
            if ["secure", "password", "passcode", "verification code", "one-time code",
                "密码", "验证码", "口令"].contains(where: labels.contains) { return nil }
        }
        return fields
    }
}
