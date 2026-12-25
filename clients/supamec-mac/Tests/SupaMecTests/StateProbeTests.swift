import Foundation
import Testing
@testable import SupaMecClient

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
