import Darwin
import Foundation
import SupaMecAPI

/// Exponential-backoff watchdog for unexpected post-startup Core process exits (`A1`, `E6`).
/// Resets consecutive crash count after 30s of healthy uptime and circuit-breaks after 5 crashes within 60s.
public struct CoreCrashWatchdog: Equatable, Sendable {
  public static let healthyUptimeResetSeconds: TimeInterval = 30
  public static let circuitWindowSeconds: TimeInterval = 60
  public static let maxCrashesInWindow = 5

  public private(set) var consecutiveCrashes = 0
  public private(set) var crashTimestamps: [Date] = []
  public private(set) var lastStartAt: Date?
  public private(set) var intentionalStop = false
  public private(set) var circuitBroken = false

  public init() {}

  public mutating func recordStart(at now: Date = Date()) {
    lastStartAt = now
    intentionalStop = false
  }

  public mutating func markIntentionalStop() {
    intentionalStop = true
  }

  public mutating func nextRestartDelay(exitedAt now: Date = Date()) -> TimeInterval? {
    if intentionalStop { return nil }
    if let started = lastStartAt {
      if now.timeIntervalSince(started) >= Self.healthyUptimeResetSeconds {
        consecutiveCrashes = 0
      }
      lastStartAt = nil
    }
    crashTimestamps = crashTimestamps.filter { now.timeIntervalSince($0) <= Self.circuitWindowSeconds }
    crashTimestamps.append(now)
    if crashTimestamps.count >= Self.maxCrashesInWindow {
      circuitBroken = true
      return nil
    }
    consecutiveCrashes += 1
    let exponent = max(0, min(4, consecutiveCrashes - 1))
    return TimeInterval(1 << exponent) // 1s, 2s, 4s, 8s, 16s
  }
}

/// Runs the Core shipped inside SupaMec.app (`Contents/Resources/core-runtime`) when the app is
/// opened without a Core address. A Core already serving the same state directory is reused.
public final class BundledCore: @unchecked Sendable {
  public struct Layout: Equatable, Sendable {
    public let node: URL
    public let entry: URL
    public let root: URL
  }

  public struct Launch: Equatable, Sendable {
    public let url: URL
    public let token: String
    public let liveMode: Bool

    public init(url: URL, token: String, liveMode: Bool) {
      self.url = url
      self.token = token
      self.liveMode = liveMode
    }
  }

  public enum StartError: LocalizedError, Sendable {
    case exited(status: Int32, detail: String, log: URL)
    case timedOut(log: URL)
    case missingToken(URL)
    case notOwned
    case stopped

    public var errorDescription: String? {
      switch self {
      case .exited(let status, let detail, let log):
        return "SupaMec Core 启动失败（退出码 \(status)）：\(detail)\n日志：\(log.path)"
      case .timedOut(let log): return "SupaMec Core 未在规定时间内就绪。\n日志：\(log.path)"
      case .missingToken(let path): return "找不到 Core 访问令牌：\(path.path)"
      case .notOwned: return "当前连接的是外部 Core 进程，无法由客户端直接重启。"
      case .stopped: return "SupaMec Core 已停止。"
      }
    }
  }

  public static let defaultPort = 8766

  private static let sharedLock = NSLock()
  private static var _activeShared: BundledCore?

  /// The active `BundledCore` managed by this app session, if any.
  public static var activeShared: BundledCore? {
    get { sharedLock.lock(); defer { sharedLock.unlock() }; return _activeShared }
    set { sharedLock.lock(); _activeShared = newValue; sharedLock.unlock() }
  }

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

  /// `MEC_CORE_MODE=observe` asks for a session that cannot send, whatever the in-app switch says.
  public static func lockedToObserve(environment: [String: String] = ProcessInfo.processInfo.environment) -> Bool {
    environment["MEC_CORE_MODE"] == "observe"
  }

  /// Arguments for the Core process. Outbound writes stay off until the owner turns them on in the app.
  public static func arguments(entry: URL, stateDir: URL, port: Int, live: Bool) -> [String] {
    [entry.path, "--port", String(port), "--state-dir", stateDir.path, live ? "--live" : lockedToObserve() ? "--observe-only" : "--observe-default"]
  }

