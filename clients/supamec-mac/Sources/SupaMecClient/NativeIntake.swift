import SupaMecAPI
import SwiftUI

func nativeReadingMode(_ limits: GetReadingLimitsResponse?) -> String? {
  guard let limits else { return nil }
  guard let pool = limits.pool else { return "none" }
  if limits.settings.paused == true { return "paused" }
  if !limits.available { return "unavailable" }
  return limits.current.first { $0.pool == pool && $0.lane.rawValue == "live" }?.mode.rawValue
}

func nativeIntakeInterval(_ ms: Double) -> String {
  let unit: (String, Double)
  if ms.truncatingRemainder(dividingBy: 3_600_000) == 0 {
    unit = ("hours", 3_600_000)
  } else if ms.truncatingRemainder(dividingBy: 60_000) == 0 {
    unit = ("minutes", 60_000)
  } else {
    unit = ("seconds", 1_000)
  }
  let value = (ms / unit.1).formatted(.number.locale(Locale(identifier: "en_US")).grouping(.never))
  return sessionText("intake_" + unit.0, ["n": value])
}

struct NativeIntakeSummary {
  let connection: SessionConnection
  let ready: Bool?
  let restoring: Bool
  let mode: String?

  @MainActor
  static func load(_ context: SessionContext, session: SessionRecord) async -> Self? {
    let id = SessionConnection(context, owner: session.owner)
    let client = context.client
    let destination = SessionDestination.session(session.id)
    do {
      try id.check(context, destination: destination, writing: false)
      async let setup = try? client.send(CoreAPI.getSetup())
      async let limits = try? client.send(CoreAPI.getReadingLimits())
      let (models, mode) = await (setup?.models, nativeReadingMode(limits))
      try id.check(context, destination: destination, writing: false)
      return Self(connection: id, ready: models?.ready, restoring: models?.activeProvider.isEmpty == false, mode: mode)
    } catch {
      return nil
    }
  }
}

@MainActor
struct NativeFirstConnection: View {
  let summary: NativeIntakeSummary
  let navigation: SessionNavigation

  @ViewBuilder private var status: some View {
    if let mode = summary.mode, mode != "full" {
      Text(sessionText("intake_status_" + mode))
        .font(Theme.font(12)).foregroundStyle(.secondary)
        .fixedSize(horizontal: false, vertical: true)
        .accessibilityIdentifier("chief.reading." + mode)
    }
  }

  var body: some View {
    if summary.ready == false {
      VStack(alignment: .leading, spacing: 9) {
        Text(sessionText(summary.restoring ? "intake_restore" : "intake_welcome"))
          .font(Theme.font(14, .bold)).accessibilityAddTraits(.isHeader)
          .accessibilityIdentifier("chief.connect")
        Text(sessionText(summary.restoring ? "intake_check" : "intake_start"))
          .font(Theme.font(13)).fixedSize(horizontal: false, vertical: true)
        status
        HStack(spacing: 10) {
          Button(sessionText("intake_model")) { navigation.showSettings(.models) }
            .buttonStyle(.borderedProminent).accessibilityIdentifier("chief.connect.model")
          Button(sessionText("intake_program")) { navigation.showSettings(.assistants) }
            .accessibilityIdentifier("chief.connect.program")
        }
      }
      .frame(maxWidth: .infinity, alignment: .leading)
      .nativeAutomationCard()
    } else if let mode = summary.mode, mode != "full" {
      HStack(alignment: .firstTextBaseline, spacing: 10) {
        status
        Button(sessionText("intake_reading")) { navigation.showSettings(.models) }
          .buttonStyle(.link).accessibilityIdentifier("chief.connect.reading")
      }
    }
  }
}
