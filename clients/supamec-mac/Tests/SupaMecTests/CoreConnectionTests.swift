import Foundation
import Testing
@testable import SupaMecClient
import SupaMecAPI

/// A Core whose answer sends the client to another host.
private final class RedirectingCore: URLProtocol, @unchecked Sendable {
  private static let lock = NSLock()
  private static var hosts: [String] = []
  static var asked: [String] { lock.withLock { hosts } }
  override class func canInit(with request: URLRequest) -> Bool { true }
  override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
  override func stopLoading() {}
  override func startLoading() {
    let url = request.url!
    Self.lock.withLock { Self.hosts.append(url.host ?? "") }
    let elsewhere = URL(string: "https://offbox.invalid:21409/new-location")!
    let away = url.host == "127.0.0.1"
    let response = HTTPURLResponse(url: url, statusCode: away ? 307 : 200, httpVersion: "HTTP/1.1",
                                   headerFields: away ? ["Location": elsewhere.absoluteString] : [:])!
    if away { client?.urlProtocol(self, wasRedirectedTo: URLRequest(url: elsewhere), redirectResponse: response) }
    client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
    client?.urlProtocolDidFinishLoading(self)
  }
}

@Test func coreLaunchIsLoopbackOnlyAndTokenComesFromCaller() throws {
  for bad in ["https://example.invalid", "http://127.0.0.1.e.invalid", "http://name@127.0.0.1",
              "file:///tmp", "http://127.0.0.1/api", "http://127.0.0.1?token=x", "http://[::2]", "http://127.0.0.1:0"] {
    #expect(ReadOnlyLaunchMode(arguments: ["--core", bad]) == nil)
  }
  #expect(ReadOnlyLaunchMode(arguments: ["--core", "http://localhost:8100"]) == .core(URL(string: "http://127.0.0.1:8100")!))
  #expect(ReadOnlyLaunchMode(arguments: ["--core", "http://[::1]:8100"]) != nil)
  #expect(ReadOnlyLaunchMode(arguments: ["--core", "http://127.0.0.1", "secret"]) == nil)
  #expect(throws: CoreError.missingToken) { try CoreClient(baseURL: URL(string: "http://127.0.0.1")!, token: "") }
  #expect(throws: CoreError.missingToken) { try CoreClient(baseURL: URL(string: "http://127.0.0.1")!, token: "line\nvalue") }
}

@Test func redirectCannotLeaveTheLoopbackOrigin() async throws {
  let configuration = URLSessionConfiguration.ephemeral
  configuration.protocolClasses = [RedirectingCore.self]
  let core = try CoreClient(baseURL: URL(string: "http://127.0.0.1:21409")!, token: "synthetic", configuration: configuration)
  await #expect(throws: CoreError.badStatus(307)) { _ = try await core.requestData(["api", "notifications"]) }
  #expect(RedirectingCore.asked == ["127.0.0.1"])
}
