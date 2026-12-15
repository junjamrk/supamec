import AppKit
import Testing
@testable import SupaMecClient

@Suite("StateProbe Coalescing, Release Boundaries & Voice Rolling Rotation")
struct StateProbeAndVoiceRollingTests {

  private func makeSnapshot(
    atSec sec: TimeInterval,
    frontApp: String = "Cursor",
    micBusy: Bool = false,
    inMeeting: Bool = false,
    locked: Bool = false,
    idle: Double = 0,
    focus: String = "",
    activeRepoPath: String? = nil,
    gitBranch: String? = nil
  ) -> PresenceSnapshot {
    PresenceSnapshot(
      idle: idle,
      frontApp: frontApp,
      micBusy: micBusy,
      locked: locked,
      focus: focus,
      inMeeting: inMeeting,
      canNotify: true,
      updatedAt: Int64((1_700_000_000.0 + sec) * 1000.0),
      activeRepoPath: activeRepoPath,
      gitBranch: gitBranch
    )
  }

  @Test func coalescesHeartbeatsAt15sAndDebouncesWindowSwitchesUnder4s() {
    let base = Date(timeIntervalSince1970: 1_700_000_000)
    let samples: [(PresenceSnapshot, Date, Bool)] = [
      (makeSnapshot(atSec: 0, frontApp: "Cursor"), base.addingTimeInterval(0), false),
      (makeSnapshot(atSec: 3, frontApp: "Cursor"), base.addingTimeInterval(3), false),
      (makeSnapshot(atSec: 7, frontApp: "Cursor"), base.addingTimeInterval(7), false),
      // Brief <4s glance to Lark at t=10s and back to Cursor at t=12s -> must debounce and stay DEEP_FLOW
      (makeSnapshot(atSec: 10, frontApp: "Lark"), base.addingTimeInterval(10), false),
      (makeSnapshot(atSec: 12, frontApp: "Cursor"), base.addingTimeInterval(12), false),
      // Within 15s interval -> coalesced
      (makeSnapshot(atSec: 14, frontApp: "Cursor"), base.addingTimeInterval(14), false),
      // Reaches 15s heartbeat interval -> reported (and >= 10s sustained coding -> DEEP_FLOW)
      (makeSnapshot(atSec: 15, frontApp: "Cursor"), base.addingTimeInterval(15), false),
      // Sustained switch to Lark starting at t=20s -> debounced at 20s and 23s, committed at 24s (>=4s)
      (makeSnapshot(atSec: 20, frontApp: "Lark"), base.addingTimeInterval(20), false),
      (makeSnapshot(atSec: 23, frontApp: "Lark"), base.addingTimeInterval(23), false),
      (makeSnapshot(atSec: 24, frontApp: "Lark"), base.addingTimeInterval(24), false),
    ]

    let cfg = PresenceCoalescerConfig(deepFlowCodingThresholdSeconds: 10.0)
    let results = StateProbe.coalesceWindow(samples, config: cfg)
    #expect(results.count == 10)
    #expect(results[0].shouldReport == true)
    #expect(results[0].workflowState == .active)

    #expect(results[1].shouldReport == false)
    #expect(results[1].heartbeatCoalesced == true)
    #expect(results[2].shouldReport == false)
    #expect(results[2].heartbeatCoalesced == true)

    // <4s glance to Lark carries Cursor and keeps coding session alive into DEEP_FLOW
    #expect(results[3].shouldReport == false)
    #expect(results[3].debounced == true)
    #expect(results[3].snapshot.frontApp == "Cursor")
    #expect(results[3].workflowState == .deepFlow)

    // Back to Cursor within 2s cancels pending glance
    #expect(results[4].shouldReport == false)
    #expect(results[4].debounced == true)
    #expect(results[4].snapshot.frontApp == "Cursor")
    #expect(results[4].workflowState == .deepFlow)

    #expect(results[5].shouldReport == false)
    #expect(results[5].heartbeatCoalesced == true)

    // 15s heartbeat emits cleanly
    #expect(results[6].shouldReport == true)
    #expect(results[6].heartbeatCoalesced == false)
    #expect(results[6].workflowState == .deepFlow)

    // Sustained switch to Lark: debounced at 20s and 23s, committed at 24s (4s elapsed)
    #expect(results[7].shouldReport == false)
    #expect(results[7].debounced == true)
    #expect(results[8].shouldReport == false)
    #expect(results[8].debounced == true)
    #expect(results[9].shouldReport == true)
    #expect(results[9].debounced == false)
    #expect(results[9].snapshot.frontApp == "Lark")
    #expect(results[9].workflowState == .active)
  }