  /// The `url` of Core's `{"status":"listening"}` startup line, if this line is it.
  public static func listeningURL(inLine line: String) -> URL? {
    guard let data = line.data(using: .utf8),
          let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
          object["status"] as? String == "listening", let raw = object["url"] as? String,
          let url = URL(string: raw) else { return nil }
    return CoreClient.loopbackOrigin(url)
  }

  private let lifecycleLock = NSLock()
  private let stateLock = NSLock()
  private var _url: URL
  private var _token: String
  private var _liveMode: Bool
  private var _lastPort: Int
  private var _onRestarted: (@Sendable (Launch) -> Void)?
  private var generation: UInt64 = 0
  private var process: Process?
  private var inFlightProcess: Process?
  private var activeLogSink: LogSink?
  private var restartTask: Task<Void, Never>?
  private var watchdog = CoreCrashWatchdog()
  private let launchContext: (layout: Layout, stateDir: URL, log: URL, requestedPort: Int)?

  public var url: URL { stateLock.lock(); defer { stateLock.unlock() }; return _url }
  public var token: String { stateLock.lock(); defer { stateLock.unlock() }; return _token }
  public var liveMode: Bool { stateLock.lock(); defer { stateLock.unlock() }; return _liveMode }
  public var launch: Launch {
    stateLock.lock()
    defer { stateLock.unlock() }
    return Launch(url: _url, token: _token, liveMode: _liveMode)
  }
  public var onRestarted: (@Sendable (Launch) -> Void)? {
    get { stateLock.lock(); defer { stateLock.unlock() }; return _onRestarted }
    set { stateLock.lock(); _onRestarted = newValue; stateLock.unlock() }
  }
  public var ownsProcess: Bool { launchContext != nil }

  public func serves(_ targetURL: URL) -> Bool {
    guard let mine = CoreClient.loopbackOrigin(url), let other = CoreClient.loopbackOrigin(targetURL) else {
      return false
    }
    return mine == other
  }

  private init(
    url: URL,
    token: String,
    liveMode: Bool,
    process: Process?,
    logSink: LogSink?,
    launchContext: (layout: Layout, stateDir: URL, log: URL, requestedPort: Int)? = nil
  ) {
    self._url = url
    self._token = token
    self._liveMode = liveMode
    self._lastPort = url.port ?? (launchContext?.requestedPort ?? Self.defaultPort)
    self.process = process
    self.activeLogSink = logSink
    self.launchContext = launchContext
    if let process {
      watchdog.recordStart()
      installPostStartupWatchdog(on: process, generation: 0)
    }
  }

  /// Reuses a healthy Core on the default port, otherwise starts the bundled one and waits until it listens.
  public static func start(layout: Layout, stateDir: URL, live: Bool, timeout: TimeInterval = 60) throws -> BundledCore {
    let existing = URL(string: "http://127.0.0.1:\(defaultPort)")!
    let occupant = probe(existing, token: readToken(stateDir.appendingPathComponent("api-token")))
    if case .ours(let token) = occupant {
      return BundledCore(url: existing, token: token, liveMode: live, process: nil, logSink: nil)
    }
    let logs = stateDir.appendingPathComponent("logs", isDirectory: true)
    try FileManager.default.createDirectory(at: logs, withIntermediateDirectories: true,
                                            attributes: [.posixPermissions: 0o700])
    let log = logs.appendingPathComponent("core.log")
    if case .foreign = occupant {
      let spawned = try spawnRaw(layout: layout, stateDir: stateDir, port: 0, live: live, log: log, timeout: timeout)
      return BundledCore(
        url: spawned.url, token: spawned.token, liveMode: live,
        process: spawned.process, logSink: spawned.logSink,
        launchContext: (layout, stateDir, log, 0)
      )
    }
    do {
      let spawned = try spawnRaw(layout: layout, stateDir: stateDir, port: defaultPort, live: live, log: log, timeout: timeout)
      return BundledCore(
        url: spawned.url, token: spawned.token, liveMode: live,
        process: spawned.process, logSink: spawned.logSink,
        launchContext: (layout, stateDir, log, defaultPort)
      )
    } catch StartError.exited(_, let detail, _) where detail.contains("EADDRINUSE") {
      // Another program holds the default port: let the OS pick a free one.
      let spawned = try spawnRaw(layout: layout, stateDir: stateDir, port: 0, live: live, log: log, timeout: timeout)
      return BundledCore(
        url: spawned.url, token: spawned.token, liveMode: live,
        process: spawned.process, logSink: spawned.logSink,
        launchContext: (layout, stateDir, log, 0)
      )
    }
  }

