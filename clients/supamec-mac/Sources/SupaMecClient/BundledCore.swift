import Foundation
import SupaMecAPI

/// Runs the Core shipped inside SupaMec.app (`Contents/Resources/core-runtime`) when the app is
/// opened without a Core address. A Core already serving the same state directory is reused.
public final class BundledCore {
  public struct Layout: Equatable {
    public let node: URL
    public let entry: URL
    public let root: URL
  }

  public enum StartError: LocalizedError {
    case exited(status: Int32, detail: String, log: URL)
    case timedOut(log: URL)
    case missingToken(URL)

    public var errorDescription: String? {
      switch self {
      case .exited(let status, let detail, let log):
        return "SupaMec Core 启动失败（退出码 \(status)）：\(detail)\n日志：\(log.path)"
      case .timedOut(let log): return "SupaMec Core 未在规定时间内就绪。\n日志：\(log.path)"
      case .missingToken(let path): return "找不到 Core 访问令牌：\(path.path)"
      }
    }
  }

  public static let defaultPort = 8766

  public static func layout(in bundle: Bundle = .main) -> Layout? {
    guard let runtime = bundle.resourceURL?.appendingPathComponent("core-runtime", isDirectory: true) else { return nil }
    let node = runtime.appendingPathComponent("bin/node")
    let root = runtime.appendingPathComponent("app", isDirectory: true)
    let entry = root.appendingPathComponent("core/main.ts")
    guard FileManager.default.isExecutableFile(atPath: node.path),
          FileManager.default.fileExists(atPath: entry.path) else { return nil }
    return Layout(node: node, entry: entry, root: root)
  }

  /// Same default as Core and the CLI launcher, so every entry point shares one memory.
  public static func stateDirectory(environment: [String: String] = ProcessInfo.processInfo.environment,
                                    home: URL = FileManager.default.homeDirectoryForCurrentUser) -> URL {
    if let dir = environment["MEC_STATE_DIR"], !dir.isEmpty { return URL(fileURLWithPath: dir, isDirectory: true) }
    return home.appendingPathComponent(".mec", isDirectory: true)
  }

  /// Arguments for the Core process. Outbound writes stay off unless the owner turned them on.
  public static func arguments(entry: URL, stateDir: URL, port: Int, live: Bool) -> [String] {
    [entry.path, "--port", String(port), "--state-dir", stateDir.path, live ? "--live" : "--observe-only"]
  }

  /// The `url` of Core's `{"status":"listening"}` startup line, if this line is it.
  public static func listeningURL(inLine line: String) -> URL? {
    guard let data = line.data(using: .utf8),
          let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
          object["status"] as? String == "listening", let raw = object["url"] as? String,
          let url = URL(string: raw) else { return nil }
    return CoreClient.loopbackOrigin(url)
  }

  public let url: URL
  public let token: String
  private let process: Process?

  private init(url: URL, token: String, process: Process?) {
    self.url = url
    self.token = token
    self.process = process
  }

  /// Reuses a healthy Core on the default port, otherwise starts the bundled one and waits until it listens.
  public static func start(layout: Layout, stateDir: URL, live: Bool, timeout: TimeInterval = 60) throws -> BundledCore {
    let existing = URL(string: "http://127.0.0.1:\(defaultPort)")!
    let occupant = probe(existing, token: readToken(stateDir.appendingPathComponent("api-token")))
    if case .ours(let token) = occupant { return BundledCore(url: existing, token: token, process: nil) }
    let logs = stateDir.appendingPathComponent("logs", isDirectory: true)
    try FileManager.default.createDirectory(at: logs, withIntermediateDirectories: true,
                                            attributes: [.posixPermissions: 0o700])
    let log = logs.appendingPathComponent("core.log")
    if case .foreign = occupant {
      return try launch(layout: layout, stateDir: stateDir, port: 0, live: live, log: log, timeout: timeout)
    }
    do {
      return try launch(layout: layout, stateDir: stateDir, port: defaultPort, live: live, log: log, timeout: timeout)
    } catch StartError.exited(_, let detail, _) where detail.contains("EADDRINUSE") {
      // Another program holds the default port: let the OS pick a free one.
      return try launch(layout: layout, stateDir: stateDir, port: 0, live: live, log: log, timeout: timeout)
    }
  }

