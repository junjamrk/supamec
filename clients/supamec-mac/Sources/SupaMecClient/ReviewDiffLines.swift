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
  /// The path of the last `+++` file row above this line.
  let file: String?

  /// The line number a review comment on this row is filed under.
  var anchor: Int? { kind == .header ? nil : newLine ?? oldLine }

  static func parse(_ diff: String) -> [Self] {
    var rows: [Self] = []
    var old = 0
    var new = 0
    var file: String?
    func add(_ kind: Kind, _ oldLine: Int?, _ newLine: Int?, _ text: String) {
      rows.append(Self(id: rows.count, kind: kind, oldLine: oldLine, newLine: newLine, text: text, file: file))
    }
    for line in diff.components(separatedBy: "\n") {
      if line.hasPrefix("@@ ") {
        let fields = line.split(separator: " ")
        guard fields.count >= 3, let from = Int(fields[1].dropFirst().prefix(while: \.isNumber)),
              let to = Int(fields[2].dropFirst().prefix(while: \.isNumber)) else { continue }
        old = from
        new = to
        add(.header, nil, nil, line)
      } else if line.hasPrefix("+++ ") {
        let path = String(line.dropFirst(4))
        file = path.hasPrefix("b/") ? String(path.dropFirst(2)) : path
        add(.header, nil, nil, file ?? path)
      } else if line.hasPrefix("diff --git") || line.hasPrefix("---") || line.hasPrefix("index ") || line.hasPrefix("+++") {
        continue
      } else if line.hasPrefix("+") {
        add(.add, nil, new, String(line.dropFirst()))
        new += 1
      } else if line.hasPrefix("-") {
        add(.del, old, nil, String(line.dropFirst()))
        old += 1
      } else if line.hasPrefix(" ") {
        add(.context, old, new, String(line.dropFirst()))
        old += 1
        new += 1
      }
    }
    return rows
  }
}
