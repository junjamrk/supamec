// Copyright (c) 2026 Lovecast Inc. MIT license in third_party/orca/LICENSE.
// Modified for SupaMec from native/computer-use-macos at d337d7a.
import CoreGraphics
import Foundation

enum ScrollDirection: String, Decodable {
    case up, down, left, right

    enum Axis {
        case vertical, horizontal
    }

    var axis: Axis {
        self == .up || self == .down ? .vertical : .horizontal
    }

    /// Expected sign of the scroll bar AXValue delta (0 = top/left, 1 = bottom/right).
    var expectedSign: Double {
        self == .down || self == .right ? 1 : -1
    }

    var pageAction: String {
        switch self {
        case .up: return "AXScrollUpByPage"
        case .down: return "AXScrollDownByPage"
        case .left: return "AXScrollLeftByPage"
        case .right: return "AXScrollRightByPage"
        }
    }
}

enum Key {
    case selectAll
    case stroke(CGKeyCode, shift: Bool)

    init(_ specification: String) throws {
        guard specification.utf8.count <= 32, specification.utf8.allSatisfy({ (32...126).contains($0) }) else {
            throw ProviderError.invalid
        }
        let key = specification.lowercased()
        if key == "cmd+a" || key == "command+a" {
            self = .selectAll
            return
        }
        let shift = key.hasPrefix("shift+")
        let name = shift ? String(key.dropFirst("shift+".count)) : key
        guard let code = Self.codes[name],
              !shift || ["tab", "left", "right", "up", "down", "home", "end"].contains(name)
        else { throw ProviderError.unsupported }
        self = .stroke(code, shift: shift)
    }

    private static let codes: [String: CGKeyCode] = [
        "a": 0, "s": 1, "d": 2, "f": 3, "h": 4, "g": 5, "z": 6, "x": 7, "c": 8, "v": 9,
        "b": 11, "q": 12, "w": 13, "e": 14, "r": 15, "y": 16, "t": 17, "1": 18, "2": 19,
        "3": 20, "4": 21, "6": 22, "5": 23, "=": 24, "9": 25, "7": 26, "-": 27, "8": 28,
        "0": 29, "]": 30, "o": 31, "u": 32, "[": 33, "i": 34, "p": 35, "return": 36,
        "enter": 36, "l": 37, "j": 38, "'": 39, "k": 40, ";": 41, "\\": 42, ",": 43,
        "/": 44, "n": 45, "m": 46, ".": 47, "tab": 48, "space": 49, "`": 50,
        "backspace": 51, "delete": 51, "escape": 53, "esc": 53, "left": 123, "right": 124,
        "down": 125, "up": 126, "insert": 114, "home": 115, "pageup": 116, "page_up": 116,
        "forwarddelete": 117, "end": 119, "pagedown": 121, "page_down": 121,
    ]
}