  private struct SpawnedCore {
    let process: Process
    let logSink: LogSink
    let url: URL
    let token: String
  }

  private static func spawnRaw(
    layout: Layout,
    stateDir: URL,
    port: Int,
    live: Bool,
    log: URL,
    timeout: TimeInterval,
    onBeforeRun: (@Sendable (Process) -> Bool)? = nil,
    onProcessStarted: (@Sendable (Process) -> Bool)? = nil,
    onSpawnFailed: (@Sendable (Process) -> Void)? = nil
  ) throws -> SpawnedCore {
    if !FileManager.default.fileExists(atPath: log.path) {
      FileManager.default.createFile(atPath: log.path, contents: nil, attributes: [.posixPermissions: 0o600])
    }
    let handle = try FileHandle(forWritingTo: log)
    handle.seekToEndOfFile()

    let stdout = Pipe(), stderr = Pipe()
    let logSink = LogSink(handle: handle, stdout: stdout, stderr: stderr)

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
    process.standardOutput = stdout
    process.standardError = stderr
    process.standardInput = FileHandle.nullDevice

    let startup = StartupWatch()
    stdout.fileHandleForReading.readabilityHandler = { pipeHandle in
      let chunk = pipeHandle.availableData
      guard !chunk.isEmpty else { pipeHandle.readabilityHandler = nil; return }
      logSink.write(chunk)
      startup.consume(stdout: chunk)
    }
    stderr.fileHandleForReading.readabilityHandler = { pipeHandle in
      let chunk = pipeHandle.availableData
      guard !chunk.isEmpty else { pipeHandle.readabilityHandler = nil; return }
      logSink.write(chunk)
      startup.consume(stderr: chunk)
    }
    process.terminationHandler = { finished in startup.exited(finished.terminationStatus) }

    if let onBeforeRun, !onBeforeRun(process) {
      logSink.close()
      throw StartError.stopped
    }

    do {
      try process.run()
    } catch {
      onSpawnFailed?(process)
      logSink.close()
      throw error
    }

    if let onProcessStarted, !onProcessStarted(process) {
      terminateProcess(process, grace: 2)
      logSink.close()
      throw StartError.stopped
    }

    switch startup.wait(timeout: timeout) {
    case .listening(let listenURL):
      guard let token = readToken(stateDir.appendingPathComponent("api-token")) else {
        onSpawnFailed?(process)
        terminateProcess(process, grace: 2)
        logSink.close()
        throw StartError.missingToken(stateDir.appendingPathComponent("api-token"))
      }
      return SpawnedCore(process: process, logSink: logSink, url: listenURL, token: token)
    case .exited(let status, let detail):
      onSpawnFailed?(process)
      logSink.close()
      throw StartError.exited(status: status, detail: detail, log: log)
    case .timedOut:
      onSpawnFailed?(process)
      terminateProcess(process, grace: 2)
      logSink.close()
      throw StartError.timedOut(log: log)
    }
  }

  private func installPostStartupWatchdog(on watchedProcess: Process, generation expectedGen: UInt64) {
    watchedProcess.terminationHandler = { [weak self] _ in
      self?.scheduleWatchdogRestart(forGeneration: expectedGen)
    }
    if !watchedProcess.isRunning {
      scheduleWatchdogRestart(forGeneration: expectedGen)
    }
  }