  @MainActor
  @Test func synthesizesFourWorkflowStatesAndDetectsIdeToImAndMicReleaseBoundariesWithoutSleeps() {
    final class ClockBox: @unchecked Sendable {
      var now = Date(timeIntervalSince1970: 1_700_000_000)
    }
    let clockBox = ClockBox()
    let probe = StateProbe(clock: { clockBox.now }, reporter: { _ in })

    // 1. Sustained IDE coding reaches DEEP_FLOW after 12m (720s)
    let r0 = probe.evaluateSample(makeSnapshot(atSec: 0, frontApp: "Xcode"), at: clockBox.now)
    #expect(r0.workflowState == .active)
    clockBox.now = clockBox.now.addingTimeInterval(725)
    let rFlow = probe.evaluateSample(makeSnapshot(atSec: 725, frontApp: "Xcode"), at: clockBox.now)
    #expect(rFlow.workflowState == .deepFlow)
    #expect(probe.latestWorkflowState == .deepFlow)

    // 2. Switch from IDE (Xcode) to SupaMec sustained >= 5s -> window_focus_5s boundary
    let switchStart = clockBox.now.addingTimeInterval(5)
    let rSw0 = probe.evaluateSample(makeSnapshot(atSec: 730, frontApp: "SupaMec"), at: switchStart)
    #expect(rSw0.shouldReport == false)
    #expect(rSw0.debounced == true)
    #expect(rSw0.releaseBoundary == nil)

    let rSw4 = probe.evaluateSample(makeSnapshot(atSec: 734, frontApp: "SupaMec"), at: switchStart.addingTimeInterval(4))
    #expect(rSw4.shouldReport == true) // >=4s window switch committed
    #expect(rSw4.releaseBoundary == nil) // only 4s so far

    let rSw5 = probe.evaluateSample(makeSnapshot(atSec: 735, frontApp: "SupaMec"), at: switchStart.addingTimeInterval(5))
    #expect(rSw5.shouldReport == true)
    #expect(rSw5.releaseBoundary == .windowFocus5s)
    #expect(probe.lastReleaseBoundary == .windowFocus5s)

    // Does not re-fire on next tick while remaining in SupaMec
    let rSw6 = probe.evaluateSample(makeSnapshot(atSec: 736, frontApp: "SupaMec"), at: switchStart.addingTimeInterval(6))
    #expect(rSw6.releaseBoundary == nil)

    // 3. Switch back to Cursor, then brief <5s Lark glance back to Cursor does not trigger window_focus_5s
    let ideBack = switchStart.addingTimeInterval(10)
    _ = probe.evaluateSample(makeSnapshot(atSec: 740, frontApp: "Cursor"), at: ideBack.addingTimeInterval(4))
    _ = probe.evaluateSample(makeSnapshot(atSec: 745, frontApp: "Lark"), at: ideBack.addingTimeInterval(5))
    let rBack = probe.evaluateSample(makeSnapshot(atSec: 748, frontApp: "Cursor"), at: ideBack.addingTimeInterval(8))
    #expect(rBack.releaseBoundary == nil)

    // 4. IN_MEETING when micBusy is true, then micBusy: true -> false stable 15s -> mic_released_15s
    let mtgStart = ideBack.addingTimeInterval(20)
    let rMtg = probe.evaluateSample(makeSnapshot(atSec: 760, frontApp: "Cursor", micBusy: true, inMeeting: true), at: mtgStart)
    #expect(rMtg.workflowState == .inMeeting)
    #expect(rMtg.shouldReport == true)

    let micOffAt = mtgStart.addingTimeInterval(30)
    let rOff0 = probe.evaluateSample(makeSnapshot(atSec: 790, frontApp: "Cursor", micBusy: false, inMeeting: false), at: micOffAt)
    #expect(rOff0.shouldReport == true)
    #expect(rOff0.releaseBoundary == nil)

    let rOff14 = probe.evaluateSample(makeSnapshot(atSec: 804, frontApp: "Cursor", micBusy: false, inMeeting: false), at: micOffAt.addingTimeInterval(14))
    #expect(rOff14.shouldReport == false)
    #expect(rOff14.releaseBoundary == nil)

    let rOff15 = probe.evaluateSample(makeSnapshot(atSec: 805, frontApp: "Cursor", micBusy: false, inMeeting: false), at: micOffAt.addingTimeInterval(15))
    #expect(rOff15.shouldReport == true)
    #expect(rOff15.releaseBoundary == .micReleased15s)

    // 5. IDLE synthesis when locked or idle >= 60s
    let rIdle = probe.evaluateSample(makeSnapshot(atSec: 870, frontApp: "Cursor", idle: 65), at: micOffAt.addingTimeInterval(80))
    #expect(rIdle.workflowState == .idle)
    let rLocked = probe.evaluateSample(makeSnapshot(atSec: 875, frontApp: "Cursor", locked: true, idle: 0), at: micOffAt.addingTimeInterval(85))
    #expect(rLocked.workflowState == .idle)
  }

