import Foundation

/// One row of the code page's diff box, parsed the way the web does (data/runtime-model.js parseUnifiedDiff):
/// hunk and file rows are headers, the `diff --git`, `index` and `---` lines are hidden.
struct ReviewDiffLine: Identifiable, Hashable {
  enum Kind { case header, add, del, context }

  let id: Int
  let kind: Kind
  let oldLine: Int?
  let newLine: Int?
  let text: String
  /// The path of the last `+++` (or deleted `---`) file row above this line.
  let file: String?

  /// The line number a review comment on this row is filed under.
  var anchor: Int? { kind == .header ? nil : newLine ?? oldLine }

  static func parse(_ diff: String) -> [Self] {
    var rows: [Self] = []
    var currentFile: String?
    var oldPath: String?
    var inHunk = false
    var oldNum = 0
    var newNum = 0

    func emit(kind: Kind, oldLine: Int?, newLine: Int?, text: String) {
      rows.append(Self(id: rows.count, kind: kind, oldLine: oldLine, newLine: newLine, text: text, file: currentFile))
    }

    for raw in diff.components(separatedBy: "\n") {
      if raw.hasPrefix("diff --git ") {
        inHunk = false
        oldPath = nil
        currentFile = nil
        continue
      }

      if !inHunk {
        if raw.hasPrefix("rename to ") {
          currentFile = decodedPath(raw.dropFirst(10))
          continue
        }
        if raw.hasPrefix("--- ") {
          if let old = decodedPath(raw.dropFirst(4)), old != "/dev/null" {
            oldPath = old.hasPrefix("a/") ? String(old.dropFirst(2)) : old
          }
          continue
        }
        if raw.hasPrefix("+++ ") {
          if let name = decodedPath(raw.dropFirst(4)) {
            if name == "/dev/null" {
              currentFile = oldPath
            } else if name.hasPrefix("b/") {
              currentFile = String(name.dropFirst(2))
            } else {
              currentFile = name
            }
          }
          let headerText = currentFile ?? String(raw.dropFirst(4))
          emit(kind: .header, oldLine: nil, newLine: nil, text: headerText)
          continue
        }
        if raw.hasPrefix("index ") || raw.hasPrefix("new file ") || raw.hasPrefix("deleted file ") ||
            raw.hasPrefix("similarity index ") || raw.hasPrefix("rename from ") {
          continue
        }
      }

      if raw.hasPrefix("@@ ") {
        let fields = raw.split(separator: " ")
        guard fields.count >= 3,
              let from = Int(fields[1].dropFirst().prefix(while: \.isNumber)),
              let to = Int(fields[2].dropFirst().prefix(while: \.isNumber)) else { continue }
        oldNum = from
        newNum = to
        inHunk = true
        emit(kind: .header, oldLine: nil, newLine: nil, text: raw)
      } else if inHunk && raw.hasPrefix("+") {
        let n = newNum
        newNum += 1
        emit(kind: .add, oldLine: nil, newLine: n, text: String(raw.dropFirst()))
      } else if inHunk && raw.hasPrefix("-") {
        let o = oldNum
        oldNum += 1
        emit(kind: .del, oldLine: o, newLine: nil, text: String(raw.dropFirst()))
      } else if inHunk && raw.hasPrefix(" ") {
        let o = oldNum
        let n = newNum
        oldNum += 1
        newNum += 1
        emit(kind: .context, oldLine: o, newLine: n, text: String(raw.dropFirst()))
      }
    }
    return rows
  }

  private static func decodedPath(_ header: Substring) -> String? {
    let name = header.split(separator: "\t", maxSplits: 1).first ?? ""
    var bytes = Array(name.utf8)
    if bytes.first == 34 && bytes.last == 34 && bytes.count >= 2 {
      var decoded: [UInt8] = []
      var i = 1
      let escapes: [UInt8: UInt8] = [97: 7, 98: 8, 116: 9, 110: 10, 118: 11, 102: 12, 114: 13, 34: 34, 92: 92]
      while i < bytes.count - 1 {
        if bytes[i] != 92 { decoded.append(bytes[i]); i += 1; continue }
        i += 1
        guard i < bytes.count - 1 else { return nil }
        if let escaped = escapes[bytes[i]] { decoded.append(escaped); i += 1; continue }
        guard i + 3 < bytes.count,
              let octal = UInt8(String(decoding: bytes[i..<i + 3], as: UTF8.self), radix: 8) else { return nil }
        decoded.append(octal)
        i += 3
      }
      bytes = decoded
    }
    return String(bytes: bytes, encoding: .utf8)
  }
}
