import Foundation

/// Namespace for the generated request factories, one per operation in `core/api/openapi.json`.
public enum CoreAPI {}

public enum CoreHTTPMethod: String, Sendable {
  case get = "GET", post = "POST", put = "PUT", patch = "PATCH", delete = "DELETE"
}

/// The request line and body of a Core call.
public protocol CoreEndpoint: Sendable {
  var method: CoreHTTPMethod { get }
  var path: [String] { get }
  var query: [URLQueryItem] { get }
  var body: CoreBody? { get }
}

public enum CoreBody: @unchecked Sendable {
  case value(any Encodable)
  /// An already encoded JSON document.
  case json(Data)

  func encoded() throws -> Data {
    switch self {
    case .value(let value): return try CoreJSON.encode(value)
    case .json(let data): return data
    }
  }
}

/// A typed Core API call. Build it with a `CoreAPI` factory and send it with `CoreClient`.
public struct CoreRequest<Response: Decodable>: CoreEndpoint {
  public var method: CoreHTTPMethod
  public var path: [String]
  public var query: [URLQueryItem]
  public var body: CoreBody?

  public init(method: CoreHTTPMethod, path: [String], query: [URLQueryItem] = [], body: (any Encodable)? = nil) {
    self.init(method: method, path: path, query: query, json: nil)
    self.body = body.map(CoreBody.value)
  }

  public init(method: CoreHTTPMethod, path: [String], query: [URLQueryItem] = [], json: Data?) {
    self.method = method
    self.path = path
    self.query = query
    self.body = json.map(CoreBody.json)
  }
}

/// A Core server-sent event stream whose events decode into `Event`.
public struct CoreStreamRequest<Event: CoreServerEvent>: CoreEndpoint {
  public var method: CoreHTTPMethod
  public var path: [String]
  public var query: [URLQueryItem]
  public var body: CoreBody?

  public init(method: CoreHTTPMethod, path: [String], query: [URLQueryItem] = [], body: (any Encodable)? = nil) {
    self.method = method
    self.path = path
    self.query = query
    self.body = body.map(CoreBody.value)
  }
}

/// A generated event union. `name` is the SSE `event:` field and `data` its JSON payload.
public protocol CoreServerEvent: Sendable {
  static func decode(name: String, data: Data) throws -> Self
}

public struct CoreEventEnvelope<Event: Sendable>: Sendable {
  public let id: String?
  public let event: Event
}

/// A value that can appear in a query string.
public protocol CoreQueryValue {
  var queryValue: String { get }
}

extension String: CoreQueryValue { public var queryValue: String { self } }
extension Int: CoreQueryValue { public var queryValue: String { String(self) } }
extension Double: CoreQueryValue { public var queryValue: String { String(self) } }
extension Bool: CoreQueryValue { public var queryValue: String { self ? "true" : "false" } }

extension CoreAPI {
  /// Query items for the given pairs, skipping absent values.
  public static func query(_ pairs: KeyValuePairs<String, (any CoreQueryValue)?>) -> [URLQueryItem] {
    pairs.compactMap { name, value in value.map { URLQueryItem(name: name, value: $0.queryValue) } }
  }
}

public enum CoreJSON {
  public static func decode<T: Decodable>(_ type: T.Type, from data: Data) throws -> T {
    try JSONDecoder().decode(type, from: data)
  }

  public static func encode(_ value: any Encodable) throws -> Data {
    try JSONEncoder().encode(value)
  }
}