  @MainActor
  @Test func workspaceGitBranchWatcherDetectsCommitAndBranchSwitchAsGitCommitBoundary() throws {
    let tempRepo = FileManager.default.temporaryDirectory.appendingPathComponent("supamec-gitwatch-\(UUID().uuidString)")
    let refsHeads = tempRepo.appendingPathComponent(".git/refs/heads", isDirectory: true)
    try FileManager.default.createDirectory(at: refsHeads, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: tempRepo) }

    let headFile = tempRepo.appendingPathComponent(".git/HEAD")
    let mainRefFile = refsHeads.appendingPathComponent("main")
    let featRefFile = refsHeads.appendingPathComponent("feat-v4")
    try "ref: refs/heads/main\n".write(to: headFile, atomically: true, encoding: .utf8)
    try "1111111111111111111111111111111111111111\n".write(to: mainRefFile, atomically: true, encoding: .utf8)

    let watcher = WorkspaceGitBranchWatcher()
    // Initial observation records baseline without firing
    #expect(watcher.checkDidChange(forRepoPath: tempRepo.path) == false)
    #expect(watcher.checkDidChange(forRepoPath: tempRepo.path) == false)

    // Simulate `git commit` updating refs/heads/main
    try "2222222222222222222222222222222222222222\n".write(to: mainRefFile, atomically: true, encoding: .utf8)
    let commitDetected = watcher.checkDidChange(forRepoPath: tempRepo.path)
    #expect(commitDetected == true)
    #expect(watcher.checkDidChange(forRepoPath: tempRepo.path) == false)

    // Simulate branch switch in .git/HEAD
    try "3333333333333333333333333333333333333333\n".write(to: featRefFile, atomically: true, encoding: .utf8)
    try "ref: refs/heads/feat-v4\n".write(to: headFile, atomically: true, encoding: .utf8)
    let switchDetected = watcher.checkDidChange(forRepoPath: tempRepo.path)
    #expect(switchDetected == true)

