import Foundation

public enum SupaMecClientResources {
  static let bundle: Bundle = {
    if let url = Bundle.main.url(forResource: "SupaMecMac_SupaMecClient", withExtension: "bundle"),
       let bundle = Bundle(url: url) { return bundle }
    return Bundle.module
  }()

  public static var figtreeFontURL: URL? {
    SupaMecClientResources.bundle.url(forResource: "figtree", withExtension: "ttf")
  }
}

/// Shared pure-HTTP/SSE transport for all 6 SupaMecClient domain stores.
/// Enforces loopback-only endpoints, proxy stripping, path segment sanitization,
/// and dual-header token authentication (`X-MEC-Token` + `Bearer`).
@MainActor
public final class CoreApiTransport {
  public private(set) var coreBaseURL: URL?
  public private(set) var bearerToken: String?
  public private(set) var apiSession: URLSession
  // Bind pending confirmations to the Core connection that supplied their details.
  private(set) var configurationID = UUID()
  public var onAudit: ((String) -> Void)?

  public init(
    coreBaseURL: URL? = nil,
    bearerToken: String? = nil,
    urlSessionConfiguration: URLSessionConfiguration = .ephemeral
  ) {
    self.apiSession = URLSession(
      configuration: Self.sanitizedSessionConfiguration(urlSessionConfiguration),
      delegate: LocalCoreDelegate(),
      delegateQueue: nil
    )
    configure(baseURL: coreBaseURL, bearerToken: bearerToken, urlSessionConfiguration: nil)
  }

  public var isCoreAPIConfigured: Bool {
    coreBaseURL != nil && bearerToken != nil
  }

  public func configure(
    baseURL: URL?,
    bearerToken: String?,
    urlSessionConfiguration: URLSessionConfiguration? = nil
  ) {
    let previousURL = coreBaseURL
    let previousToken = self.bearerToken
    defer {
      if previousURL != coreBaseURL || previousToken != self.bearerToken || urlSessionConfiguration != nil {
        configurationID = UUID()
      }
    }
    if let urlSessionConfiguration {
      apiSession.invalidateAndCancel()
      apiSession = URLSession(
        configuration: Self.sanitizedSessionConfiguration(urlSessionConfiguration),
        delegate: LocalCoreDelegate(),
        delegateQueue: nil
      )
    }
    if let baseURL {
      if let valid = Self.validatedLoopbackURL(baseURL) {
        self.coreBaseURL = valid
      } else {
        self.coreBaseURL = nil
        onAudit?("已拒绝非回环 Core API 地址：\(baseURL.absoluteString)")
      }
    } else {
      self.coreBaseURL = nil
    }
    if let token = bearerToken?.trimmingCharacters(in: .whitespacesAndNewlines),
       !token.isEmpty,
       token.unicodeScalars.allSatisfy({ $0.value > 32 && $0.value < 127 }) {
      self.bearerToken = token
    } else {
      self.bearerToken = nil
    }
  }

  public func makeClient() -> CoreReadClient? {
    guard let base = Self.validatedLoopbackURL(coreBaseURL),
          let token = bearerToken, !token.isEmpty else {
      return nil
    }
    return try? CoreReadClient(
      baseURL: base,
      token: token,
      configuration: apiSession.configuration
    )
  }

  public func performCoreRequest(
    method: String,
    segments: [String],
    query: [URLQueryItem] = [],
    jsonBody: [String: Any]? = nil
  ) async throws -> Data {
    guard let base = Self.validatedLoopbackURL(coreBaseURL),
          let token = bearerToken, !token.isEmpty else {
      throw CoreReadError.missingToken
    }
    guard var comps = URLComponents(url: base, resolvingAgainstBaseURL: false) else {
      throw CoreReadError.invalidOrigin
    }
    let unreserved = CharacterSet(charactersIn: "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-._~")
    var encoded: [String] = []
    for seg in segments {
      guard !seg.isEmpty, seg != ".", seg != "..",
            let part = seg.addingPercentEncoding(withAllowedCharacters: unreserved) else {
        throw CoreReadError.badResponse
      }
      encoded.append(part)
    }
    comps.percentEncodedPath = "/" + encoded.joined(separator: "/")
    if !query.isEmpty {
      comps.queryItems = query
    }
    guard let url = comps.url else { throw CoreReadError.badResponse }

    var req = URLRequest(url: url)
    req.httpMethod = method
    req.setValue(token, forHTTPHeaderField: "X-MEC-Token")
    req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
    req.setValue("application/json", forHTTPHeaderField: "Accept")
    if let jsonBody {
      req.httpBody = try JSONSerialization.data(withJSONObject: jsonBody)
      req.setValue("application/json", forHTTPHeaderField: "Content-Type")
    }

    let data: Data
    let response: URLResponse
    do {
      (data, response) = try await apiSession.data(for: req)
    } catch {
      throw CoreReadError.unavailable
    }
    guard let http = response as? HTTPURLResponse else {
      throw CoreReadError.badResponse
    }
    switch http.statusCode {
    case 200...299:
      return data
    case 401, 403:
      throw CoreReadError.forbidden
    case 404:
      throw CoreReadError.missing
    default:
      throw CoreReadError.badStatus(http.statusCode)
    }
  }

  public static func sanitizedSessionConfiguration(_ base: URLSessionConfiguration) -> URLSessionConfiguration {
    let cfg = (base.copy() as? URLSessionConfiguration) ?? .ephemeral
    cfg.httpShouldSetCookies = false
    cfg.httpCookieStorage = nil
    cfg.urlCredentialStorage = nil
    cfg.urlCache = nil
    cfg.connectionProxyDictionary = [:]
    cfg.timeoutIntervalForRequest = 15
    return cfg
  }

  public static func validatedLoopbackURL(_ input: URL?) -> URL? {
    guard let input,
          var comps = URLComponents(url: input, resolvingAgainstBaseURL: false),
          ["http", "https"].contains(comps.scheme?.lowercased() ?? ""),
          ["127.0.0.1", "[::1]", "::1", "localhost"].contains(comps.host?.lowercased() ?? ""),
          comps.user == nil, comps.password == nil, comps.query == nil, comps.fragment == nil,
          comps.path.isEmpty || comps.path == "/",
          comps.port.map({ (1...65535).contains($0) }) ?? true else {
      return nil
    }
    if comps.host?.lowercased() == "localhost" { comps.host = "127.0.0.1" }
    return comps.url
  }
}
