import AppKit
import Testing
@testable import SupaMecClient

@Suite("V4 Grill >= 9.2 Swift Upgrades")
struct V4GrillUpgradesTests {
  @Test func normalizedMemoryScopeUnifiesFourCanonicalScopesAndClampsExternalCli() {
    #expect(SuperAgentSpec.normalizedMemoryScope(nil, forRuntime: "internal") == "work")
    #expect(SuperAgentSpec.normalizedMemoryScope("", forRuntime: "internal") == "work")
    #expect(SuperAgentSpec.normalizedMemoryScope("isolated", forRuntime: "internal") == "none")
    #expect(SuperAgentSpec.normalizedMemoryScope("shared", forRuntime: "internal") == "work")
    #expect(SuperAgentSpec.normalizedMemoryScope("owner", forRuntime: "internal:chief") == "owner")
    #expect(SuperAgentSpec.normalizedMemoryScope("owner", forRuntime: "local:claude") == "work")
    #expect(SuperAgentSpec.normalizedMemoryScope("owner", forRuntime: "bj02:codex") == "work")
    #expect(SuperAgentSpec.normalizedMemoryScope("run", forRuntime: "local:claude") == "run")
    #expect(SuperAgentSpec.normalizedMemoryScope("none", forRuntime: "local:claude") == "none")
    #expect(SuperAgentSpec.normalizedMemoryScope("project:billing", forRuntime: "internal") == "project:billing")

    let externalOwnerSpec = SuperAgentSpec(
      id: "spec_ext_mem",
      name: "ext-reviewer",
      defaultRuntimeId: "local:claude",
      memoryScope: "owner"
    )
    #expect(externalOwnerSpec.memoryScope == "work")
  }

  @Test func stateProbePreservesInMeetingAcrossIdeSwitchAndEncodesBatteryPercent() throws {
    let meetingApps = ["Lark", "Feishu", "zoom.us", "Zoom", "Meet", "Microsoft Teams", "TencentMeeting", "腾讯会议", "Slack"]

    // Switching frontApp to Cursor while Lark or Zoom is running with active mic preserves inMeeting=true
    #expect(
      StateProbe.evaluateInMeeting(
        micBusy: true,
        frontApp: "Cursor",
        frontBundleId: "com.todesktop.230313mzl4w4u92",
        runningApps: [
          (name: "Cursor", bundleId: "com.todesktop.230313mzl4w4u92"),
          (name: "Lark", bundleId: "com.electron.lark"),
        ],
        meetingApps: meetingApps
      ) == true
    )

    // When mic is idle, background Lark/Slack does NOT falsely trigger inMeeting
    #expect(
      StateProbe.evaluateInMeeting(
        micBusy: false,
        frontApp: "Cursor",
        runningApps: [(name: "Lark", bundleId: "com.electron.lark")],
        meetingApps: meetingApps
      ) == false
    )

    // Short token "Meet" does NOT falsely match unrelated app "MeetingNotes"
    #expect(
      StateProbe.evaluateInMeeting(
        micBusy: true,
        frontApp: "MeetingNotes",
        runningApps: [(name: "MeetingNotes", bundleId: "com.example.meetingnotes")],
        meetingApps: meetingApps
      ) == false
    )
    #expect(
      StateProbe.evaluateInMeeting(
        micBusy: true,
        frontApp: "Google Chrome",
        runningApps: [(name: "Google Meet", bundleId: "com.google.meet")],
        meetingApps: meetingApps
      ) == true
    )

    // PresenceSnapshot encodes batteryPercent cleanly and detects <20% battery threshold transitions
    let snapHigh = PresenceSnapshot(
      idle: 2.0,
      frontApp: "Cursor",
      micBusy: true,
      locked: false,
      focus: "",
      inMeeting: true,
      charging: false,
      onAcPower: false,
      batteryPercent: 45,
      canNotify: true,
      updatedAt: 1_000,
      activeRepoPath: "/tmp/aiu-spy",
      gitBranch: "main"
    )
    let snapLow = PresenceSnapshot(
      idle: 2.5,
      frontApp: "Cursor",
      micBusy: true,
      locked: false,
      focus: "",
      inMeeting: true,
      charging: false,
      onAcPower: false,
      batteryPercent: 18,
      canNotify: true,
      updatedAt: 2_000,
      activeRepoPath: "/tmp/aiu-spy",
      gitBranch: "main"
    )
    let encoded = try JSONEncoder().encode(snapLow)
    let decoded = try JSONDecoder().decode(PresenceSnapshot.self, from: encoded)
    #expect(decoded.batteryPercent == 18)
    #expect(decoded.inMeeting == true)
    #expect(decoded.activeRepoPath == "/tmp/aiu-spy")
    #expect(decoded.gitBranch == "main")

    Task { @MainActor in
      let probe = StateProbe(reporter: { _ in })
      #expect(probe.hasMeaningfulChange(from: snapHigh, to: snapLow) == true)
    }
  }

  @Test func workspaceContextProbeActorCachesGitResolutionOffMainActor() async throws {
    let tempRepo = FileManager.default.temporaryDirectory
      .appendingPathComponent("supamec-probe-\(UUID().uuidString)")
    try FileManager.default.createDirectory(at: tempRepo, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: tempRepo) }

    actor Counter {
      var gitCalls = 0
      func increment() { gitCalls += 1 }
      func value() -> Int { gitCalls }
    }
    let counter = Counter()
    let cache = WorkspaceContextProbeCache(ttlSeconds: 30.0)

    let first = await cache.refreshNow(
      appName: "Cursor",
      pid: 4242,
      force: true,
      windowTitleProvider: { _, _ in
        "StateProbe.swift — \(tempRepo.path) — token=ghp_1234567890abcdef123456"
      },
      gitRunner: { args in
        await counter.increment()
        if args.contains("--show-toplevel") { return tempRepo.path }
        if args.contains("--abbrev-ref") { return "feat/async-probe" }
        return nil
      }
    )

    #expect(first?.activeRepoPath == tempRepo.path)
    #expect(first?.gitBranch == "feat/async-probe")
    #expect(first?.sanitizedWindowTitle?.contains("ghp_1234567890abcdef123456") == false)
    let callsAfterFirst = await counter.value()
    #expect(callsAfterFirst == 2)

    // Immediate O(1) main-actor safe lookup hits cache in 0ms without spawning git again
    let cached = cache.cachedOrScheduleRefresh(appName: "Cursor", pid: 4242)
    #expect(cached == first)
    let secondAsync = await cache.refreshNow(appName: "Cursor", pid: 4242)
    #expect(secondAsync == first)
    #expect(await counter.value() == callsAfterFirst)
  }
}