  private static func launch(layout: Layout, stateDir: URL, port: Int, live: Bool, log: URL,
                             timeout: TimeInterval) throws -> BundledCore {
    if !FileManager.default.fileExists(atPath: log.path) {
      FileManager.default.createFile(atPath: log.path, contents: nil, attributes: [.posixPermissions: 0o600])
    }
    let logHandle = try FileHandle(forWritingTo: log)
    logHandle.seekToEndOfFile()

    let process = Process()
    process.executableURL = layout.node
    process.arguments = arguments(entry: layout.entry, stateDir: stateDir, port: port, live: live)
    process.currentDirectoryURL = layout.root
    var environment = coreEnvironment(nodeDir: layout.node.deletingLastPathComponent())
    let helper = Bundle.main.bundleURL.appendingPathComponent("Contents/MacOS/supamec-computer-use")
    environment["MEC_COMPUTER_HELPER"] = FileManager.default.isExecutableFile(atPath: helper.path) ? helper.path : nil
    let keychain = Bundle.main.bundleURL.appendingPathComponent("Contents/MacOS/supamec-provider-keychain")
    environment["MEC_PROVIDER_HELPER"] = FileManager.default.isExecutableFile(atPath: keychain.path) ? keychain.path : nil
    process.environment = environment
    let stdout = Pipe(), stderr = Pipe()
    process.standardOutput = stdout
    process.standardError = stderr
    process.standardInput = FileHandle.nullDevice

    let startup = StartupWatch()
    stdout.fileHandleForReading.readabilityHandler = { handle in
      let chunk = handle.availableData
      guard !chunk.isEmpty else { handle.readabilityHandler = nil; return }
      logHandle.write(chunk)
      startup.consume(stdout: chunk)
    }
    stderr.fileHandleForReading.readabilityHandler = { handle in
      let chunk = handle.availableData
      guard !chunk.isEmpty else { handle.readabilityHandler = nil; return }
      logHandle.write(chunk)
      startup.consume(stderr: chunk)
    }
    process.terminationHandler = { finished in startup.exited(finished.terminationStatus) }
    try process.run()

    switch startup.wait(timeout: timeout) {
    case .listening(let url):
      guard let token = readToken(stateDir.appendingPathComponent("api-token")) else {
        process.terminate()
        throw StartError.missingToken(stateDir.appendingPathComponent("api-token"))
      }
      return BundledCore(url: url, token: token, process: process)
    case .exited(let status, let detail):
      throw StartError.exited(status: status, detail: detail, log: log)
    case .timedOut:
      process.terminate()
      throw StartError.timedOut(log: log)
    }
  }

  /// Stops the Core this app started. A reused Core keeps running.
  public func stop(grace: TimeInterval = 8) {
    guard let process, process.isRunning else { return }
    process.terminate()
    let deadline = Date().addingTimeInterval(grace)
    while process.isRunning && Date() < deadline { Thread.sleep(forTimeInterval: 0.1) }
    if process.isRunning { kill(process.processIdentifier, SIGKILL) }
  }

  static func readToken(_ file: URL) -> String? {
    guard let raw = try? String(contentsOf: file, encoding: .utf8) else { return nil }
    let token = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    return token.isEmpty ? nil : token
  }

  enum Occupant: Equatable { case free, foreign, ours(token: String) }

  /// Who serves `origin`: nothing, a Core for another state directory, or the Core owning `token`.
  static func probe(_ origin: URL, token: String?) -> Occupant {
    guard status(origin.appendingPathComponent("api/health"), token: nil) == 200 else { return .free }
    guard let token else { return .foreign }
    var owned = URLComponents(url: origin.appendingPathComponent("api/clues"), resolvingAgainstBaseURL: false)!
    owned.queryItems = [URLQueryItem(name: "limit", value: "1")]
    switch status(owned.url!, token: token) {
    case 0, 401, 403: return .foreign
    default: return .ours(token: token)
    }
  }

