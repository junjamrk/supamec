import Darwin
import Foundation
import SupaMecAPI
import Testing
@testable import SupaMecClient

@Suite struct BundledCoreTests {
  @Test func readsOnlyTheLoopbackListeningLine() {
    let line = #"{"status":"listening","url":"http://127.0.0.1:8766","observeOnly":true}"#
    #expect(BundledCore.listeningURL(inLine: line)?.absoluteString == "http://127.0.0.1:8766")
    #expect(BundledCore.listeningURL(inLine: #"{"status":"stopping"}"#) == nil)
    #expect(BundledCore.listeningURL(inLine: #"{"status":"listening","url":"http://example.com:8766"}"#) == nil)
    #expect(BundledCore.listeningURL(inLine: "not json") == nil)
  }

  @Test func keepsOutboundWritesOffUnlessAskedAndSharesTheCliStateDirectory() {
    let entry = URL(fileURLWithPath: "/app/core/main.ts")
    let state = URL(fileURLWithPath: "/home/.mec")
    #expect(BundledCore.arguments(entry: entry, stateDir: state, port: 8766, live: false)
      == ["/app/core/main.ts", "--port", "8766", "--state-dir", "/home/.mec", "--observe-default"])
    #expect(BundledCore.arguments(entry: entry, stateDir: state, port: 0, live: true).last == "--live")
    let home = URL(fileURLWithPath: "/Users/someone")
    #expect(BundledCore.stateDirectory(environment: [:], home: home).path == "/Users/someone/.mec")
    #expect(BundledCore.stateDirectory(environment: ["MEC_STATE_DIR": "/tmp/mec"], home: home).path == "/tmp/mec")
  }

  @Test func dropsLauncherCredentialsFromTheCoreEnvironment() {
    let env = BundledCore.coreEnvironment(nodeDir: URL(fileURLWithPath: "/app/bin"),
                                          base: ["MEC_CORE_TOKEN": "t", "MEC_CORE_URL": "u", "HOME": "/h", "PATH": "/usr/bin"])
    #expect(env["MEC_CORE_TOKEN"] == nil && env["MEC_CORE_URL"] == nil)
    #expect(env["HOME"] == "/h")
    #expect(env["PATH"]?.hasPrefix("/app/bin:") == true)
  }

  @Test func crashWatchdogUsesExponentialBackoffResetsAfterHealthyUptimeAndRespectsIntentionalStop() {
    var watchdog = CoreCrashWatchdog()
    let t0 = Date(timeIntervalSince1970: 1_000)
    watchdog.recordStart(at: t0)

    #expect(watchdog.nextRestartDelay(exitedAt: t0.addingTimeInterval(5)) == 1)
    watchdog.recordStart(at: t0.addingTimeInterval(6))
    #expect(watchdog.nextRestartDelay(exitedAt: t0.addingTimeInterval(10)) == 2)
    watchdog.recordStart(at: t0.addingTimeInterval(12))
    #expect(watchdog.nextRestartDelay(exitedAt: t0.addingTimeInterval(15)) == 4)

    // After >= 30s of healthy uptime, consecutive backoff resets to 1s
    let healthyExit = t0.addingTimeInterval(80)
    watchdog.recordStart(at: t0.addingTimeInterval(40))
    #expect(watchdog.nextRestartDelay(exitedAt: healthyExit) == 1)

    // Intentional stop on app quit suppresses watchdog restart
    watchdog.markIntentionalStop()
    #expect(watchdog.nextRestartDelay(exitedAt: healthyExit.addingTimeInterval(1)) == nil)
  }

  @Test func crashWatchdogCircuitBreaksAfterFiveRapidCrashesWithinOneMinute() {
    var watchdog = CoreCrashWatchdog()
    let base = Date(timeIntervalSince1970: 5_000)
    for step in 1...4 {
      watchdog.recordStart(at: base.addingTimeInterval(Double(step * 2 - 1)))
      #expect(watchdog.nextRestartDelay(exitedAt: base.addingTimeInterval(Double(step * 2))) != nil)
    }
    watchdog.recordStart(at: base.addingTimeInterval(9))
    #expect(watchdog.nextRestartDelay(exitedAt: base.addingTimeInterval(10)) == nil)
    #expect(watchdog.circuitBroken == true)
  }

  @Test func deskProjectionKeepsTasksOfOneProjectApart() throws {
    let pageJson = #"""
    {
      "pending_me": [
        {"id":"obl-a","state":"pending_me","conclusion":"Task A","systemOfRecord":"github","project":"Launch","history":[]},
        {"id":"obl-b","state":"pending_me","conclusion":"Task B","systemOfRecord":"slack","project":"Launch","history":[]}
      ],
      "waiting_other": [],
      "done_today": [],
      "life": [],
      "snoozed": [],
      "verificationIncomplete": false
    }
    """#
    let page = try CoreJSON.decode(LedgerPage.self, from: Data(pageJson.utf8))
    let snapshot = DeskProjection.build(
      page: page,
      knowledgeById: [:],
      noticeKnowledgeByObligation: [:],
      overlay: DeskOverlay(),
      runs: [],
      harnessSessions: [],
      rooms: []
    )
    #expect(snapshot.episodes.count == 2)
  }

  @MainActor
  @Test func clueCanvasModelClampsZoomAndTopologicallyOrdersCausalEdges() throws {
    let model = NativeClueCanvasModel()
    #expect(model.clampZoom(0.05) == 0.3)
    #expect(model.clampZoom(5.0) == 2.5)
    #expect(model.clampZoom(1.256) == 1.26)

    let linesData = Data(#"[{"from":"card-a","to":"card-b","kind":"wait","origin":"agent"},{"from":"card-b","to":"card-c","kind":"order","origin":"owner"}]"#.utf8)
    let lines = try CoreJSON.decode([TaskCanvas.Line].self, from: linesData)
    let sorted = model.topologicalSort(["card-c", "card-b", "card-a"], lines: lines)
    #expect(sorted == ["card-a", "card-b", "card-c"])
  }
}

@Test func bundledCoreWatchdogRetriesAcrossTransientSpawnFailureAndStopsDeterministically() async throws {
  let tempRoot = FileManager.default.temporaryDirectory
    .appendingPathComponent("plan9-bundled-core-\(UUID().uuidString)", isDirectory: true)
  let stateDir = tempRoot.appendingPathComponent("state", isDirectory: true)
  let binDir = tempRoot.appendingPathComponent("bin", isDirectory: true)
  let appDir = tempRoot.appendingPathComponent("app", isDirectory: true)
  try FileManager.default.createDirectory(at: stateDir, withIntermediateDirectories: true)
  try FileManager.default.createDirectory(at: binDir, withIntermediateDirectories: true)
  try FileManager.default.createDirectory(at: appDir, withIntermediateDirectories: true)
  defer { try? FileManager.default.removeItem(at: tempRoot) }

  let entryURL = appDir.appendingPathComponent("main.ts")
  try "// synthetic core entry\n".write(to: entryURL, atomically: true, encoding: .utf8)

  let spawnsFile = stateDir.appendingPathComponent("spawns.log")
  let pidFile = stateDir.appendingPathComponent("latest.pid")
  let tokenFile = stateDir.appendingPathComponent("api-token")
  let fakeNodeURL = binDir.appendingPathComponent("node")

  let script = """
  #!/bin/sh
  SPAWNS="\(spawnsFile.path)"
  PIDFILE="\(pidFile.path)"
  TOKFILE="\(tokenFile.path)"
  echo "$$" >> "$SPAWNS"
  echo "$$" > "$PIDFILE"
  COUNT=$(wc -l < "$SPAWNS" | tr -d ' ')
  printf 'tok-watchdog-plan9\\n' > "$TOKFILE"
  if [ "$COUNT" = "1" ]; then
    printf '{"status":"listening","url":"http://127.0.0.1:18971"}\\n'
    sleep 0.15
    exit 1
  elif [ "$COUNT" = "2" ]; then
    printf 'transient spawn failure\\n' >&2
    exit 2
  else
    printf '{"status":"listening","url":"http://127.0.0.1:18971"}\\n'
    trap 'exit 0' TERM INT
    sleep 30 &
    wait $!
    exit 0
  fi
  """
  try script.write(to: fakeNodeURL, atomically: true, encoding: .utf8)
  try FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: fakeNodeURL.path)

  let layout = BundledCore.Layout(node: fakeNodeURL, entry: entryURL, root: appDir)
  let core = try BundledCore.start(layout: layout, stateDir: stateDir, live: false, timeout: 10)
  defer { core.stop(grace: 2) }

  #expect(core.ownsProcess == true)
  #expect(core.token == "tok-watchdog-plan9")

  // Wait for crash (#1) -> 1s backoff -> transient failure (#2) -> 2s backoff -> healthy respawn (#3)
  var spawnLines: [String] = []
  for _ in 0..<80 {
    if let content = try? String(contentsOf: spawnsFile, encoding: .utf8) {
      spawnLines = content.split(whereSeparator: \.isNewline).map(String.init)
      if spawnLines.count >= 3 { break }
    }
    try await Task.sleep(nanoseconds: 100_000_000)
  }
  #expect(spawnLines.count == 3)

  let pid3 = try #require(Int32((try? String(contentsOf: pidFile, encoding: .utf8))?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""))
  // Allow listening readiness to settle, then stop deterministically
  try await Task.sleep(nanoseconds: 150_000_000)
  core.stop(grace: 2)

  for _ in 0..<20 {
    if Darwin.kill(pid3, 0) != 0 { break }
    try await Task.sleep(nanoseconds: 50_000_000)
  }
  #expect(Darwin.kill(pid3, 0) != 0)

  // Verify core.log exists, captured transient failure stderr, and no further watchdog spawns fire after stop()
  try await Task.sleep(nanoseconds: 300_000_000)
  let finalSpawns = (try? String(contentsOf: spawnsFile, encoding: .utf8))?
    .split(whereSeparator: \.isNewline).count ?? 0
  #expect(finalSpawns == 3)
  let logText = try String(contentsOf: stateDir.appendingPathComponent("logs/core.log"), encoding: .utf8)
  #expect(logText.contains("transient spawn failure"))
}

@Test func bundledCoreImmediateExitWatchdogNeverDeadlocksAndReusesBoundPort() async throws {
  // 1) Watchdog exponential backoff must not reset on failed spawns after a prior healthy run
  var watchdog = CoreCrashWatchdog()
  let t0 = Date(timeIntervalSince1970: 1_000_000)
  watchdog.recordStart(at: t0)
  #expect(watchdog.nextRestartDelay(exitedAt: t0.addingTimeInterval(45)) == 1)
  // Failed spawn at t0+46 does NOT call recordStart(); next delay must back off to 2s (never reset to 1s)
  #expect(watchdog.nextRestartDelay(exitedAt: t0.addingTimeInterval(46)) == 2)
  #expect(watchdog.nextRestartDelay(exitedAt: t0.addingTimeInterval(48)) == 4)

  // 2) Live process test: immediate exit right after listening must never deadlock stateLock, and restart() reuses lastPort
  let tempRoot = FileManager.default.temporaryDirectory
    .appendingPathComponent("plan9-r3-core-\(UUID().uuidString)", isDirectory: true)
  let stateDir = tempRoot.appendingPathComponent("state", isDirectory: true)
  let binDir = tempRoot.appendingPathComponent("bin", isDirectory: true)
  let appDir = tempRoot.appendingPathComponent("app", isDirectory: true)
  try FileManager.default.createDirectory(at: stateDir, withIntermediateDirectories: true)
  try FileManager.default.createDirectory(at: binDir, withIntermediateDirectories: true)
  try FileManager.default.createDirectory(at: appDir, withIntermediateDirectories: true)
  defer { try? FileManager.default.removeItem(at: tempRoot) }

  let entryURL = appDir.appendingPathComponent("main.ts")
  try "// synthetic core entry\n".write(to: entryURL, atomically: true, encoding: .utf8)
  let argsLog = stateDir.appendingPathComponent("args.log")
  let tokenFile = stateDir.appendingPathComponent("api-token")
  let fakeNodeURL = binDir.appendingPathComponent("node")

  let script = """
  #!/bin/sh
  ARGSFILE="\(argsLog.path)"
  TOKFILE="\(tokenFile.path)"
  echo "$*" >> "$ARGSFILE"
  COUNT=$(wc -l < "$ARGSFILE" | tr -d ' ')
  printf 'tok-r3-%s\\n' "$COUNT" > "$TOKFILE"
  if [ "$COUNT" = "1" ]; then
    printf '{"status":"listening","url":"http://127.0.0.1:18988"}\\n'
    exit 1
  elif [ "$COUNT" = "2" ]; then
    printf '{"status":"listening","url":"http://127.0.0.1:18988"}\\n'
    exit 1
  else
    printf '{"status":"listening","url":"http://127.0.0.1:18988"}\\n'
    trap 'exit 0' TERM INT
    sleep 30 &
    wait $!
    exit 0
  fi
  """
  try script.write(to: fakeNodeURL, atomically: true, encoding: .utf8)
  try FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: fakeNodeURL.path)

  let layout = BundledCore.Layout(node: fakeNodeURL, entry: entryURL, root: appDir)
  let core = try BundledCore.start(layout: layout, stateDir: stateDir, live: false, timeout: 10)
  defer { core.stop(grace: 2) }

  let restartedBox = NSLock()
  var observedLaunch: BundledCore.Launch?
  core.onRestarted = { launch in
    restartedBox.withLock { observedLaunch = launch }
  }

  // Wait for immediate-exit watchdog recovery through spawns #2 and #3 without deadlocking stateLock
  var lines: [String] = []
  for _ in 0..<80 {
    if let text = try? String(contentsOf: argsLog, encoding: .utf8) {
      lines = text.split(whereSeparator: \.isNewline).map(String.init)
      if lines.count >= 3 { break }
    }
    try await Task.sleep(nanoseconds: 100_000_000)
  }
  #expect(lines.count >= 3)
  #expect(lines[1].contains("--port 18988"))

  // Explicit restart(live: true) reuses bound port 18988 and delivers Launch callback
  let launch = try core.restart(live: true, grace: 2, timeout: 10)
  #expect(launch.url.port == 18988)
  #expect(launch.liveMode == true)
  #expect(restartedBox.withLock { observedLaunch } == launch)

  let allArgs = try String(contentsOf: argsLog, encoding: .utf8).split(whereSeparator: \.isNewline).map(String.init)
  #expect(allArgs.last?.contains("--port 18988") == true)
  #expect(allArgs.last?.contains("--live") == true)
}

@MainActor
@Test func nativeOutboundModeControllerHonorsLiveWritesFalseAndPreservesLocalKeepAwakeWithoutLaunchd() async throws {
  let port = 29703
  let liveKey = NativeOutboundModeController.liveWritesDefaultsKey
  let awakeKey = NativeOutboundModeController.keepAwakeDefaultsKey
  let savedLive = UserDefaults.standard.object(forKey: liveKey)
  let savedAwake = UserDefaults.standard.object(forKey: awakeKey)
  defer {
    if let savedLive { UserDefaults.standard.set(savedLive, forKey: liveKey) }
    else { UserDefaults.standard.removeObject(forKey: liveKey) }
    if let savedAwake { UserDefaults.standard.set(savedAwake, forKey: awakeKey) }
    else { UserDefaults.standard.removeObject(forKey: awakeKey) }
  }

  UserDefaults.standard.set(true, forKey: liveKey)
  UserDefaults.standard.set(true, forKey: awakeKey)

  MockCore.install(port: port) { method, path, _, _ in
    switch (method, path) {
    case ("GET", "/api/outbound/mode"):
      return MockCore.json(200, ["mode": "observe", "liveWrites": false, "maxConsecutiveAutoSends": 5, "maxConsecutiveFailures": 3])
    case ("GET", "/api/outbound/settings"):
      return MockCore.json(200, ["allowRiskAutoSend": false])
    case ("GET", "/api/outbound/breaker"):
      return MockCore.json(200, ["breaker": ["consecutiveAutoSends": 1, "consecutiveFailures": 0]])
    case ("GET", "/api/sources/daemon"):
      // Launchd plist not installed -> Core reports installed: false, keepAwake: false
      return MockCore.json(200, ["installed": false, "loaded": false, "keepAwake": false])
    case ("POST", "/api/outbound/mode"):
      return MockCore.json(500, ["error": "mode switch rejected"])
    default:
      return MockCore.json(404, ["error": "unexpected \(method) \(path)"])
    }
  }

  let client = try SessionFixtures.context(port: port, using: MockCore.self).client
  let controller = NativeOutboundModeController()
  defer { controller.releaseKeepAwakeAssertion() }

  await controller.refresh(using: client)
  #expect(controller.live == false)
  #expect(controller.keepAwake == true)
  #expect(UserDefaults.standard.bool(forKey: awakeKey) == true)
  // Foreign Core probe must NOT overwrite local startup preference in UserDefaults
  #expect(UserDefaults.standard.bool(forKey: liveKey) == true)

  let callsAfterRefresh = MockCore.calls(port: port)
  #expect(!callsAfterRefresh.contains { $0.path == "/api/daemon/status" })

  // Failed POST /api/outbound/mode rolls back cleanly and never writes fake policy dials
  await controller.setLiveMode(true, using: client)
  #expect(controller.live == false)
  #expect(controller.errorMessage != nil)
  #expect(!MockCore.calls(port: port).contains { $0.path == "/api/policy/dials" && $0.method == "PUT" })
}
