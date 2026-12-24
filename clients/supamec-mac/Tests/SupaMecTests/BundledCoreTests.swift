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

  @Test func deskProjectionRetiresLegacyFakeSameProjectEdges() throws {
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
      rooms: [],
      clues: []
    )
    #expect(snapshot.episodes.count == 2)
    #expect(snapshot.edges.isEmpty)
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
