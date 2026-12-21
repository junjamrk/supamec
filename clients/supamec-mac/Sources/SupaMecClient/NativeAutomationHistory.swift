import SupaMecAPI
import SwiftUI

struct NativeAutomationRuns: Decodable {
  let items: [Run]

  struct Run: Decodable {
    let owner: String
    let routineId: String
    let occurrenceKey: String
    let startedAt: Int
    let finishedAt: Int?
    let state: State
    let text: String?
    let readingWait: String?
    let usage: AutomationRun.Option1.Usage?

    enum State: String, Decodable {
      case running, completed, idle, failed, interrupted, waiting

      var label: String {
        sessionText(self == .failed ? "auto_history_failed_run" : "auto_history_" + rawValue)
      }
    }

    // The generated union tries its running case first, which also accepts every finished run.
    init(from decoder: Decoder) throws {
      guard let state = decoder.discriminator("state").flatMap(State.init(rawValue:)) else { throw CoreError.badResponse }
      self.state = state
      let common = try AutomationRun.Option1(from: decoder)
      owner = common.owner
      routineId = common.routineId
      occurrenceKey = common.occurrenceKey
      startedAt = common.startedAt
      usage = common.usage
      readingWait = common.readingWait
      switch state {
      case .running:
        finishedAt = nil
        text = nil
      case .completed, .idle:
        let outcome = try AutomationRun.Option2(from: decoder)
        finishedAt = outcome.finishedAt
        text = outcome.result
      case .failed, .interrupted:
        let failure = try AutomationRun.Option3(from: decoder)
        finishedAt = failure.finishedAt
        text = failure.reason
      case .waiting:
        let pending = try AutomationRun.Option4(from: decoder)
        finishedAt = pending.finishedAt
        text = nil
      }
    }

    var label: String {
      if state == .waiting, let readingWait { return nativeRoutineWait(readingWait) }
      return state.label
    }
  }
}

@MainActor
struct NativeAutomationHistory: View {
  let scope: NativeAutomationScope
  let routineID: String

  var body: some View {
    VStack(alignment: .leading, spacing: 10) {
      HStack {
        Label(sessionText("auto_history"), systemImage: "clock.arrow.circlepath")
          .font(.headline)
          .accessibilityAddTraits(.isHeader)
        Spacer()
        NativeAutomationRefresh(scope: scope)
      }
      NativeAutomationRead(scope: scope, failureKey: "mac_automation_historyFailed") {
        let endpoint = CoreAPI.listRoutineRuns(routineId: routineID)
        let request = CoreRequest<NativeAutomationRuns>(method: endpoint.method, path: endpoint.path, query: endpoint.query)
        let runs = try await scope.context.client.send(request).items
        guard runs.allSatisfy({ $0.owner == scope.owner && $0.routineId == routineID }),
              Set(runs.map(\.occurrenceKey)).count == runs.count else { throw CoreError.identityChanged }
        return runs
      } content: { runs in
        if runs.isEmpty {
          Text(sessionText("mac_automation_noRuns")).foregroundStyle(.secondary)
        }
        ForEach(Array(runs.enumerated()), id: \.element.occurrenceKey) { index, run in
          VStack(alignment: .leading, spacing: 5) {
            HStack(alignment: .firstTextBaseline) {
              Text(verbatim: run.label)
                .accessibilityIdentifier("automation.history." + run.state.rawValue + "." + String(index))
                .fontWeight(.medium)
                .foregroundStyle(run.state == .failed || run.state == .interrupted ? Color.red : Color.primary)
              if run.occurrenceKey.hasPrefix("manual:") {
                Text(sessionText("mac_automation_manual")).font(.caption).foregroundStyle(.secondary)
              }
              Spacer()
              Text(verbatim: nativeAutomationStamp(run.startedAt))
                .monospacedDigit()
                .font(.caption)
                .foregroundStyle(.secondary)
                .help(run.state == .waiting ? run.label :
                        run.finishedAt.map { sessionText("mac_automation_finished", ["time": nativeAutomationStamp($0)]) }
                          ?? sessionText("rtui_running"))
            }
            if let usage = run.usage {
              Text(verbatim: nativeRunUsage(usage))
                .font(.caption.monospacedDigit())
                .foregroundStyle(.secondary)
                .accessibilityIdentifier("automation.usage." + String(index))
            }
            if let text = run.text, !text.isEmpty {
              Text(verbatim: text)
                .fixedSize(horizontal: false, vertical: true)
                .textSelection(.enabled)
            } else if run.state == .completed {
              Text(sessionText("auto_completed")).foregroundStyle(.secondary)
            }
          }
          .nativeAutomationCard()
        }
      }
    }
  }
}