  private func scheduleWatchdogRestart(forGeneration exitedGen: UInt64) {
    stateLock.lock()
    guard exitedGen == generation, !watchdog.intentionalStop, launchContext != nil else {
      stateLock.unlock()
      return
    }
    let oldSink = activeLogSink
    activeLogSink = nil
    process = nil
    let prevTask = restartTask
    generation &+= 1
    let taskGen = generation
    let nextTask: Task<Void, Never> = Task.detached(priority: .utility) { [weak self] in
      guard let self else { return }
      await self.runWatchdogLoop(generation: taskGen)
    }
    restartTask = nextTask
    stateLock.unlock()

    prevTask?.cancel()
    oldSink?.close()
  }

  private func runWatchdogLoop(generation taskGen: UInt64) async {
    while !Task.isCancelled {
      let step: (ctx: (layout: Layout, stateDir: URL, log: URL, requestedPort: Int), delay: TimeInterval, preferredPort: Int, desiredLive: Bool)? = stateLock.withLock {
        guard generation == taskGen, !watchdog.intentionalStop, let ctx = launchContext,
              let delay = watchdog.nextRestartDelay() else {
          if generation == taskGen { restartTask = nil }
          return nil
        }
        let preferredPort = _lastPort > 0 ? _lastPort : (_url.port ?? (ctx.requestedPort > 0 ? ctx.requestedPort : Self.defaultPort))
        let desiredLive = resolvedDesiredLiveMode()
        return (ctx, delay, preferredPort, desiredLive)
      }
      guard let step else { return }

      do {
        try await Task.sleep(nanoseconds: UInt64(max(0, step.delay) * 1_000_000_000))
      } catch {
        return
      }
      if Task.isCancelled { return }

      let stillActive = stateLock.withLock { generation == taskGen && !watchdog.intentionalStop }
      guard stillActive else { return }

      let checkFlight: @Sendable (Process) -> Bool = { [weak self] candidate in
        guard let self else { return false }
        return self.stateLock.withLock {
          guard self.generation == taskGen, !self.watchdog.intentionalStop, !Task.isCancelled else {
            if self.inFlightProcess === candidate { self.inFlightProcess = nil }
            return false
          }
          self.inFlightProcess = candidate
          return true
        }
      }
      let clearFailedFlight: @Sendable (Process) -> Void = { [weak self] candidate in
        self?.stateLock.withLock {
          if self?.inFlightProcess === candidate { self?.inFlightProcess = nil }
        }
      }

      do {
        let spawned = try Self.spawnRaw(
          layout: step.ctx.layout,
          stateDir: step.ctx.stateDir,
          port: step.preferredPort,
          live: step.desiredLive,
          log: step.ctx.log,
          timeout: 45,
          onBeforeRun: checkFlight,
          onProcessStarted: checkFlight,
          onSpawnFailed: clearFailedFlight
        )

        let outcome: (accepted: Bool, staleSink: LogSink?, launch: Launch?, callback: (@Sendable (Launch) -> Void)?) = stateLock.withLock {
          if inFlightProcess === spawned.process { inFlightProcess = nil }
          guard generation == taskGen, !watchdog.intentionalStop, !Task.isCancelled else {
            return (false, nil, nil, nil)
          }
          let staleSink = activeLogSink
          process = spawned.process
          activeLogSink = spawned.logSink
          _url = spawned.url
          _token = spawned.token
          _lastPort = spawned.url.port ?? step.preferredPort
          _liveMode = step.desiredLive
          restartTask = nil
          watchdog.recordStart()
          let nextLaunch = Launch(url: spawned.url, token: spawned.token, liveMode: step.desiredLive)
          return (true, staleSink, nextLaunch, _onRestarted)
        }

        if !outcome.accepted {
          Self.terminateProcess(spawned.process, grace: 2)
          spawned.logSink.close()
          return
        }
        outcome.staleSink?.close()
        installPostStartupWatchdog(on: spawned.process, generation: taskGen)
        if let nextLaunch = outcome.launch {
          outcome.callback?(nextLaunch)
        }
        return
      } catch {
        let shouldContinue = stateLock.withLock {
          guard generation == taskGen, !watchdog.intentionalStop, !Task.isCancelled else {
            return false
          }
          inFlightProcess = nil
          return true
        }
        if !shouldContinue { return }
        // Transient failure (`EADDRINUSE` / timeout): continue loop so `watchdog.nextRestartDelay()` backs off or circuit-breaks.
      }
    }
  }

