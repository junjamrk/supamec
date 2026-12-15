import Foundation

struct ReviewDiffLine: Identifiable {
  let id: Int
  let text: String
  let newLine: Int?

  private static func decodedPath(_ header: Substring) -> String? {
    let name = header.split(separator: "\t", maxSplits: 1).first ?? ""
    var bytes = Array(name.utf8)
    if bytes.first == 34 && bytes.last == 34 {
      var decoded: [UInt8] = []
      var i = 1
      let escapes: [UInt8: UInt8] = [97: 7, 98: 8, 116: 9, 110: 10, 118: 11, 102: 12, 114: 13, 34: 34, 92: 92]
      while i < bytes.count - 1 {
        if bytes[i] != 92 { decoded.append(bytes[i]); i += 1; continue }
        i += 1
        guard i < bytes.count - 1 else { return nil }
        if let escaped = escapes[bytes[i]] { decoded.append(escaped); i += 1; continue }
        guard i + 3 < bytes.count, let octal = UInt8(String(decoding: bytes[i..<i+3], as: UTF8.self), radix: 8) else { return nil }
        decoded.append(octal)
        i += 3
      }
      bytes = decoded
    }
    return String(bytes: bytes, encoding: .utf8)
  }

  static func lines(in diff: String, file: String) -> [Self] {
    var result: [Self] = []
    var path: String?
    var oldPath: String?
    var next: Int?
    for (offset, raw) in diff.components(separatedBy: "\n").enumerated() {
      if raw.hasPrefix("diff --git ") {
        path = raw == "diff --git a/\(file) b/\(file)" ? file : nil
        oldPath = nil
        next = nil
      } else if next == nil, raw.hasPrefix("rename to ") {
        path = decodedPath(raw.dropFirst(10))
      } else if next == nil, raw.hasPrefix("--- "), let old = decodedPath(raw.dropFirst(4)), old.hasPrefix("a/") {
        oldPath = String(old.dropFirst(2))
      } else if next == nil, raw.hasPrefix("+++ "), let name = decodedPath(raw.dropFirst(4)) {
        path = name == "/dev/null" ? oldPath : name.hasPrefix("b/") ? String(name.dropFirst(2)) : nil
      } else if raw.hasPrefix("@@ ") {
        let fields = raw.split(separator: " ")
        next = fields.count >= 4 ? Int(fields[2].dropFirst().prefix(while: { $0.isNumber })) : nil
      }
      guard path == file, !file.isEmpty else { continue }
      var line: Int?
      if let n = next, raw.hasPrefix(" ") || raw.hasPrefix("+") {
        line = n
        next = n + 1
      }
      result.append(Self(id: offset, text: raw, newLine: line))
    }
    return result
  }
}

struct ReviewLineSelection {
  private(set) var anchor: Int?
  private(set) var range = 1...1

  mutating func select(_ line: Int, extending: Bool) {
    if extending, let anchor {
      range = min(anchor, line)...max(anchor, line)
    } else {
      anchor = line
      range = line...line
    }
  }
}
