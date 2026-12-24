import Foundation

/// The single HTTP and SSE transport to the local Core.
/// Loopback-only, no proxies, cookies, caches or redirects; authenticates with the owner token.
public final class CoreClient: @unchecked Sendable {
  public let baseURL: URL
  public let token: String
  private let session: URLSession

  public var sessionConfiguration: URLSessionConfiguration { session.configuration }

  public init(baseURL: URL, token: String, configuration: URLSessionConfiguration = .ephemeral) throws {
    guard let origin = Self.loopbackOrigin(baseURL) else { throw CoreError.invalidOrigin }
    guard Self.isValidToken(token) else { throw CoreError.missingToken }
    self.baseURL = origin
    self.token = token
    session = URLSession(configuration: Self.sanitized(configuration), delegate: RedirectBlocker(), delegateQueue: nil)
  }

  deinit { session.invalidateAndCancel() }

  /// The URL with `localhost` pinned to 127.0.0.1, or nil when it is not a bare loopback origin.
  public static func loopbackOrigin(_ input: URL?) -> URL? {
    guard let input,
          var url = URLComponents(url: input, resolvingAgainstBaseURL: false),
          ["http", "https"].contains(url.scheme?.lowercased() ?? ""),
          ["127.0.0.1", "[::1]", "::1", "localhost"].contains(url.host?.lowercased() ?? ""),
          url.user == nil, url.password == nil, url.query == nil, url.fragment == nil,
          url.path.isEmpty || url.path == "/",
          url.port.map({ (1...65535).contains($0) }) ?? true
    else { return nil }
    if url.host?.lowercased() == "localhost" { url.host = "127.0.0.1" }
    return url.url
  }

  public static func isValidToken(_ token: String) -> Bool {
    !token.isEmpty && token.unicodeScalars.allSatisfy { $0.value > 32 && $0.value < 127 }
  }

  static func sanitized(_ base: URLSessionConfiguration) -> URLSessionConfiguration {
    let configuration = (base.copy() as? URLSessionConfiguration) ?? .ephemeral
    configuration.httpShouldSetCookies = false
    configuration.httpCookieStorage = nil
    configuration.urlCredentialStorage = nil
    configuration.urlCache = nil
    configuration.connectionProxyDictionary = [:]
    configuration.timeoutIntervalForRequest = 15
    return configuration
  }

  // MARK: - JSON

  /// With `serverMessages`, refusals that carry an `ApiError` body throw `CoreError.server` instead of `badStatus`.
  public func send<R>(_ request: CoreRequest<R>, timeout: TimeInterval? = nil, serverMessages: Bool = false) async throws -> R {
    try await decode(request, as: R.self, timeout: timeout, serverMessages: serverMessages)
  }

  /// Decodes the response body as `type`, for callers that keep their own view models.
  public func decode<T: Decodable>(
    _ request: some CoreEndpoint, as type: T.Type, timeout: TimeInterval? = nil, serverMessages: Bool = false
  ) async throws -> T {
    let (data, _) = try await data(request, timeout: timeout, serverMessages: serverMessages)
    do { return try CoreJSON.decode(type, from: data) } catch { throw CoreError.badResponse }
  }

  public func data(
    _ request: some CoreEndpoint, timeout: TimeInterval? = nil, serverMessages: Bool = false
  ) async throws -> (Data, HTTPURLResponse) {
    var urlRequest = try makeRequest(request, accept: "application/json")
    if let timeout { urlRequest.timeoutInterval = timeout }
    let data: Data
    let response: URLResponse
    do { (data, response) = try await session.data(for: urlRequest) } catch { throw CoreError.unavailable }
    let http = try Self.validate(response, body: data, serverMessages: serverMessages)
    return (data, http)
  }

  // MARK: - Server-sent events

  public func events<E>(
    _ request: CoreStreamRequest<E>, lastEventID: String? = nil, timeout: TimeInterval = 90, maxFrameBytes: Int? = nil
  ) async throws -> AsyncThrowingStream<CoreEventEnvelope<E>, Error> {
    let frames = try await rawEvents(request, lastEventID: lastEventID, timeout: timeout, maxFrameBytes: maxFrameBytes)
    return AsyncThrowingStream { continuation in
      let task = Task {
        do {
          for try await frame in frames {
            let event = try E.decode(name: frame.name ?? "message", data: Data(frame.data.utf8))
            continuation.yield(CoreEventEnvelope(id: frame.id, event: event))
          }
          continuation.finish()
        } catch {
          continuation.finish(throwing: error)
        }
      }
      continuation.onTermination = { _ in task.cancel() }
    }
  }

  /// Undecoded frames of an event stream.
  public func rawEvents(
    _ request: some CoreEndpoint, lastEventID: String? = nil, timeout: TimeInterval = 90, maxFrameBytes: Int? = nil
  ) async throws -> AsyncThrowingStream<SSEParser.Event, Error> {
    var urlRequest = try makeRequest(request, accept: "text/event-stream")
    urlRequest.timeoutInterval = timeout
    if let lastEventID, !lastEventID.isEmpty { urlRequest.setValue(lastEventID, forHTTPHeaderField: "Last-Event-ID") }
    let (bytes, http) = try await openBytes(urlRequest)
    guard http.mimeType == "text/event-stream" else {
      bytes.task.cancel()
      throw CoreError.badResponse
    }
    return Self.parse(bytes, maxFrameBytes: maxFrameBytes)
  }

