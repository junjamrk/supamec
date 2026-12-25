import Foundation
import Testing
@testable import SupaMecClient

@MainActor
@Test func approvalAppearsWhenRequiredAndLeavesOnceResolved() async throws {
  let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
  defer { try? FileManager.default.removeItem(at: root) }

  let store = SuperAgentStore(rootDirectory: root, autoProbe: false, vaultStorage: InMemoryVaultStorage(), demoMode: true)
  await store.harness.handleHarnessSSEEvent(
    eventName: "approval.required",
    eventId: "ev_1",
    dataString: #"{"runId":"run_a","sessionId":"hs_a","payload":{"approvalId":"appr_1","toolName":"shell","reason":"needs owner"}}"#,
    runId: "run_a"
  )
  #expect(store.harness.pendingApprovals.count == 1)
  #expect(store.harness.pendingApprovals.first?.toolName == "shell")
  await store.harness.handleHarnessSSEEvent(
    eventName: "approval.resolved",
    eventId: "ev_2",
    dataString: #"{"runId":"run_a","sessionId":"hs_a","payload":{"approvalId":"appr_1","toolName":"shell","decision":"approve_once"}}"#,
    runId: "run_a"
  )
  #expect(store.harness.pendingApprovals.isEmpty)
}