  private func resolvedDesiredLiveMode() -> Bool {
    if Self.lockedToObserve() { return false }
    if ProcessInfo.processInfo.environment["MEC_CORE_MODE"] == "live" { return true }
    if UserDefaults.standard.object(forKey: "supamec.core.liveWrites") != nil {
      return UserDefaults.standard.bool(forKey: "supamec.core.liveWrites")
    }
    return _liveMode
  }

  /// Cleanly restarts an owned bundled Core process with the updated mode flag.
  @discardableResult
  public func restart(live: Bool, grace: TimeInterval = 8, timeout: TimeInterval = 60) throws -> Launch {
    guard let ctx = launchContext else { throw StartError.notOwned }
    lifecycleLock.lock()
    defer { lifecycleLock.unlock() }

    stateLock.lock()
    watchdog.markIntentionalStop()
    generation &+= 1
    let nextGen = generation
    let pendingTask = restartTask
    restartTask = nil
    let oldProcess = process
    process = nil
    let flightProcess = inFlightProcess
    inFlightProcess = nil
    let oldSink = activeLogSink
    activeLogSink = nil
    _liveMode = live
    let targetPort = _lastPort > 0 ? _lastPort : (_url.port ?? (ctx.requestedPort > 0 ? ctx.requestedPort : Self.defaultPort))
    stateLock.unlock()

    pendingTask?.cancel()
    if let flightProcess, flightProcess !== oldProcess {
      Self.terminateProcess(flightProcess, grace: grace)
    }
    if let oldProcess {
      Self.terminateProcess(oldProcess, grace: grace)
    }
    oldSink?.close()

    let registerFlight: @Sendable (Process) -> Bool = { [weak self] candidate in
      guard let self else { return false }
      self.stateLock.lock()
      defer { self.stateLock.unlock() }
      guard self.generation == nextGen else {
        if self.inFlightProcess === candidate { self.inFlightProcess = nil }
        return false
      }
      self.inFlightProcess = candidate
      return true
    }
    let clearFailedFlight: @Sendable (Process) -> Void = { [weak self] candidate in
      guard let self else { return }
      self.stateLock.lock()
      if self.inFlightProcess === candidate { self.inFlightProcess = nil }
      self.stateLock.unlock()
    }

    let spawned: SpawnedCore
    do {
      spawned = try Self.spawnRaw(
        layout: ctx.layout, stateDir: ctx.stateDir, port: targetPort,
        live: live, log: ctx.log, timeout: timeout,
        onBeforeRun: registerFlight, onProcessStarted: registerFlight, onSpawnFailed: clearFailedFlight
      )
    } catch StartError.exited(_, let detail, _) where detail.contains("EADDRINUSE") {
      Thread.sleep(forTimeInterval: 0.25)
      do {
        spawned = try Self.spawnRaw(
          layout: ctx.layout, stateDir: ctx.stateDir, port: targetPort,
          live: live, log: ctx.log, timeout: timeout,
          onBeforeRun: registerFlight, onProcessStarted: registerFlight, onSpawnFailed: clearFailedFlight
        )
      } catch StartError.exited(_, let retryDetail, _) where retryDetail.contains("EADDRINUSE") {
        spawned = try Self.spawnRaw(
          layout: ctx.layout, stateDir: ctx.stateDir, port: 0,
          live: live, log: ctx.log, timeout: timeout,
          onBeforeRun: registerFlight, onProcessStarted: registerFlight, onSpawnFailed: clearFailedFlight
        )
      }
    }

    stateLock.lock()
    if inFlightProcess === spawned.process { inFlightProcess = nil }
    guard generation == nextGen else {
      stateLock.unlock()
      Self.terminateProcess(spawned.process, grace: 2)
      spawned.logSink.close()
      throw StartError.stopped
    }
    process = spawned.process
    activeLogSink = spawned.logSink
    _url = spawned.url
    _token = spawned.token
    _lastPort = spawned.url.port ?? targetPort
    _liveMode = live
    watchdog = CoreCrashWatchdog()
    watchdog.recordStart()
    let nextLaunch = Launch(url: spawned.url, token: spawned.token, liveMode: live)
    let callback = _onRestarted
    stateLock.unlock()

    installPostStartupWatchdog(on: spawned.process, generation: nextGen)
    callback?(nextLaunch)
    return nextLaunch
  }

