import Foundation

/// Incremental parser for `text/event-stream`, fed one byte at a time.
/// Follows the WHATWG dispatch rules: an event is emitted at a blank line once it has at least one `data` line.
public struct SSEParser {
  public struct Event: Equatable, Sendable {
    public let id: String?
    public let name: String?
    public let data: String
  }

  public enum Failure: Error, Equatable { case frameTooLarge }

  private let maxFrameBytes: Int?
  private var line: [UInt8] = []
  private var frameBytes = 0
  private var id: String?
  private var name: String?
  private var dataLines: [String] = []

  public init(maxFrameBytes: Int? = nil) {
    self.maxFrameBytes = maxFrameBytes
  }

  public mutating func consume(_ byte: UInt8) throws -> Event? {
    frameBytes += 1
    if let maxFrameBytes, frameBytes > maxFrameBytes { throw Failure.frameTooLarge }
    guard byte == 0x0A else {
      line.append(byte)
      return nil
    }
    if line.last == 0x0D { line.removeLast() }
    defer { line.removeAll(keepingCapacity: true) }
    if line.isEmpty { return dispatch() }
    let text = String(decoding: line, as: UTF8.self)
    if text.hasPrefix(":") { return nil }
    let field: Substring
    var value: Substring
    if let colon = text.firstIndex(of: ":") {
      field = text[..<colon]
      value = text[text.index(after: colon)...]
      if value.hasPrefix(" ") { value = value.dropFirst() }
    } else {
      field = text[...]
      value = ""
    }
    switch field {
    case "event": name = String(value)
    case "id": id = String(value)
    case "data": dataLines.append(String(value))
    default: break
    }
    return nil
  }

  /// Flushes a final event when the stream ends without a trailing blank line.
  public mutating func finish() -> Event? {
    if !line.isEmpty { _ = try? consume(0x0A) }
    return dispatch()
  }

  private mutating func dispatch() -> Event? {
    defer {
      frameBytes = 0
      name = nil
      dataLines.removeAll(keepingCapacity: true)
    }
    guard !dataLines.isEmpty else { return nil }
    return Event(id: id, name: name, data: dataLines.joined(separator: "\n"))
  }
}
