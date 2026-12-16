import Foundation
import SupaMecAPI

/// The Core connection shared by the domain stores. The launcher may hand over a new origin or token at any time.
@MainActor
public final class CoreConnection {
  public private(set) var client: CoreClient?
  /// Changes with the origin, token or session, so pending confirmations stay bound to the Core that supplied them.
  private(set) var configurationID = UUID()
  public var onAudit: ((String) -> Void)?
  private var sessionConfiguration: URLSessionConfiguration

  public init(coreBaseURL: URL? = nil, bearerToken: String? = nil, urlSessionConfiguration: URLSessionConfiguration = .ephemeral) {
    sessionConfiguration = urlSessionConfiguration
    configure(baseURL: coreBaseURL, bearerToken: bearerToken)
  }

  public var isCoreAPIConfigured: Bool { client != nil }

  public func configure(baseURL: URL?, bearerToken: String?, urlSessionConfiguration: URLSessionConfiguration? = nil) {
    if let urlSessionConfiguration { sessionConfiguration = urlSessionConfiguration }
    if let baseURL, CoreClient.loopbackOrigin(baseURL) == nil {
      onAudit?("已拒绝非回环 Core API 地址：\(baseURL.absoluteString)")
    }
    let token = bearerToken?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    let next = baseURL.flatMap { try? CoreClient(baseURL: $0, token: token, configuration: sessionConfiguration) }
    if next?.baseURL != client?.baseURL || next?.token != client?.token || urlSessionConfiguration != nil {
      configurationID = UUID()
    }
    client = next
  }

  public func performCoreRequest(
    method: String,
    segments: [String],
    query: [URLQueryItem] = [],
    jsonBody: [String: Any]? = nil
  ) async throws -> Data {
    guard let client else { throw CoreError.missingToken }
    let body = try jsonBody.map { try JSONSerialization.data(withJSONObject: $0) }
    return try await client.requestData(segments, query: query, method: method, body: body).0
  }
}