  /// Stops the Core this app started. A reused Core keeps running.
  public func stop(grace: TimeInterval = 8) {
    stateLock.lock()
    watchdog.markIntentionalStop()
    generation &+= 1
    let pendingTask = restartTask
    restartTask = nil
    let activeProcess = process
    process = nil
    let flightProcess = inFlightProcess
    inFlightProcess = nil
    let sink = activeLogSink
    activeLogSink = nil
    stateLock.unlock()

    pendingTask?.cancel()
    if let flightProcess, flightProcess !== activeProcess {
      Self.terminateProcess(flightProcess, grace: grace)
    }
    if let activeProcess {
      Self.terminateProcess(activeProcess, grace: grace)
    }
    sink?.close()

    Self.sharedLock.lock()
    if Self._activeShared === self { Self._activeShared = nil }
    Self.sharedLock.unlock()
  }

  private static func terminateProcess(_ proc: Process, grace: TimeInterval) {
    proc.terminationHandler = nil
    guard proc.isRunning else { return }
    proc.terminate()
    let deadline = Date().addingTimeInterval(grace)
    while proc.isRunning && Date() < deadline {
      Thread.sleep(forTimeInterval: 0.05)
    }
    if proc.isRunning {
      kill(proc.processIdentifier, SIGKILL)
    }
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
    let code = LockedValue(0)
    URLSession.shared.dataTask(with: request) { _, response, _ in
      code.set((response as? HTTPURLResponse)?.statusCode ?? 0)
      done.signal()
    }.resume()
    return done.wait(timeout: .now() + 2) == .success ? code.get() : 0
  }

  private static let cachedLoginShellPath: [String]? = resolveLoginShellPath()

  /// GUI apps get a minimal PATH. Core spawns git, gh, python3 and ACP agents, so use the login shell's PATH.
  static func coreEnvironment(nodeDir: URL, base: [String: String] = ProcessInfo.processInfo.environment) -> [String: String] {
    var environment = base.filter { key, _ in !DesktopMigration.coreLaunchKeys.contains(key) }
    let fallback = ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"]
    var path = cachedLoginShellPath ?? (base["PATH"].map { $0.split(separator: ":").map(String.init) } ?? fallback)
    for dir in fallback where !path.contains(dir) { path.append(dir) }
    environment["PATH"] = ([nodeDir.path] + path.filter { $0 != nodeDir.path }).joined(separator: ":")
    environment["NODE_NO_WARNINGS"] = "1"
    environment["MEC_BUNDLED_CORE"] = "1"
    return environment
  }

  private static func resolveLoginShellPath() -> [String]? {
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

private final class LogSink: @unchecked Sendable {
  private let lock = NSLock()
  private let handle: FileHandle
  private let stdout: Pipe
  private let stderr: Pipe
  private var closed = false

  init(handle: FileHandle, stdout: Pipe, stderr: Pipe) {
    self.handle = handle
    self.stdout = stdout
    self.stderr = stderr
  }

  func write(_ chunk: Data) {
    lock.lock()
    defer { lock.unlock() }
    guard !closed, !chunk.isEmpty else { return }
    try? handle.write(contentsOf: chunk)
  }

  func close() {
    lock.lock()
    guard !closed else {
      lock.unlock()
      return
    }
    closed = true
    lock.unlock()
    stdout.fileHandleForReading.readabilityHandler = nil
    stderr.fileHandleForReading.readabilityHandler = nil
    try? handle.close()
  }
}

private final class LockedValue<T>: @unchecked Sendable {
  private let lock = NSLock()
  private var value: T
  init(_ value: T) { self.value = value }
  func get() -> T { lock.lock(); defer { lock.unlock() }; return value }
  func set(_ next: T) { lock.lock(); value = next; lock.unlock() }
}

/// Watches Core's output until it reports `listening` or exits.
private final class StartupWatch: @unchecked Sendable {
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
