import Foundation

struct Chat: Codable, Identifiable {
  var id: String
  var name: String
  var preview: String?
  var time: String?
  var icon: String?
  var unread: Int?
  var pinned: Bool?
  var position: Int?
  var previewTime: Double? = nil
  var title: String { name.isEmpty ? "会话 " + id : name }
}

struct Message: Codable, Identifiable {
  var id: String
  var chatId: String
  var sender: String
  var name: String
  var own: Bool
  var text: String
  var type: String
  var position: Int
  var time: Double?
  var role: String?
  var clock: String?
  var decoration: String?
  var anchor: String? = nil
  var replyTo: String? = nil
  var replyExcerpt: String? = nil
  var attachmentName: String? = nil
  var rich: RichPayload? = nil
  var title: String { name.isEmpty ? (own ? "我" : "用户 " + sender) : name }
  var body: String {
    if let rich = richContent {
      var pieces = [rich.title ?? ""]
      pieces += rich.blocks.map { block in
        block.kind == "image" ? "[图片]" : (block.prefix ?? "") + block.runs.map(\.text).joined()
      }
      let body = pieces.filter { !$0.isEmpty }.joined(separator: "\n")
      if !body.isEmpty { return body }
    }
    return text.isEmpty ? "[" + type + "]" : text
  }
  var preview: String {
    let summary = body.split(whereSeparator: { $0.isNewline }).joined(separator: " ")
    return (name.isEmpty ? "" : name + "：") + String(summary.prefix(160))
  }
  var timeLabel: String {
    if let clock { return clock }
    return Self.formattedTime(time)
  }
  static func formattedTime(_ time: Double?) -> String {
    guard let time else { return "" }
    let date = Date(timeIntervalSince1970: time / 1000)
    let hourMinute = Self.clockFormatter.string(from: date)
    if Calendar.autoupdatingCurrent.isDateInToday(date) { return hourMinute }
    return date.formatted(.dateTime.month(.abbreviated).day()) + ", " + hourMinute
  }
  private static let clockFormatter: DateFormatter = {
    let formatter = DateFormatter()
    formatter.locale = Locale(identifier: "en_US_POSIX")
    formatter.timeZone = .autoupdatingCurrent
    formatter.dateFormat = "HH:mm"
    return formatter
  }()
  static func merge(_ existing: [Self], _ incoming: [Self]) -> [Self] {
    var items = Dictionary(uniqueKeysWithValues: existing.map { ($0.id, $0) })
    for var m in incoming {
      if let prior = items[m.id] {
        if m.name.isEmpty { m.name = prior.name }
        if m.time == nil { m.time = prior.time }
        if m.position == 0 { m.position = prior.position }
        m.anchor = m.anchor ?? prior.anchor
        m.replyTo = m.replyTo ?? prior.replyTo
        m.replyExcerpt = m.replyExcerpt ?? prior.replyExcerpt
        m.attachmentName = m.attachmentName ?? prior.attachmentName
        m.rich = m.rich ?? prior.rich
      }
      items[m.id] = m
    }
    return items.values.sorted {
      ($0.position, $0.time ?? 0, $0.id) < ($1.position, $1.time ?? 0, $1.id)
    }
  }
}

struct Identity: Codable, Identifiable {
  let label: String
  let icon: String
  var id: String { icon }
}
struct DemoData: Decodable {
  let chats: [Chat]
  let messages: [Message]
  let identities: [Identity]
  static func load() throws -> Self {
    try JSONDecoder().decode(
      Self.self, from: Data(contentsOf: Assets.root.appendingPathComponent("demo.json")))
  }
}

enum Assets {
  static let source = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
    .deletingLastPathComponent()
  static var root: URL {
    if let url = Bundle.main.resourceURL,
      FileManager.default.fileExists(atPath: url.appendingPathComponent("demo.json").path)
    {
      return url
    }
    return source.appendingPathComponent("Resources")
  }
  static func file(_ name: String, ext: String = "png") -> URL {
    root.appendingPathComponent("assets").appendingPathComponent(name).appendingPathExtension(ext)
  }
}
