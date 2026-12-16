import Foundation

/// A string enum from the contract. Values the client does not know decode as `undocumented`,
/// so the server can add values without breaking older clients.
public protocol CoreStringEnum: Codable, Hashable, Sendable, CoreQueryValue {
  static var wireValues: [(Self, String)] { get }
  static func undocumented(_ rawValue: String) -> Self
  var undocumentedValue: String? { get }
}

extension CoreStringEnum {
  public init(rawValue: String) {
    self = Self.wireValues.first { $0.1 == rawValue }?.0 ?? Self.undocumented(rawValue)
  }

  public var rawValue: String {
    undocumentedValue ?? Self.wireValues.first { $0.0 == self }?.1 ?? ""
  }

  public var queryValue: String { rawValue }

  public init(from decoder: Decoder) throws {
    self.init(rawValue: try decoder.singleValueContainer().decode(String.self))
  }

  public func encode(to encoder: Encoder) throws {
    var container = encoder.singleValueContainer()
    try container.encode(rawValue)
  }
}

/// A coding key built from a wire name, used to read union discriminators.
public struct CoreCodingKey: CodingKey {
  public let stringValue: String
  public var intValue: Int? { nil }
  public init(_ name: String) { stringValue = name }
  public init?(stringValue: String) { self.stringValue = stringValue }
  public init?(intValue: Int) { nil }
}

extension Decoder {
  /// The string value of `key` in the current object, if any.
  public func discriminator(_ key: String) -> String? {
    try? container(keyedBy: CoreCodingKey.self).decode(String.self, forKey: CoreCodingKey(key))
  }
}

extension CoreJSON {
  /// Decodes an event payload; an empty `data:` line reads as JSON null.
  public static func decodeEvent<T: Decodable>(_ type: T.Type, from data: Data) throws -> T {
    try decode(type, from: data.isEmpty ? Data("null".utf8) : data)
  }
}