  public enum StreamOrJSON {
    case events(AsyncThrowingStream<SSEParser.Event, Error>)
    case json(Data)
  }

  /// For routes that answer with either an event stream or a JSON body.
  public func eventsOrJSON(_ request: some CoreEndpoint, timeout: TimeInterval = 60) async throws -> StreamOrJSON {
    var urlRequest = try makeRequest(request, accept: "text/event-stream, application/json")
    urlRequest.timeoutInterval = timeout
    let (bytes, http) = try await openBytes(urlRequest)
    guard http.mimeType == "text/event-stream" else {
      var body = Data()
      for try await byte in bytes { body.append(byte) }
      return .json(body)
    }
    return .events(Self.parse(bytes, maxFrameBytes: nil))
  }

  private func openBytes(_ request: URLRequest) async throws -> (URLSession.AsyncBytes, HTTPURLResponse) {
    let bytes: URLSession.AsyncBytes
    let response: URLResponse
    do { (bytes, response) = try await session.bytes(for: request) } catch { throw CoreError.unavailable }
    do {
      return (bytes, try Self.validate(response, body: nil, serverMessages: false))
    } catch {
      bytes.task.cancel()
      throw error
    }
  }

  private static func parse(_ bytes: URLSession.AsyncBytes, maxFrameBytes: Int?) -> AsyncThrowingStream<SSEParser.Event, Error> {
    AsyncThrowingStream { continuation in
      let task = Task {
        var parser = SSEParser(maxFrameBytes: maxFrameBytes)
        do {
          for try await byte in bytes {
            try Task.checkCancellation()
            if let event = try parser.consume(byte) { continuation.yield(event) }
          }
          if let event = parser.finish() { continuation.yield(event) }
          continuation.finish()
        } catch SSEParser.Failure.frameTooLarge {
          continuation.finish(throwing: CoreError.badResponse)
        } catch {
          continuation.finish(throwing: error)
        }
      }
      continuation.onTermination = { _ in
        task.cancel()
        bytes.task.cancel()
      }
    }
  }

  // MARK: - Requests

  private func makeRequest(_ endpoint: some CoreEndpoint, accept: String) throws -> URLRequest {
    guard var components = URLComponents(url: baseURL, resolvingAgainstBaseURL: false) else { throw CoreError.invalidOrigin }
    let unreserved = CharacterSet(charactersIn: "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-._~")
    var encoded: [String] = []
    for segment in endpoint.path {
      guard !segment.isEmpty, segment != ".", segment != "..",
            let part = segment.addingPercentEncoding(withAllowedCharacters: unreserved) else { throw CoreError.badResponse }
      encoded.append(part)
    }
    components.percentEncodedPath = "/" + encoded.joined(separator: "/")
    if !endpoint.query.isEmpty {
      components.queryItems = endpoint.query
      components.percentEncodedQuery = components.percentEncodedQuery?.replacingOccurrences(of: "+", with: "%2B")
    }
    guard let url = components.url else { throw CoreError.badResponse }
    var request = URLRequest(url: url)
    request.httpMethod = endpoint.method.rawValue
    request.setValue(token, forHTTPHeaderField: "X-MEC-Token")
    request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
    request.setValue(accept, forHTTPHeaderField: "Accept")
    if let body = endpoint.body {
      request.httpBody = try body.encoded()
      request.setValue("application/json", forHTTPHeaderField: "Content-Type")
    }
    return request
  }

  private static func validate(_ response: URLResponse, body: Data?, serverMessages: Bool) throws -> HTTPURLResponse {
    guard let http = response as? HTTPURLResponse else { throw CoreError.badResponse }
    switch http.statusCode {
    case 200...299:
      return http
    case 401, 403:
      if let body, let detail = try? CoreJSON.decode(ApiError.self, from: body),
         ["chat_access_required", "account_access_changed"].contains(detail.error) {
        let scope = detail.scope.flatMap { $0.range(of: "^im:[a-z_.:]{1,100}$", options: .regularExpression) != nil ? $0 : nil }
        throw CoreError.chatAccess(scope)
      }
      throw CoreError.forbidden
    case 404:
      throw CoreError.missing
    default:
      if serverMessages, let body, let detail = try? CoreJSON.decode(ApiError.self, from: body), !detail.error.isEmpty {
        if detail.code == "publisher_changed", let change = try? CoreJSON.decode(CorePublisherChange.self, from: body) {
          throw CoreError.publisherChanged(change)
        }
        throw CoreError.server(status: http.statusCode, message: detail.error, code: detail.code)
      }
      throw CoreError.badStatus(http.statusCode)
    }
  }
}

private final class RedirectBlocker: NSObject, URLSessionTaskDelegate {
  func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                  newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
    completionHandler(nil)
  }
}
