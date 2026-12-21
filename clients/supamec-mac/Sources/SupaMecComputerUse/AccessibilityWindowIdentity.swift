// Copyright (c) 2026 Lovecast Inc. MIT license in third_party/orca/LICENSE.
// Modified for SupaMec from native/computer-use-macos at d337d7a.
import ApplicationServices
import CoreGraphics
import Darwin
import Foundation

enum AccessibilityWindowIdentity {
    private enum Failure: Error {
        case unreadable
    }

    /// The caller rejects both an absent and an unreadable window ID.
    static func windowID(of element: AXUIElement) throws -> CGWindowID? {
        var nativeAbsent = true
        if let getWindow {
            var windowID: CGWindowID = 0
            let status = getWindow(element, &windowID)
            if status == .success, windowID != 0 { return windowID }
            nativeAbsent = status == .attributeUnsupported || status == .noValue
        }

        var value: CFTypeRef?
        switch AXUIElementCopyAttributeValue(element, "AXWindowNumber" as CFString, &value) {
        case .success:
            guard let number = value as? NSNumber,
                  CFGetTypeID(number) != CFBooleanGetTypeID(),
                  let windowID = CGWindowID(exactly: number.doubleValue), windowID != 0
            else { throw Failure.unreadable }
            return windowID
        case .attributeUnsupported, .noValue:
            guard nativeAbsent else { throw Failure.unreadable }
            return nil
        default:
            throw Failure.unreadable
        }
    }

    private typealias GetWindow = @convention(c) (AXUIElement, UnsafeMutablePointer<CGWindowID>) -> AXError

    // AppKit and WebKit windows often omit AXWindowNumber.
    private static let getWindow: GetWindow? = {
        guard let symbol = dlsym(UnsafeMutableRawPointer(bitPattern: -2), "_AXUIElementGetWindow") else { return nil }
        // SAFETY: HIServices exports AXError _AXUIElementGetWindow(AXUIElementRef, CGWindowID *).
        return unsafeBitCast(symbol, to: GetWindow.self)
    }()
}