    let probe = StateProbe(reporter: { _ in })
    let t0 = Date(timeIntervalSince1970: 1_700_000_000)
    _ = probe.evaluateSample(makeSnapshot(atSec: 0, frontApp: "Cursor", activeRepoPath: tempRepo.path, gitBranch: "main"), at: t0)
    let commitEval = probe.evaluateSample(
      makeSnapshot(atSec: 2, frontApp: "Cursor", activeRepoPath: tempRepo.path, gitBranch: "feat-v4"),
      at: t0.addingTimeInterval(2),
      gitChanged: switchDetected
    )
    #expect(commitEval.releaseBoundary == .gitCommit)
    #expect(commitEval.shouldReport == true)
  }

  @Test func headlessEnvironmentCheckDegradesCleanly() {
    #expect(StateProbe.isHeadlessEnvironment(environment: ["MEC_HEADLESS": "1"]) == true)
    #expect(StateProbe.isHeadlessEnvironment(environment: ["AIU_HEADLESS": "1"]) == true)
    #if os(macOS)
    #expect(!StateProbe.isHeadlessEnvironment(environment: ["AIU_HEADLESS": "1", "MEC_HEADLESS": "0"]))
    #endif
    #expect(StateProbe.isHeadlessEnvironment(environment: ["SUPAMEC_HEADLESS": "1"]) == true)
    #if os(macOS)
    #expect(StateProbe.isHeadlessEnvironment(environment: [:]) == false)
    #else
    #expect(StateProbe.isHeadlessEnvironment(environment: [:]) == true)
    #endif
  }

  @Test func shouldRotateSegmentAndRmsEnergyDetectSilentAndHardCapBoundaries() {
    #expect(OnDeviceSpeechTapSession.shouldRotateSegment(elapsedSec: 49.9, isSilent: true) == false)
    #expect(OnDeviceSpeechTapSession.shouldRotateSegment(elapsedSec: 49.9, isSilent: false) == false)
    #expect(OnDeviceSpeechTapSession.shouldRotateSegment(elapsedSec: 50.0, isSilent: false) == false)
    #expect(OnDeviceSpeechTapSession.shouldRotateSegment(elapsedSec: 50.0, isSilent: true) == true)
    #expect(OnDeviceSpeechTapSession.shouldRotateSegment(elapsedSec: 54.9, isSilent: false) == false)
    #expect(OnDeviceSpeechTapSession.shouldRotateSegment(elapsedSec: 55.0, isSilent: false) == true)

    let policy = RollingSpeechRotationPolicy()
    #expect(policy.evaluateRotation(elapsedSec: 47.5, isSilent: true) == .keepCurrent)
    #expect(policy.evaluateRotation(elapsedSec: 48.0, isSilent: false) == .prewarmStandby)
    #expect(policy.evaluateRotation(elapsedSec: 50.5, isSilent: true) == .rotateAtSilence)
    #expect(policy.evaluateRotation(elapsedSec: 55.0, isSilent: false) == .forceHardRotate)

    // RMS energy differentiates silence from speech PCM
    let silentSamples = [Float](repeating: 0.0005, count: 160)
    let silentChunk = AudioCaptureChunk(
      pcmData: silentSamples.withUnsafeBufferPointer { Data(buffer: $0) },
      sampleRate: 16_000,
      channelCount: 1,
      timestampMs: 1000
    )
    let speechSamples = (0..<160).map { idx -> Float in idx % 2 == 0 ? 0.25 : -0.25 }
    let speechChunk = AudioCaptureChunk(
      pcmData: speechSamples.withUnsafeBufferPointer { Data(buffer: $0) },
      sampleRate: 16_000,
      channelCount: 1,
      timestampMs: 1020
    )
    #expect(OnDeviceSpeechTapSession.computeRmsEnergy(from: silentChunk) < 0.001)
    #expect(RollingSpeechRotationPolicy.isSilentChunk(silentChunk) == true)
    #expect(OnDeviceSpeechTapSession.computeRmsEnergy(from: speechChunk) > 0.2)
    #expect(RollingSpeechRotationPolicy.isSilentChunk(speechChunk) == false)
  }

  @Test func dualBufferRotationControllerPreservesAllWordsAcrossSilentAndHardCapRotations() {
    final class MockSlot: @unchecked Sendable {
      let id: Int
      var buffers: [String] = []
      var ended = false
      init(id: Int) { self.id = id }
    }

    let controller = DualBufferRotationController<MockSlot, String>(
      policy: RollingSpeechRotationPolicy(softLimitSeconds: 50.0, hardLimitSeconds: 55.0, prewarmLeadSeconds: 2.0, maxOverlapChunks: 2)
    )
    var nextId = 0
    var created: [MockSlot] = []
    var retired: [MockSlot] = []
    let createSlot: () -> MockSlot? = {
      nextId += 1
      let s = MockSlot(id: nextId)
      created.append(s)
      return s
    }
    let appendToSlot: (MockSlot, String) -> Void = { slot, word in slot.buffers.append(word) }
    let retireSlot: (MockSlot) -> Void = { slot in slot.ended = true; retired.append(slot) }

    let t0 = Date(timeIntervalSince1970: 1_700_000_000)

    // Segment 1: speech up to 48s (prewarm), then silent pause at 50.5s triggers seamless rotation
    #expect(controller.processBuffer("word-1", isSilent: false, at: t0, createSlot: createSlot, appendToSlot: appendToSlot, retireSlot: retireSlot) == .keepCurrent)
    #expect(controller.processBuffer("word-2", isSilent: false, at: t0.addingTimeInterval(47), createSlot: createSlot, appendToSlot: appendToSlot, retireSlot: retireSlot) == .keepCurrent)
    #expect(!controller.hasStandbySlot)

    #expect(controller.processBuffer("word-3", isSilent: false, at: t0.addingTimeInterval(48.5), createSlot: createSlot, appendToSlot: appendToSlot, retireSlot: retireSlot) == .prewarmStandby)
    #expect(controller.hasStandbySlot)
    #expect(controller.rotationCount == 0)

    // Still speaking at 50.2s -> no rotation mid-word
    #expect(controller.processBuffer("word-4", isSilent: false, at: t0.addingTimeInterval(50.2), createSlot: createSlot, appendToSlot: appendToSlot, retireSlot: retireSlot) == .prewarmStandby)
    #expect(controller.rotationCount == 0)

    // Silent point at 51.0s -> rotates cleanly to prewarmed slot #2 without dropping anything
    #expect(controller.processBuffer("silence-gap", isSilent: true, at: t0.addingTimeInterval(51.0), createSlot: createSlot, appendToSlot: appendToSlot, retireSlot: retireSlot) == .rotateAtSilence)
    #expect(controller.rotationCount == 1)
    #expect(!controller.hasStandbySlot)
    #expect(retired.count == 1)
    #expect(retired[0].ended == true)
    #expect(retired[0].buffers == ["word-1", "word-2", "word-3", "word-4"])

    // Segment 2: continuous speech with NO silence -> prewarms at +48s (t=99s), hard-rotates at +55s (t=106s) with overlap replay
    _ = controller.processBuffer("word-5", isSilent: false, at: t0.addingTimeInterval(90.0), createSlot: createSlot, appendToSlot: appendToSlot, retireSlot: retireSlot)
    _ = controller.processBuffer("word-6", isSilent: false, at: t0.addingTimeInterval(100.0), createSlot: createSlot, appendToSlot: appendToSlot, retireSlot: retireSlot)
    _ = controller.processBuffer("word-7", isSilent: false, at: t0.addingTimeInterval(104.5), createSlot: createSlot, appendToSlot: appendToSlot, retireSlot: retireSlot)
    let hardDecision = controller.processBuffer("word-8", isSilent: false, at: t0.addingTimeInterval(106.0), createSlot: createSlot, appendToSlot: appendToSlot, retireSlot: retireSlot)
    #expect(hardDecision == .forceHardRotate)
    #expect(controller.rotationCount == 2)
    #expect(retired.count == 2)
    #expect(retired[1].buffers == ["silence-gap", "word-5", "word-6", "word-7"])
    // Slot #3 received last 2 overlap chunks ("word-6", "word-7") plus "word-8" so zero spoken words are lost
    #expect(controller.activeSlot?.buffers == ["word-6", "word-7", "word-8"])

    // Overlap prefix trimming deduplicates boundary phrase without dropping subsequent words
    let deduped = OnDeviceSpeechTapSession.trimOverlapPrefix(
      previousTail: "we should deploy on Friday",
      candidate: "deploy on Friday afternoon at 3pm"
    )
    #expect(deduped == "afternoon at 3pm")
  }
}
