import Foundation

struct AccountStatus: Decodable {
  let userId: String?
  let signedIn: Bool
  let loginPending: Bool
  let loginFailed: Bool
  let feed: String
}
struct HistoryPage: Decodable {
  let messages: [Message]
  let remote: Bool
  let anchored: Bool?
  let remoteFirst: Int?
  let remoteLast: Int?
}
struct BackendError: LocalizedError {
  let message: String
  var errorDescription: String? { message }
}
struct StreamEvent {
  let type: String
  let data: Data
}
private struct Signature: Decodable {
  let app: String
  let revision: Int?
  let version: Int
}

struct Backend {
  let base: URL
  let session: URLSession
  init(port: Int = 43177, configuration: URLSessionConfiguration = .ephemeral) {
    base = URL(string: "http://127.0.0.1:" + String(port))!
    let config = configuration
    config.timeoutIntervalForRequest = 45
    config.timeoutIntervalForResource = 7 * 24 * 3600
    config.httpCookieStorage = nil
    session = URLSession(configuration: config)
  }
  func request(_ path: String, query: [URLQueryItem] = [], post: Bool = false) -> URLRequest {
    var c = URLComponents(
      url: base.appendingPathComponent("api").appendingPathComponent(path),
      resolvingAgainstBaseURL: false)!
    if !query.isEmpty { c.queryItems = query }
    var r = URLRequest(url: c.url!)
    if post {
      r.httpMethod = "POST"
      r.setValue("1", forHTTPHeaderField: "X-SupaMec-Local")
    }
    return r
  }
  func data(_ req: URLRequest) async throws -> Data {
    let (d, r) = try await session.data(for: req)
    guard let http = r as? HTTPURLResponse, (200..<300).contains(http.statusCode) else {
      let detail = (try? JSONDecoder().decode([String: String].self, from: d))?["error"]
      throw BackendError(message: detail ?? "后端暂时不可用")
    }
    return d
  }
  func get<T: Decodable>(_ path: String, _ query: [URLQueryItem] = []) async throws -> T {
    try JSONDecoder().decode(T.self, from: await data(request(path, query: query)))
  }
  func isReady() async -> Bool {
    var r = request("app")
    r.timeoutInterval = 1
    guard let d = try? await data(r), let s = try? JSONDecoder().decode(Signature.self, from: d)
    else { return false }
    return s.app == "supamec-mac-inbox" && s.version == 1 && (s.revision ?? 0) >= 4
  }
  func status() async throws -> AccountStatus { try await get("status") }
  func login() async throws { _ = try await data(request("login", post: true)) }
  func qr() async throws -> Data { try await data(request("qr")) }
  func chats() async throws -> [Chat] { try await get("chats") }
  func groups(_ text: String) async throws -> [Chat] {
    try await get("groups", [.init(name: "q", value: text)])
  }
  func history(_ chat: String, start: Int? = nil) async throws -> HistoryPage {
    var items = [URLQueryItem(name: "chat", value: chat)]
    if let start { items.append(.init(name: "start", value: String(start))) }
    return try await get("messages", items)
  }
  func events(_ receive: @escaping (StreamEvent) async -> Void) async throws {
    var r = request("events")
    r.setValue("text/event-stream", forHTTPHeaderField: "Accept")
    let (bytes, response) = try await session.bytes(for: r)
    guard (response as? HTTPURLResponse)?.statusCode == 200 else {
      bytes.task.cancel()
      throw BackendError(message: "消息订阅中断")
    }
    try await withTaskCancellationHandler {
      var line = Data()
      var event = "message"
      var payload = [String]()
      for try await byte in bytes {
        try Task.checkCancellation()
        if byte != 10 {
          line.append(byte)
          continue
        }
        if line.last == 13 { line.removeLast() }
        let s = String(decoding: line, as: UTF8.self)
        line.removeAll(keepingCapacity: true)
        if s.isEmpty {
          if !payload.isEmpty {
            await receive(.init(type: event, data: Data(payload.joined(separator: "\n").utf8)))
          }
          event = "message"
          payload.removeAll(keepingCapacity: true)
        } else if s.hasPrefix("event:") {
          event = String(s.dropFirst(6)).trimmingCharacters(in: .whitespaces)
        } else if s.hasPrefix("data:") {
          let body = s.dropFirst(5)
          payload.append(String(body.first == " " ? body.dropFirst() : body))
        }
      }
    } onCancel: {
      bytes.task.cancel()
    }
  }
}

@MainActor
final class NodeService {
  private var child: Process?
  private let project: URL
  private let runtimeRoot: URL
  let api: Backend
  init() {
    let requested = ProcessInfo.processInfo.environment["PORT"].flatMap(Int.init) ?? 43177
    api = Backend(port: (1...65535).contains(requested) ? requested : 43177)
    let sibling = Bundle.main.bundleURL.deletingLastPathComponent()
    let source = Assets.source.deletingLastPathComponent()
    runtimeRoot =
      FileManager.default.fileExists(atPath: sibling.appendingPathComponent("options.mjs").path)
      ? sibling : source
    let packaged = Bundle.main.resourceURL?.appendingPathComponent("Service")
    let siblingEntry = sibling.appendingPathComponent("server.mjs")
    project = FileManager.default.fileExists(atPath:siblingEntry.path) ? sibling : (packaged ?? runtimeRoot)
  }
  func ensureReady() async throws {
    if await api.isReady() { return }
    if child?.isRunning != true {
      let candidates = [
        ProcessInfo.processInfo.environment["SUPAMEC_NODE"],
        Bundle.main.object(forInfoDictionaryKey: "SupaMecNodePath") as? String,
        "/opt/homebrew/bin/node", "/usr/local/bin/node",
      ].compactMap { $0 }
      guard let path = candidates.first(where: FileManager.default.isExecutableFile(atPath:)),
        FileManager.default.fileExists(atPath: project.appendingPathComponent("server.mjs").path)
      else {
        throw BackendError(message: "请在项目目录运行 npm start，再打开飞书连接。")
      }
      let p = Process()
      p.executableURL = URL(fileURLWithPath: path)
      p.arguments = [project.appendingPathComponent("server.mjs").path]
      p.currentDirectoryURL = project
      var env = ProcessInfo.processInfo.environment
      env["PORT"] = String(api.base.port!)
      if env["SUPAMEC_RUNTIME_ROOT"] == nil { env["SUPAMEC_RUNTIME_ROOT"] = runtimeRoot.path }
      p.environment = env
      p.standardOutput = FileHandle.nullDevice
      p.standardError = FileHandle.nullDevice
      try p.run()
      child = p
    }
    for _ in 0..<35 {
      if await api.isReady() { return }
      try await Task.sleep(nanoseconds: 150_000_000)
    }
    throw BackendError(message: "Node 服务未响应。请确认端口或在项目中运行 npm start。")
  }
  func stop() {
    if let child, child.isRunning { child.terminate() }
    child = nil
  }
}