  private static func status(_ url: URL, token: String?) -> Int {
    var request = URLRequest(url: url, timeoutInterval: 1.5)
    if let token { request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization") }
    let done = DispatchSemaphore(value: 0)
    let status = LockedValue(0)
    URLSession.shared.dataTask(with: request) { _, response, _ in
      status.set((response as? HTTPURLResponse)?.statusCode ?? 0)
      done.signal()
    }.resume()
    return done.wait(timeout: .now() + 2) == .success ? status.get() : 0
  }

  /// GUI apps get a minimal PATH. Core spawns git, gh, python3 and ACP agents, so use the login shell's PATH.
  static func coreEnvironment(nodeDir: URL, base: [String: String] = ProcessInfo.processInfo.environment) -> [String: String] {
    // Launcher settings would override the state directory's own token and address.
    var environment = base.filter { key, _ in !["MEC_CORE_TOKEN", "MEC_CORE_URL", "AIU_CORE_TOKEN", "AIU_CORE_URL"].contains(key) }
    let fallback = ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"]
    var path = loginShellPath() ?? (base["PATH"].map { $0.split(separator: ":").map(String.init) } ?? fallback)
    for dir in fallback where !path.contains(dir) { path.append(dir) }
    environment["PATH"] = ([nodeDir.path] + path.filter { $0 != nodeDir.path }).joined(separator: ":")
    environment["NODE_NO_WARNINGS"] = "1"
    environment["MEC_BUNDLED_CORE"] = "1"
    return environment
  }

  private static func loginShellPath() -> [String]? {
    let shell = ProcessInfo.processInfo.environment["SHELL"].flatMap { $0.isEmpty ? nil : $0 } ?? "/bin/zsh"
    let probe = Process()
    probe.executableURL = URL(fileURLWithPath: shell)
    probe.arguments = ["-ilc", "printf '__MEC_PATH__%s' \"$PATH\""]
    let out = Pipe()
    probe.standardOutput = out
    probe.standardError = FileHandle.nullDevice
    probe.standardInput = FileHandle.nullDevice
    guard (try? probe.run()) != nil else { return nil }
    let deadline = Date().addingTimeInterval(3)
    while probe.isRunning && Date() < deadline { Thread.sleep(forTimeInterval: 0.05) }
    if probe.isRunning { probe.terminate(); return nil }
    let text = String(decoding: out.fileHandleForReading.readDataToEndOfFile(), as: UTF8.self)
    guard let marker = text.range(of: "__MEC_PATH__", options: .backwards) else { return nil }
    let dirs = text[marker.upperBound...].split(separator: ":").map(String.init).filter { $0.hasPrefix("/") }
    return dirs.isEmpty ? nil : dirs
  }
}

private final class LockedValue<T> {
  private let lock = NSLock()
  private var value: T
  init(_ value: T) { self.value = value }
  func get() -> T { lock.lock(); defer { lock.unlock() }; return value }
  func set(_ next: T) { lock.lock(); value = next; lock.unlock() }
}

/// Watches Core's output until it reports `listening` or exits.
private final class StartupWatch {
  enum Outcome { case listening(URL), exited(Int32, String), timedOut }

  private let lock = NSLock()
  private let settled = DispatchSemaphore(value: 0)
  private var outcome: Outcome?
  private var stdoutBuffer = Data()
  private var stderrTail = ""

  func consume(stdout chunk: Data) {
    lock.lock(); defer { lock.unlock() }
    stdoutBuffer.append(chunk)
    while let newline = stdoutBuffer.firstIndex(of: 0x0A) {
      let line = String(decoding: stdoutBuffer[..<newline], as: UTF8.self)
      stdoutBuffer.removeSubrange(...newline)
      if outcome == nil, let url = BundledCore.listeningURL(inLine: line) { settle(.listening(url)) }
    }
  }

  func consume(stderr chunk: Data) {
    lock.lock(); defer { lock.unlock() }
    stderrTail = String((stderrTail + String(decoding: chunk, as: UTF8.self)).suffix(600))
  }

  func exited(_ status: Int32) {
    lock.lock(); defer { lock.unlock() }
    if outcome == nil {
      let detail = stderrTail.split(separator: "\n").last.map(String.init) ?? "no output"
      settle(.exited(status, detail))
    }
  }

  func wait(timeout: TimeInterval) -> Outcome {
    if settled.wait(timeout: .now() + timeout) == .timedOut { return .timedOut }
    lock.lock(); defer { lock.unlock() }
    return outcome ?? .timedOut
  }

  private func settle(_ value: Outcome) {
    outcome = value
    settled.signal()
  }
}
