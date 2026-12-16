import AppKit
import Foundation

struct DesktopVersion: Comparable {
  private let core: [Int]
  private let prerelease: [String]

  init?(_ raw: String) {
    guard !raw.isEmpty, raw.utf8.count <= 128 else { return nil }
    let allowed = CharacterSet(charactersIn: "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-")
    func identifiers(_ value: Substring) -> [String]? {
      let parts = value.split(separator: ".", omittingEmptySubsequences: false)
      guard parts.allSatisfy({ !$0.isEmpty && $0.unicodeScalars.allSatisfy(allowed.contains) }) else { return nil }
      return parts.map(String.init)
    }
    let build = raw.split(separator: "+", maxSplits: 1, omittingEmptySubsequences: false)
    if build.count == 2 && identifiers(build[1]) == nil { return nil }
    let release = build[0].split(separator: "-", maxSplits: 1, omittingEmptySubsequences: false)
    let fields = release[0].split(separator: ".", omittingEmptySubsequences: false)
    let digits = CharacterSet(charactersIn: "0123456789")
    guard fields.count == 3, fields.allSatisfy({
      !$0.isEmpty && ($0 == "0" || $0.first != "0") && $0.unicodeScalars.allSatisfy(digits.contains)
    }) else { return nil }
    let integers = fields.compactMap { Int($0) }
    guard integers.count == 3 else { return nil }
    core = integers
    if release.count == 2 {
      guard let parts = identifiers(release[1]),
        parts.allSatisfy({ !($0.count > 1 && $0.first == "0" && $0.allSatisfy(\.isNumber)) })
      else { return nil }
      prerelease = parts
    } else { prerelease = [] }
  }

  static func < (lhs: Self, rhs: Self) -> Bool {
    if lhs.core != rhs.core { return lhs.core.lexicographicallyPrecedes(rhs.core) }
    if lhs.prerelease.isEmpty || rhs.prerelease.isEmpty { return !lhs.prerelease.isEmpty && rhs.prerelease.isEmpty }
    for (a, b) in zip(lhs.prerelease, rhs.prerelease) where a != b {
      let numericA = a.allSatisfy(\.isNumber), numericB = b.allSatisfy(\.isNumber)
      if numericA != numericB { return numericA }
      if numericA && a.count != b.count { return a.count < b.count }
      return a < b
    }
    return lhs.prerelease.count < rhs.prerelease.count
  }
}

struct DesktopRelease: Equatable {
  static let product = "local.supamec.mac.inbox"
  let version: String
  let notes: String
  let download: URL

  enum Issue: Error {
    case source, transport, tooLarge, format, product, version, download
    func message(_ t: (String, String) -> String) -> String {
      switch self {
      case .source: return t("请输入有效的 HTTPS 更新源地址。", "Enter a valid HTTPS feed URL.")
      case .transport: return t("更新源请求失败，请检查地址与网络。", "The feed could not be reached. Check the address and connection.")
      case .tooLarge: return t("更新说明文件超过 256 KB。", "The release manifest exceeds 256 KB.")
      case .format: return t("更新源需要包含 product、version、releaseNotes 和 downloadURL 的 JSON。", "The feed must be JSON with product, version, releaseNotes and downloadURL fields.")
      case .product: return t("该更新源不属于 SupaMec Lark。", "This feed is for a different application.")
      case .version: return t("版本号应采用 1.2.3 或 1.2.3-beta.1 格式。", "Use a version such as 1.2.3 or 1.2.3-beta.1.")
      case .download: return t("下载地址必须与更新源同源且使用 HTTPS。", "The download must use HTTPS on the same origin as the feed.")
      }
    }
  }
  static func secureURL(_ value: String) -> URL? {
    guard let c = URLComponents(string: value), c.scheme?.lowercased() == "https",
      let host = c.host, !host.isEmpty, c.user == nil, c.password == nil, c.fragment == nil else { return nil }
    return c.url
  }
  static func sameOrigin(_ lhs: URL, _ rhs: URL) -> Bool {
    guard secureURL(lhs.absoluteString) != nil, secureURL(rhs.absoluteString) != nil else { return false }
    return lhs.host?.lowercased() == rhs.host?.lowercased() && (lhs.port ?? 443) == (rhs.port ?? 443)
  }
  static let byteLimit = 256 * 1024
  static func parse(_ data: Data, source: URL, installed: String) throws -> DesktopRelease? {
    guard data.count <= byteLimit else { throw Issue.tooLarge }
    struct Manifest: Decodable { let product: String; let version: String; let releaseNotes: String; let downloadURL: String }
    guard let m = try? JSONDecoder().decode(Manifest.self, from: data) else { throw Issue.format }
    guard m.product == product else { throw Issue.product }
    guard let found = DesktopVersion(m.version), let current = DesktopVersion(installed) else { throw Issue.version }
    guard let download = secureURL(m.downloadURL), sameOrigin(source, download) else { throw Issue.download }
    return found > current ? DesktopRelease(version: m.version, notes: m.releaseNotes, download: download) : nil
  }
  static func check(source: URL, installed: String) async throws -> DesktopRelease? {
    guard secureURL(source.absoluteString) != nil else { throw Issue.source }
    let config = URLSessionConfiguration.ephemeral
    config.httpCookieStorage = nil
    config.urlCredentialStorage = nil
    config.timeoutIntervalForRequest = 12
    config.timeoutIntervalForResource = 25
    let session = URLSession(configuration: config)
    defer { session.invalidateAndCancel() }
    var request = URLRequest(url: source)
    request.setValue("application/json", forHTTPHeaderField: "Accept")
    let (bytes, response) = try await session.bytes(for: request, delegate: FeedRedirect(source))
    guard let http = response as? HTTPURLResponse, http.statusCode == 200,
      let final = http.url, sameOrigin(source, final) else { throw Issue.transport }
    guard http.expectedContentLength <= Int64(byteLimit) else { throw Issue.tooLarge }
    var data = Data()
    for try await byte in bytes {
      guard data.count < byteLimit else { throw Issue.tooLarge }
      data.append(byte)
    }
    return try parse(data, source: source, installed: installed)
  }
}

private final class FeedRedirect: NSObject, URLSessionTaskDelegate {
  let origin: URL
  init(_ origin: URL) { self.origin = origin }
  func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
    newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
    completionHandler(request.url.map { DesktopRelease.sameOrigin(origin, $0) } == true ? request : nil)
  }
}
